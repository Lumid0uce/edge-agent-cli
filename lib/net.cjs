'use strict';

const net = require('node:net');

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

/**
 * Expand an IPv6 literal (without zone) into eight 16-bit numbers, or null if malformed.
 * @param {string} ip
 */
function expandIpv6(ip) {
  let text = ip;
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = ipv4ToInt(tail);
    if (v4 === null) return null;
    text = `${text.slice(0, lastColon + 1)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parse = (part) => (part === '' ? [] : part.split(':').map((h) => parseInt(h, 16)));
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 2 ? missing < 0 : missing !== 0) return null;
  const out = [...head, ...new Array(halves.length === 2 ? missing : 0).fill(0), ...rest];
  return out.length === 8 && out.every((h) => Number.isInteger(h) && h >= 0 && h <= 0xffff) ? out : null;
}

/**
 * Check whether a literal IPv4 or IPv6 address is loopback, private, link-local,
 * carrier-grade NAT, or otherwise non-public.
 *
 * @param {string} rawIp
 */
function ipIsPrivate(rawIp) {
  const ip = String(rawIp || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!ip) return false;

  if (net.isIPv6(ip)) {
    // WHATWG URL normalizes `[::ffff:127.0.0.1]` to `[::ffff:7f00:1]`, so IPv4 addresses
    // embedded in IPv6 must be extracted from the hextets, not from dotted-quad text.
    const noZone = ip.split('%')[0];
    const hextets = expandIpv6(noZone);
    if (hextets) {
      const v4From = (hi, lo) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
      const firstFourZero = hextets.slice(0, 4).every((h) => h === 0);
      const firstFiveZero = firstFourZero && hextets[4] === 0;
      const firstSixZero = firstFiveZero && hextets[5] === 0;
      if (firstSixZero && hextets[6] === 0 && (hextets[7] === 0 || hextets[7] === 1)) return true; // :: and ::1 (any form)
      if (firstFiveZero && hextets[5] === 0xffff) return ipIsPrivate(v4From(hextets[6], hextets[7])); // ::ffff:0:0/96 mapped
      if (firstFourZero && hextets[4] === 0xffff && hextets[5] === 0) return ipIsPrivate(v4From(hextets[6], hextets[7])); // ::ffff:0:0:0/96 translated
      if (firstSixZero) return ipIsPrivate(v4From(hextets[6], hextets[7])); // ::/96 compatible
      if (hextets[0] === 0x64 && hextets[1] === 0xff9b && hextets.slice(2, 6).every((h) => h === 0)) {
        return ipIsPrivate(v4From(hextets[6], hextets[7])); // 64:ff9b::/96 NAT64
      }
      if (hextets[0] === 0x64 && hextets[1] === 0xff9b && hextets[2] === 1) return true; // 64:ff9b:1::/48 local-use NAT64
      if (hextets[0] === 0x2002) return ipIsPrivate(v4From(hextets[1], hextets[2])); // 2002::/16 6to4
      const firstVal = hextets[0];
      if ((firstVal & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
      if ((firstVal & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
      if ((firstVal & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
      if ((firstVal & 0xff00) === 0xff00) return true; // ff00::/8 multicast
      return false;
    }
    if (noZone === '::' || noZone === '::1') return true;
    return false;
  }

  if (net.isIPv4(ip)) {
    const num = ipv4ToInt(ip);
    if (num === null) return false;
    const inCidr = (base, bits) => {
      const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
      return (num & mask) === (ipv4ToInt(base) & mask);
    };
    return (
      inCidr('0.0.0.0', 8) ||
      inCidr('10.0.0.0', 8) ||
      inCidr('100.64.0.0', 10) ||
      inCidr('127.0.0.0', 8) ||
      inCidr('169.254.0.0', 16) ||
      inCidr('172.16.0.0', 12) ||
      inCidr('192.0.0.0', 24) ||
      inCidr('192.168.0.0', 16) ||
      inCidr('198.18.0.0', 15) ||
      inCidr('224.0.0.0', 4) ||
      inCidr('240.0.0.0', 4)
    );
  }

  return false;
}

/**
 * Heuristic check for local / intranet hostnames (matches dsh-tabbit's containment policy).
 * @param {string} hostname
 */
function hostnameLooksLocal(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan') || host.endsWith('.home.arpa')) {
    return true;
  }
  if (!host.includes('.') && !net.isIP(host)) {
    return true;
  }
  return false;
}

/**
 * Return a human-readable reason if `urlString` targets a private/intranet address,
 * or `undefined` if it appears to be a public host.
 *
 * @param {string} urlString
 */
function privateTargetReason(urlString) {
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    return undefined;
  }
  const bare = parsed.hostname.replace(/^\[|\]$/g, '');
  if (ipIsPrivate(bare)) return `private IP ${bare}`;
  if (hostnameLooksLocal(bare)) return `local hostname ${bare}`;
  return undefined;
}

module.exports = {
  ipIsPrivate,
  hostnameLooksLocal,
  privateTargetReason,
};
