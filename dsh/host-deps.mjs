import { findPackageJSON, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

/**
 * Resolve a DSH host peer dependency even under strict pnpm / bundled runtime
 * layouts where the plugin directory cannot directly see `@deepseek-ai/*`.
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

    let hostManifest;
    try {
      hostManifest = findPackageJSON('@deepseek-ai/dsh', import.meta.url);
    } catch (hostError) {
      if (hostError?.code === 'ERR_MODULE_NOT_FOUND') return null;
      throw hostError;
    }
    if (!hostManifest) return null;

    const hostUrl = pathToFileURL(hostManifest).href;
    const hook = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === name && context.parentURL === import.meta.url) {
          return nextResolve(specifier, { ...context, parentURL: hostUrl });
        }
        return nextResolve(specifier, context);
      },
    });
    try {
      return import.meta.resolve(name);
    } catch (innerError) {
      if (innerError?.code === 'ERR_MODULE_NOT_FOUND') return null;
      throw innerError;
    } finally {
      hook.deregister();
    }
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
