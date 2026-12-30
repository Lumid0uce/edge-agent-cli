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
 * Check whether a literal IPv4 or IPv6 address is loopback, private, link-local,
 * carrier-grade NAT, or otherwise non-public.
 *
 * @param {string} rawIp
 */
function ipIsPrivate(rawIp) {
  const ip = String(rawIp || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!ip) return false;

  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice('::ffff:'.length);
    if (net.isIPv4(mapped)) return ipIsPrivate(mapped);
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

  if (net.isIPv6(ip)) {
    const noZone = ip.split('%')[0];
    if (noZone === '::' || noZone === '::1') return true;
    const firstHextet = noZone.split(':')[0] || '0';
    const firstVal = parseInt(firstHextet, 16);
    if (!Number.isNaN(firstVal)) {
      if ((firstVal & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
      if ((firstVal & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
      if ((firstVal & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    }
    return false;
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
