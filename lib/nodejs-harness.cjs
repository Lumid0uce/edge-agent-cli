'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

/**
 * Sanitize a task/session name into a safe single directory segment for artifacts.
 * @param {string} taskName
 */
function sanitizeTaskDirName(taskName) {
  const cleaned = String(taskName || 'edge')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || 'edge';
}

/**
 * Return (and optionally create) `<workspaceDir>/tasks/<task>/artifacts`.
 * @param {string} workspaceDir
 * @param {string} taskName
 */
function ensureTaskArtifactsDir(workspaceDir, taskName) {
  const dir = path.join(workspaceDir, 'tasks', sanitizeTaskDirName(taskName), 'artifacts');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const STANDALONE_FN_PREFIX = /^(?:async\s+)?(?:\([^)]*\)\s*=>|function\s*(?:[A-Za-z_$][\w$]*)?\s*\(|[A-Za-z_$][\w$]*\s*=>)/;

/**
 * Detect whether `code` is a standalone Playwright function expression like
 * `async (page) => ...` vs a Tabbit-style async function body (`await page.goto(...); return ...;`).
 * Uses `vm.Script` syntax compilation only (never executes user code).
 *
 * @param {string} code
 */
function isStandaloneFunctionExpression(code) {
  const trimmed = String(code || '').trim().replace(/;+\s*$/, '');
  if (!STANDALONE_FN_PREFIX.test(trimmed)) return false;
  try {
    new vm.Script(`void (${trimmed})`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Build a self-contained Playwright `run-code` wrapper function providing
 * Tabbit-style ergonomics inside the background Edge daemon:
 *
 * - `page`: active page (persists `usePage(p)` across calls on the same task)
 * - `context`, `browser`, `pages()`, `usePage(pageOrIndex)`
 * - `state`: per-task persistent object stored on `context` across calls
 * - `artifactPath(name)`: safe absolute file path inside this task's `artifacts/` dir
 * - `observe({ maxChars })`: compact ARIA snapshot + URL/title/tabCount in one call
 * - `assert(cond, message)`: strict assertion helper
 * - Supports BOTH Tabbit-style async bodies (`await ...; return ...;`) AND
 *   Playwright `async (page) => ...` functions seamlessly.
 *
 * @param {string} userCode
 * @param {{ taskArtifactsDir: string }} options
 */
function buildNodejsWrapper(userCode, { taskArtifactsDir }) {
  const source = String(userCode ?? '');
  const standaloneFn = isStandaloneFunctionExpression(source);

  const executionBlock = standaloneFn
    ? `const __userFn = (${source.trim().replace(/;+\s*$/, '')});
  const __value = await __userFn(page, __helpers);`
    : `const __run = async () => {
${source}
  };
  const __value = await __run();`;

  return `async (__initialPage) => {
  const context = __initialPage.context();
  const browser = context.browser();
  const state = (context.__edgeAgentState ??= Object.create(null));
  const __tracked = context.__edgeAgentActivePage;
  let page = (__tracked && typeof __tracked.isClosed === 'function' && !__tracked.isClosed())
    ? __tracked
    : __initialPage;

  const pages = () => context.pages();
  const usePage = async (target) => {
    let next = target;
    if (typeof target === 'number') {
      const list = context.pages();
      if (target < 0 || target >= list.length) {
        throw new Error(\`Page index \${target} out of range (0..\${Math.max(0, list.length - 1)})\`);
      }
      next = list[target];
    }
    if (!next || typeof next.isClosed !== 'function' || next.isClosed()) {
      throw new Error('usePage() target must be an open Page or valid tab index');
    }
    page = next;
    context.__edgeAgentActivePage = next;
    try { await next.bringToFront(); } catch {}
    return next;
  };

  const assert = (condition, message) => {
    if (!condition) {
      throw new Error(message ? String(message) : 'Assertion failed');
    }
  };

  const __artifactsDir = ${JSON.stringify(taskArtifactsDir)};
  const __sep = ${JSON.stringify(path.sep)};
  const artifactPath = (name) => {
    const raw = String(name || '').trim();
    if (!raw || raw.includes('/') || raw.includes('\\\\') || raw === '.' || raw === '..' || raw.includes('..')) {
      throw new Error('artifactPath(name) expects a plain filename without path separators');
    }
    return __artifactsDir + __sep + raw;
  };

  const observe = async (opts = {}) => {
    const maxChars = Math.min(Math.max(Number(opts?.maxChars) || 12000, 500), 60000);
    const snapshot = await page.locator(':root').ariaSnapshot();
    const truncated = snapshot.length > maxChars;
    const list = context.pages();
    const activeIndex = list.indexOf(page);
    return {
      url: page.url(),
      title: await page.title().catch(() => ''),
      tabCount: list.length,
      activeTabIndex: activeIndex,
      snapshot: truncated ? snapshot.slice(0, maxChars) + '\\n... (truncated)' : snapshot,
      truncated,
    };
  };

  const __helpers = { page, context, browser, pages, usePage, state, assert, observe, artifactPath };
  ${executionBlock}

  if (page && typeof page.isClosed === 'function' && !page.isClosed()) {
    context.__edgeAgentActivePage = page;
  }

  return {
    __edgeNodejsResult: true,
    value: __value === undefined ? null : __value,
    url: (page && !page.isClosed()) ? page.url() : '',
    tabCount: context.pages().length,
  };
}
`;
}

/**
 * Unwrap Playwright CLI's `run-code --json` output (`{ result: "<json>" }`)
 * into a clean Tabbit-style value + optional screenshot paths list.
 *
 * @param {unknown} rawOutput
 */
function unwrapNodejsOutput(rawOutput) {
  let inner = rawOutput;
  if (rawOutput && typeof rawOutput === 'object' && typeof rawOutput.result === 'string') {
    try {
      inner = JSON.parse(rawOutput.result);
    } catch {
      return { value: rawOutput.result, screenshots: [] };
    }
  } else if (typeof rawOutput === 'string') {
    try {
      inner = JSON.parse(rawOutput);
      if (inner && typeof inner === 'object' && typeof inner.result === 'string') {
        inner = JSON.parse(inner.result);
      }
    } catch {
      return { value: rawOutput, screenshots: [] };
    }
  }

  if (inner && typeof inner === 'object' && inner.__edgeNodejsResult === true) {
    const value = inner.value ?? null;
    const screenshots = extractScreenshotPaths(value);
    return {
      value,
      screenshots,
      url: typeof inner.url === 'string' ? inner.url : undefined,
      tabCount: typeof inner.tabCount === 'number' ? inner.tabCount : undefined,
    };
  }

  return {
    value: inner ?? null,
    screenshots: extractScreenshotPaths(inner),
  };
}

/**
 * Extract top-level `screenshots: string[]` convention (matching dsh-tabbit).
 * @param {unknown} value
 */
function extractScreenshotPaths(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const raw = value.screenshots;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item) => typeof item === 'string' && item.trim() !== '').slice(0, 8);
}

module.exports = {
  sanitizeTaskDirName,
  ensureTaskArtifactsDir,
  isStandaloneFunctionExpression,
  buildNodejsWrapper,
  unwrapNodejsOutput,
  extractScreenshotPaths,
};
