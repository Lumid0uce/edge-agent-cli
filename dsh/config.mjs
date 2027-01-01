import { tryImportHostDependency } from './host-deps.mjs';

export const ACCESS_MODES = Object.freeze(['ask', 'always', 'never']);

export const DEFAULT_CONFIG = Object.freeze({
  defaultSession: 'edge',
  // Background-first (headless) by default: no browser window pops up unless explicitly requested.
  headed: false,
  persistent: true,
  workspaceDir: '',
  pageAccess: 'always',
  attachExistingAccess: 'ask',
  intranetFetch: 'ask',
  cleanupOnSessionEnd: true,
  commandTimeoutMs: 90_000,
  maxOutputChars: 30_000,
});

function buildSchemasteryConfig(z) {
  const accessUnion = () => z.union([z.const('ask'), z.const('always'), z.const('never')]);
  const hasVolatile = typeof z.string().volatile === 'function';
  const wrap = (field) => (hasVolatile ? field.volatile() : field);

  const fields = (asVolatile) => {
    const f = (schema) => (asVolatile ? wrap(schema) : schema);
    return {
      defaultSession: f(z.string().default(DEFAULT_CONFIG.defaultSession).description('Default named Edge session when explicitly reusing a shared profile.')),
      headed: f(z.boolean().default(DEFAULT_CONFIG.headed).description('Show the Microsoft Edge window by default. Keep false (default) to run silently in background headless mode.')),
      persistent: f(z.boolean().default(DEFAULT_CONFIG.persistent).description('Persist cookies and storage across restarts for the same task/session.')),
      workspaceDir: f(z.string().default(DEFAULT_CONFIG.workspaceDir).description('Optional writable directory for session scoping and task artifacts. Defaults to <DSH_HOME>/edge-agent.')),
      pageAccess: f(accessUnion().default(DEFAULT_CONFIG.pageAccess).description('Permission policy for isolated background Edge automation: always, ask, or never.')),
      attachExistingAccess: f(accessUnion().default(DEFAULT_CONFIG.attachExistingAccess).description('Permission policy for attaching to existing personal Edge tabs (--extension / --cdp): ask, always, or never.')),
      intranetFetch: f(accessUnion().default(DEFAULT_CONFIG.intranetFetch).description('Policy for web_fetch via edge-browser targeting localhost/private/intranet hosts: ask, always, or never.')),
      cleanupOnSessionEnd: f(z.boolean().default(DEFAULT_CONFIG.cleanupOnSessionEnd).description('Automatically close auto-created per-conversation headless tasks when a DSH conversation ends (attached personal tabs are always detached, never closed).')),
      commandTimeoutMs: f(z.number().default(DEFAULT_CONFIG.commandTimeoutMs).description('Default per-call timeout in milliseconds (5000-300000).')),
      maxOutputChars: f(z.number().default(DEFAULT_CONFIG.maxOutputChars).description('Maximum rendered text characters returned to the model per tool call (4000-200000).')),
    };
  };

  const legacySchema = z.object(fields(false));
  const liveSchema = hasVolatile ? z.object(fields(true)) : legacySchema;
  return { legacySchema, liveSchema };
}

const schemasteryMod = await tryImportHostDependency('@deepseek-ai/schemastery');
const schemastery = schemasteryMod?.default ?? schemasteryMod;
const builtSchemas = schemastery && typeof schemastery.object === 'function'
  ? buildSchemasteryConfig(schemastery)
  : null;

export const SETTINGS_SCHEMA = builtSchemas?.legacySchema;
export const Config = builtSchemas?.liveSchema;

function unwrapVolatile(value) {
  if (typeof value === 'object' && value !== null && typeof value.get === 'function') {
    return value.get();
  }
  return value;
}

function clampInt(value, min, max, fallback) {
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') {
    return fallback;
  }
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function normalizeAccess(value, fallback) {
  return ACCESS_MODES.includes(value) ? value : fallback;
}

/**
 * Normalize live DSH config (supports Volatile<T>, legacy settings scope, or plain objects).
 * @param {Record<string, any> | undefined} raw
 */
export function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const read = (key) => unwrapVolatile(src[key]);

  const defaultSession = typeof read('defaultSession') === 'string' && read('defaultSession').trim() !== ''
    ? read('defaultSession').trim()
    : DEFAULT_CONFIG.defaultSession;

  const workspaceDir = typeof read('workspaceDir') === 'string' ? read('workspaceDir').trim() : DEFAULT_CONFIG.workspaceDir;

  return {
    defaultSession,
    headed: read('headed') === undefined ? DEFAULT_CONFIG.headed : Boolean(read('headed')),
    persistent: read('persistent') === undefined ? DEFAULT_CONFIG.persistent : Boolean(read('persistent')),
    workspaceDir,
    pageAccess: normalizeAccess(read('pageAccess'), DEFAULT_CONFIG.pageAccess),
    attachExistingAccess: normalizeAccess(read('attachExistingAccess'), DEFAULT_CONFIG.attachExistingAccess),
    intranetFetch: normalizeAccess(read('intranetFetch'), DEFAULT_CONFIG.intranetFetch),
    cleanupOnSessionEnd: read('cleanupOnSessionEnd') === undefined ? DEFAULT_CONFIG.cleanupOnSessionEnd : Boolean(read('cleanupOnSessionEnd')),
    commandTimeoutMs: clampInt(read('commandTimeoutMs'), 5_000, 300_000, DEFAULT_CONFIG.commandTimeoutMs),
    maxOutputChars: clampInt(read('maxOutputChars'), 4_000, 200_000, DEFAULT_CONFIG.maxOutputChars),
  };
}
