import { createRequire } from 'node:module';
import { registerOptionalService, tryImportHostDependency } from './host-deps.mjs';
import { FETCH_TASK_NAME } from './service.mjs';

const require = createRequire(import.meta.url);
const { detectEdgeInstallations } = require('../lib/doctor.cjs');
const { privateTargetReason } = require('../lib/net.cjs');

const dshWebMod = await tryImportHostDependency('@deepseek-ai/dsh-web');

const MAX_TEXT_CHARS = 180_000;
const NAV_TIMEOUT_MS = 25_000;
const EVAL_TIMEOUT_MS = 55_000;

function makeWebError(message, code) {
  if (typeof dshWebMod?.WebError === 'function') {
    return new dshWebMod.WebError(message, code);
  }
  return Object.assign(new Error(message), { code });
}

/**
 * Generate the Playwright script executed silently inside headless Microsoft Edge
 * to render and extract readable page text.
 */
export function buildEdgeFetchCode(url) {
  return `const target = ${JSON.stringify(url)};
const p = await context.newPage();
try {
  let resp = null;
  try {
    resp = await p.goto(target, { waitUntil: 'domcontentloaded', timeout: ${NAV_TIMEOUT_MS} });
  } catch (error) {
    throw new Error('navigation failed: ' + String((error && error.message) || error));
  }
  await p.waitForTimeout(400);
  const data = await p.evaluate(() => {
    const root = document.querySelector('article, main, [role="main"]') || document.body;
    const title = document.title || '';
    const text = root ? root.innerText || '' : '';
    return { title, text };
  });
  let text = data.text || '';
  let truncated = false;
  if (text.length > ${MAX_TEXT_CHARS}) {
    text = text.slice(0, ${MAX_TEXT_CHARS});
    truncated = true;
  }
  const redirectChain = [];
  for (let req = resp ? resp.request() : null; req; req = req.redirectedFrom()) {
    redirectChain.push(req.url());
  }
  return {
    finalUrl: p.url(),
    redirectChain,
    status: resp ? resp.status() : 0,
    title: data.title,
    text,
    truncated,
  };
} finally {
  try { await p.close(); } catch {}
}`;
}

/**
 * Headless background Microsoft Edge `WebFetchProvider` (`id = 'edge-browser'`).
 *
 * Modeled after `dsh-tabbit`'s `TabbitFetchProvider`, with:
 * - Zero visible window (always headless background Edge)
 * - Private/intranet target & redirect containment (SSRF guard)
 * - Serialized fetch queue + automatic task cleanup
 */
export class EdgeFetchProvider {
  constructor(service) {
    this.service = service;
    this.id = 'edge-browser';
    this.availabilityCache = undefined;
  }

  available() {
    const settings = this.service.currentSettings();
    if (settings.pageAccess === 'never') return false;
    const now = Date.now();
    if (this.availabilityCache && now - this.availabilityCache.at < 5000) {
      return this.availabilityCache.value;
    }
    const ok = detectEdgeInstallations().length > 0;
    this.availabilityCache = { at: now, value: ok };
    return ok;
  }

  async fetch(request, signal) {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      throw makeWebError(`invalid URL: ${request.url}`, 'FETCH_INVALID_URL');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw makeWebError(`unsupported URL scheme "${url.protocol}" (http/https only)`, 'FETCH_INVALID_URL');
    }

    const settings = this.service.currentSettings();
    if (settings.pageAccess === 'never') {
      throw makeWebError('Edge browser access is disabled (edge-agent.pageAccess = "never").', 'EDGE_DISABLED');
    }

    const initialPrivate = privateTargetReason(url.href);
    if (initialPrivate && settings.intranetFetch !== 'always') {
      throw makeWebError(
        `Refusing headless Edge fetch to private/intranet target (${initialPrivate}); set edge-agent.intranetFetch = "always" to allow.`,
        'FETCH_BLOCKED_PRIVATE',
      );
    }

    const outcome = await this.service.withFetchTask(async () => {
      return await this.service.evaluateCode({
        task: FETCH_TASK_NAME,
        code: buildEdgeFetchCode(url.href),
        headed: false,
        persistent: false,
        timeoutMs: EVAL_TIMEOUT_MS,
        signal,
      });
    });

    if (!outcome.ok) {
      const msg = outcome.error || 'headless Edge fetch failed';
      const code = outcome.timedOut || /timeout/i.test(msg) ? 'FETCH_TIMEOUT' : 'FETCH_FAILED';
      throw makeWebError(`Edge browser fetch failed: ${msg}`, code);
    }

    const value = outcome.data?.value && typeof outcome.data.value === 'object' ? outcome.data.value : {};
    const finalUrl = typeof value.finalUrl === 'string' && value.finalUrl !== '' ? value.finalUrl : url.href;
    const redirectChain = Array.isArray(value.redirectChain) ? value.redirectChain.filter((u) => typeof u === 'string') : [];
    const inspectedUrls = [finalUrl, ...redirectChain];

    // Redirect containment: reject non-http(s) redirects and public -> private/loopback hops.
    for (const candidateUrl of inspectedUrls) {
      let candidateParsed;
      try {
        candidateParsed = new URL(candidateUrl);
      } catch {
        throw makeWebError(
          `Fetch of ${url.href} redirected to an invalid URL (${candidateUrl}); refusing to return its content.`,
          'FETCH_BLOCKED_REDIRECT',
        );
      }
      if (candidateParsed.protocol !== 'http:' && candidateParsed.protocol !== 'https:') {
        throw makeWebError(
          `Fetch of ${url.href} redirected to unsupported scheme "${candidateParsed.protocol}"; refusing to return its content.`,
          'FETCH_BLOCKED_REDIRECT',
        );
      }
      if (!initialPrivate) {
        const hopPrivate = privateTargetReason(candidateUrl);
        if (hopPrivate) {
          throw makeWebError(
            `Fetch of ${url.href} redirected to a private target (${hopPrivate}); refusing to return its content.`,
            'FETCH_BLOCKED_REDIRECT',
          );
        }
      }
    }

    const title = typeof value.title === 'string' ? value.title : '';
    const text = typeof value.text === 'string' ? value.text : '';
    const content = title !== '' ? `# ${title}\n\n${text}` : text;

    return {
      url: finalUrl,
      statusCode: typeof value.status === 'number' && value.status > 0 ? value.status : 200,
      body: { kind: 'text', content },
      truncated: value.truncated === true,
    };
  }
}

/**
 * Soft-register the headless Edge `web_fetch` provider when DSH's `web` service is present.
 * Intentionally does NOT override existing `web.config.fetchProvider` so it coexists cleanly
 * with `dsh-tabbit` or built-in `http`.
 */
export function registerWebFetchProvider(ctx, service) {
  return registerOptionalService(ctx, 'web', (web) => {
    if (typeof web.registerFetchProvider !== 'function') return null;
    try {
      return web.registerFetchProvider(new EdgeFetchProvider(service)) || null;
    } catch (error) {
      ctx.logger?.warn?.(`edge-agent: failed to register edge-browser web_fetch provider: ${error?.message ?? error}`);
      return null;
    }
  });
}
