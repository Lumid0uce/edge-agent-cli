import fs from 'node:fs';
import { findPackageJSON, registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function resolveFromParent(specifier, parentUrl) {
  const hook = registerHooks({
    resolve(requested, context, nextResolve) {
      if (requested === specifier && context.parentURL === import.meta.url) {
        return nextResolve(requested, { ...context, parentURL: parentUrl });
      }
      return nextResolve(requested, context);
    },
  });
  try {
    return import.meta.resolve(specifier);
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') return null;
    throw error;
  } finally {
    hook.deregister();
  }
}

function candidateParentUrls() {
  const urls = [];
  const seen = new Set();
  const addUrl = (href) => {
    if (!href || seen.has(href)) return;
    seen.add(href);
    urls.push(href);
  };
  const addFile = (filePath) => {
    if (!filePath) return;
    try {
      if (fs.existsSync(filePath)) addUrl(pathToFileURL(filePath).href);
    } catch {
      // Ignore inaccessible candidate paths.
    }
  };

  // 1. Sibling @deepseek-ai/dsh package relative to this plugin.
  try {
    const hostManifest = findPackageJSON('@deepseek-ai/dsh', import.meta.url);
    if (hostManifest) addUrl(pathToFileURL(hostManifest).href);
  } catch {
    // Not resolvable from plugin tree.
  }

  // 2. Active DSH runtime entrypoint (handles `link:` installs on another drive).
  if (typeof process.argv[1] === 'string' && process.argv[1] !== '') {
    try {
      const entryUrl = pathToFileURL(path.resolve(process.argv[1])).href;
      addUrl(entryUrl);
      const fromEntry = findPackageJSON('@deepseek-ai/dsh', entryUrl);
      if (fromEntry) addUrl(pathToFileURL(fromEntry).href);
    } catch {
      // Ignore invalid argv[1].
    }
  }

  // 3. Current working directory / active DSH profile directory.
  addFile(path.join(process.cwd(), 'package.json'));

  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const profileNames = [process.env.DSH_PROFILE, 'desktop', 'web', 'headless'].filter(Boolean);
  for (const profile of profileNames) {
    addFile(path.join(dshHome, 'profiles', profile, 'package.json'));
  }

  return urls;
}

/**
 * Resolve a DSH host peer dependency even under strict pnpm, bundled runtime,
 * or cross-drive `link:` development layouts where the plugin directory cannot
 * directly see `@deepseek-ai/*`.
 *
 * Returns the resolved module URL string, or `null` if unavailable.
 *
 * @param {string} name
 */
export function resolveHostDependency(name) {
  try {
    return import.meta.resolve(name);
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;

    for (const parentUrl of candidateParentUrls()) {
      const resolved = resolveFromParent(name, parentUrl);
      if (resolved) return resolved;
    }
    return null;
  }
}

/**
 * Best-effort host dependency importer. Returns `null` when running outside DSH
 * or when an optional peer package is absent.
 *
 * @param {string} name
 */
export async function tryImportHostDependency(name) {
  const resolved = resolveHostDependency(name);
  if (!resolved) return null;
  try {
    return await import(resolved);
  } catch {
    return null;
  }
}

/**
 * Fallback `defineTool` when `@deepseek-ai/dsh-tools` cannot be imported
 * (e.g. unit tests or older hosts). Converts flat `defineTool` parameter maps
 * into standard JSON Schema objects so `ctx.tools.register(...)` still works.
 *
 * @param {Record<string, any>} definition
 */
export function fallbackDefineTool(definition) {
  const params = definition.parameters;
  if (!params || typeof params !== 'object' || params.type === 'object') {
    return definition;
  }

  const properties = {};
  const required = [];
  for (const [key, spec] of Object.entries(params)) {
    if (!spec || typeof spec !== 'object') continue;
    const { required: isRequired, ...rest } = spec;
    properties[key] = rest;
    if (isRequired === true) required.push(key);
  }

  return {
    ...definition,
    parameters: {
      type: 'object',
      properties,
      ...(required.length > 0 ? { required } : {}),
      additionalProperties: false,
    },
  };
}
