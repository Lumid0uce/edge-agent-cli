import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { resolveWorkspaceDir, ensureWorkspaceDir, screenshotsDir } = require('../lib/workspace.cjs');
const { resolveNodeExecutable, buildNodeSpawnEnv } = require('../lib/node-exe.cjs');
const { ATTACH_DEFAULT_SESSION } = require('../lib/cli-helpers.cjs');
const { ensureTaskArtifactsDir } = require('../lib/nodejs-harness.cjs');
const { runDoctor } = require('../lib/doctor.cjs');
const pkg = require('../package.json');

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CLI_PATH = path.join(PACKAGE_ROOT, 'edge-agent.cjs');
export const FETCH_TASK_NAME = 'dsh-edge-fetch';

const MAX_CONCURRENT_CALLS = 4;
const STDIO_CAP_BYTES = 16 * 1024 * 1024;
const MAX_LABEL_LENGTH = 36;

/**
 * Convert camelCase option keys (e.g. `maxResults`, `fullPage`) to Playwright CLI
 * kebab-case flags (`max-results`, `full-page`).
 * Preserves Playwright's exact camelCase flags (`httpOnly`, `sameSite`).
 */
const PRESERVED_CASE_FLAGS = new Set(['httpOnly', 'sameSite']);

export function toCliFlagName(key) {
  if (PRESERVED_CASE_FLAGS.has(key)) return key;
  return String(key).replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

/**
 * Convert structured tool call `{ action, session, args, options }` into an
 * `edge-agent.cjs` argv array (`shell: false`, zero escaping issues).
 */
export function buildCliArgv({ action, session, args = [], options = {} }) {
  const argv = [];
  if (typeof session === 'string' && session.trim() !== '') {
    argv.push(`-s=${session.trim()}`);
  }
  argv.push('--json', action);

  for (const arg of args) {
    argv.push(String(arg));
  }

  for (const [rawKey, value] of Object.entries(options || {})) {
    if (value === undefined || value === null) continue;
    const key = toCliFlagName(rawKey);
    if (typeof value === 'boolean') {
      argv.push(value ? `--${key}` : `--no-${key}`);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null) {
          argv.push(`--${key}=${String(item)}`);
        }
      }
    } else {
      argv.push(`--${key}=${String(value)}`);
    }
  }

  return argv;
}

function sanitizeLabel(label) {
  if (typeof label !== 'string') return '';
  return label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_LABEL_LENGTH);
}

function capConcat(chunks, chunk, total) {
  if (total.bytes >= STDIO_CAP_BYTES) return;
  const room = STDIO_CAP_BYTES - total.bytes;
  chunks.push(chunk.byteLength > room ? chunk.subarray(0, room) : chunk);
  total.bytes += Math.min(chunk.byteLength, room);
}

function parseJsonResponse(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return { parsed: null, parseError: false };
  try {
    return { parsed: JSON.parse(text), parseError: false };
  } catch {
    const lastBrace = text.lastIndexOf('\n{');
    if (lastBrace !== -1) {
      try {
        return { parsed: JSON.parse(text.slice(lastBrace + 1)), parseError: false };
      } catch {
        // Fall through.
      }
    }
    return { parsed: text, parseError: true };
  }
}

/**
 * Default subprocess runner using `spawn` with piped stdin (Tabbit CLI pattern),
 * capped stdio buffers, wall-clock timeout (SIGTERM -> 2s SIGKILL), and AbortSignal.
 */
function defaultSpawnRunner(command, argv, { cwd, env, stdin = '', timeoutMs, signal }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, argv, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      resolve({ error, stdout: '', stderr: '', timedOut: false, cancelled: false, exitCode: 1 });
      return;
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    const outTotal = { bytes: 0 };
    const errTotal = { bytes: 0 };
    let settled = false;
    let timedOut = false;
    let cancelled = false;

    const killChild = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore kill race.
      }
      const hardKill = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore already-dead process.
        }
      }, 2000);
      hardKill.unref?.();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      cancelled = true;
      killChild();
    };
    if (signal?.aborted) {
      onAbort();
    } else {
      signal?.addEventListener('abort', onAbort, { once: true });
    }

    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    child.stdout.on('data', (chunk) => capConcat(stdoutChunks, chunk, outTotal));
    child.stderr.on('data', (chunk) => capConcat(stderrChunks, chunk, errTotal));
    child.on('error', (error) => {
      settle({
        error,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        cancelled,
        exitCode: 1,
      });
    });
    child.on('close', (exitCode) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      const failed = timedOut || cancelled || exitCode !== 0;
      settle({
        error: failed ? Object.assign(new Error(stderr.trim() || `CLI exited with code ${exitCode}`), { code: exitCode }) : null,
        stdout,
        stderr,
        timedOut,
        cancelled,
        exitCode: exitCode ?? 1,
      });
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE when child exits before consuming stdin.
    });
    child.stdin.end(stdin, 'utf8');
  });
}

/**
 * Core runtime service published as `ctx.edgeAgent` inside DSH.
 *
 * Modeled after TabbitClient:
 * - Background headless Microsoft Edge by default (`headed: false`)
 * - Per-task serialization (`withTaskLock`) + global concurrency limit (4)
 * - Stdin-piped `nodejs` code execution with Electron-safe Node spawning
 * - Per-DSH-session task naming & automatic cleanup on `agent/disposed`
 * - Serialized headless `web_fetch` helper (`withFetchTask`)
 */
export class EdgeAgentService {
  constructor(readSettings, logger, overrides = {}) {
    this.readSettings = readSettings;
    this.logger = logger;
    this.packageRoot = overrides.packageRoot || PACKAGE_ROOT;
    this.cliPath = overrides.cliPath || CLI_PATH;
    this.spawnRunner = overrides.spawnRunner || defaultSpawnRunner;

    /** @type {Map<string, Promise<void>>} */
    this.taskQueues = new Map();
    this.inFlight = 0;
    /** @type {Array<() => void>} */
    this.waiters = [];
    this.fetchQueue = Promise.resolve();

    /** @type {Map<string, Map<string, { attached: boolean, ephemeral: boolean, autoOwned: boolean }>>} */
    this.sessionRegistry = new Map();
    /** @type {Map<string, string>} */
    this.defaultTaskNames = new Map();
    /** @type {Set<string>} */
    this.pageAccessGrants = new Set();
    /** @type {Set<string>} */
    this.attachGrants = new Set();
    /** @type {Map<string, Set<string>>} */
    this.intranetGrants = new Map();
    /** @type {Set<AbortController>} */
    this.activeControllers = new Set();
  }

  currentSettings() {
    return this.readSettings();
  }

  workspaceDir() {
    const settings = this.currentSettings();
    const resolved = resolveWorkspaceDir(process.env, { workspaceDir: settings.workspaceDir });
    return ensureWorkspaceDir(resolved, this.packageRoot);
  }

  taskArtifactsDir(taskName) {
    return ensureTaskArtifactsDir(this.workspaceDir(), taskName);
  }

  /**
   * Establish and remember the default per-conversation task name on first call
   * (Tabbit pattern: `<label>-edge-<id4>` or `edge-dsh-<id4>`).
   */
  defaultTaskFor(agentId, label) {
    const existing = this.defaultTaskNames.get(agentId);
    if (existing !== undefined) return existing;
    const shortId = String(agentId || 'shared')
      .replace(/^session-/u, '')
      .replace(/[^a-zA-Z0-9]/g, '')
      .slice(0, 6)
      .toLowerCase() || 'dsh';
    const clean = sanitizeLabel(label);
    const taskName = clean ? `${clean}-edge-${shortId}` : `edge-dsh-${shortId}`;
    this.defaultTaskNames.set(agentId, taskName);
    return taskName;
  }

  currentDefaultTask(agentId) {
    return this.defaultTaskNames.get(agentId);
  }

  resolveSessionForAction(action, requestedSession, agentId, label) {
    if (typeof requestedSession === 'string' && requestedSession.trim() !== '') {
      return { session: requestedSession.trim(), autoOwned: false };
    }
    if (action === 'attach' || action === 'detach') {
      return { session: ATTACH_DEFAULT_SESSION, autoOwned: false };
    }
    if (action === 'nodejs' && agentId) {
      return { session: this.defaultTaskFor(agentId, label), autoOwned: true };
    }
    return { session: this.currentSettings().defaultSession || 'edge', autoOwned: false };
  }

  rememberSession(agentId, sessionName, meta = {}) {
    if (!agentId || !sessionName) return;
    let sessions = this.sessionRegistry.get(agentId);
    if (!sessions) {
      sessions = new Map();
      this.sessionRegistry.set(agentId, sessions);
    }
    const prev = sessions.get(sessionName);
    sessions.set(sessionName, {
      attached: meta.attached ?? prev?.attached ?? false,
      ephemeral: meta.ephemeral ?? prev?.ephemeral ?? false,
      autoOwned: meta.autoOwned ?? prev?.autoOwned ?? false,
    });
  }

  forgetSession(agentId, sessionName) {
    this.sessionRegistry.get(agentId)?.delete(sessionName);
    if (this.defaultTaskNames.get(agentId) === sessionName) {
      this.defaultTaskNames.delete(agentId);
    }
  }

  trackedSessions(agentId) {
    const sessions = this.sessionRegistry.get(agentId);
    if (!sessions) return [];
    const defaultTask = this.defaultTaskNames.get(agentId);
    return [...sessions.entries()].map(([name, meta]) => ({
      task: name,
      isDefault: name === defaultTask,
      ...meta,
    }));
  }

  hasPageAccessGrant(agentId) {
    return this.pageAccessGrants.has(agentId);
  }

  grantPageAccess(agentId) {
    this.pageAccessGrants.add(agentId);
  }

  hasAttachGrant(agentId) {
    return this.attachGrants.has(agentId);
  }

  grantAttach(agentId) {
    this.attachGrants.add(agentId);
  }

  hasIntranetGrant(agentId, origin) {
    return this.intranetGrants.get(agentId)?.has(origin) ?? false;
  }

  grantIntranet(agentId, origin) {
    let origins = this.intranetGrants.get(agentId);
    if (!origins) {
      origins = new Set();
      this.intranetGrants.set(agentId, origins);
    }
    origins.add(origin);
  }

  async acquireSlot() {
    if (this.inFlight >= MAX_CONCURRENT_CALLS) {
      await new Promise((resolve) => this.waiters.push(resolve));
    }
    this.inFlight += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlight -= 1;
      this.waiters.shift()?.();
    };
  }

  async withTaskLock(taskKey, fn) {
    const key = taskKey || '__global__';
    const prev = this.taskQueues.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    this.taskQueues.set(key, run.then(() => undefined, () => undefined));
    return await run;
  }

  async withFetchTask(run) {
    const current = this.fetchQueue.then(async () => {
      try {
        return await run();
      } finally {
        await this.invokeCli({
          action: 'finish',
          session: FETCH_TASK_NAME,
          timeoutMs: 15_000,
        }).catch(() => {});
      }
    });
    this.fetchQueue = current.then(() => undefined, () => undefined);
    return await current;
  }

  async allocateScreenshotPath(ext = 'png') {
    const safeExt = ['png', 'jpeg', 'jpg', 'webp'].includes(String(ext).toLowerCase())
      ? String(ext).toLowerCase()
      : 'png';
    const dir = screenshotsDir(this.workspaceDir());
    await mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const rand = randomBytes(4).toString('hex');
    return path.join(dir, `shot-${stamp}-${rand}.${safeExt}`);
  }

  /**
   * Execute `edge-agent.cjs` serialized per task/session, with concurrency limit,
   * piped stdin support, strict timeout, and AbortSignal cancellation.
   */
  async invokeCli({ action, session, args = [], options = {}, stdin = '', cwd, timeoutMs, signal }) {
    const taskKey = session || action;
    return await this.withTaskLock(taskKey, async () => {
      const release = await this.acquireSlot();
      const settings = this.currentSettings();
      const workspaceDir = this.workspaceDir();
      const effectiveTimeout = Math.min(300_000, Math.max(5_000, Number(timeoutMs) || settings.commandTimeoutMs));
      const effectiveOptions = { ...(options || {}) };

      if (action === 'open' || action === 'ensure' || action === 'nodejs') {
        if (effectiveOptions.headed === undefined) effectiveOptions.headed = settings.headed;
        if (effectiveOptions.persistent === undefined) effectiveOptions.persistent = settings.persistent;
      }

      const argv = buildCliArgv({ action, session, args, options: effectiveOptions });
      const nodeInfo = resolveNodeExecutable(process.env);
      const childEnv = buildNodeSpawnEnv(process.env, nodeInfo);
      childEnv.EDGE_AGENT_HOME = workspaceDir;

      const controller = new AbortController();
      this.activeControllers.add(controller);

      const onCallerAbort = () => controller.abort(signal?.reason || new Error('Cancelled by user'));
      if (signal) {
        if (signal.aborted) {
          this.activeControllers.delete(controller);
          release();
          return { ok: false, exitCode: 1, error: 'Operation cancelled by caller.', cancelled: true };
        }
        signal.addEventListener('abort', onCallerAbort, { once: true });
      }

      try {
        const execResult = await this.spawnRunner(nodeInfo.command, [this.cliPath, ...argv], {
          cwd: cwd && fs.existsSync(cwd) ? cwd : workspaceDir,
          env: childEnv,
          stdin,
          timeoutMs: effectiveTimeout,
          signal: controller.signal,
        });

        const { parsed } = parseJsonResponse(execResult.stdout);

        if (execResult.cancelled || signal?.aborted) {
          return { ok: false, exitCode: 1, cancelled: true, error: 'Operation cancelled.' };
        }
        if (execResult.timedOut) {
          return {
            ok: false,
            exitCode: 1,
            timedOut: true,
            error: `Edge command "${action}" timed out after ${effectiveTimeout}ms. Verify page state before retrying side-effectful actions.`,
            data: parsed,
          };
        }
        if (execResult.error) {
          const errorMessage =
            (parsed && typeof parsed === 'object' && typeof parsed.error === 'string' && parsed.error) ||
            execResult.stderr.trim() ||
            execResult.error.message ||
            `Command "${action}" failed`;
          return {
            ok: false,
            exitCode: typeof execResult.exitCode === 'number' ? execResult.exitCode : 1,
            error: errorMessage,
            data: parsed,
          };
        }
        if (parsed && typeof parsed === 'object' && parsed.isError === true) {
          return {
            ok: false,
            exitCode: 1,
            error: typeof parsed.error === 'string' ? parsed.error : `Command "${action}" returned an error.`,
            data: parsed,
          };
        }
        return { ok: true, exitCode: 0, data: parsed };
      } finally {
        if (signal) signal.removeEventListener('abort', onCallerAbort);
        this.activeControllers.delete(controller);
        release();
      }
    });
  }

  /**
   * Tabbit-style code-first execution in headless background Edge (`edge-agent nodejs`).
   * Pipes JS code over stdin so there are no shell/quoting/length issues.
   */
  async evaluateCode({ task, code, headed, persistent, finish = false, deleteData = false, cwd, timeoutMs, signal }) {
    const options = {};
    if (headed !== undefined) options.headed = Boolean(headed);
    if (persistent !== undefined) options.persistent = Boolean(persistent);
    if (finish) options.finish = true;
    if (deleteData) options['delete-data'] = true;

    return await this.invokeCli({
      action: 'nodejs',
      session: task,
      options,
      stdin: String(code || ''),
      cwd,
      timeoutMs,
      signal,
    });
  }

  async doctor(task) {
    return await runDoctor({
      packageRoot: this.packageRoot,
      workspaceDir: this.workspaceDir(),
      packageVersion: pkg.version,
      ...(task ? { task } : {}),
    });
  }

  /**
   * Clean up per-agent grants and finish auto-owned / ephemeral background tasks.
   * Attached user-browser sessions are ALWAYS detached (never force-closed).
   */
  async releaseAgent(agentId) {
    this.pageAccessGrants.delete(agentId);
    this.attachGrants.delete(agentId);
    this.intranetGrants.delete(agentId);
    this.defaultTaskNames.delete(agentId);

    const tracked = this.sessionRegistry.get(agentId);
    this.sessionRegistry.delete(agentId);
    if (!tracked || tracked.size === 0) return;

    const autoCleanup = this.currentSettings().cleanupOnSessionEnd === true;
    const targets = [...tracked.entries()].filter(
      ([, meta]) => meta.ephemeral || (autoCleanup && meta.autoOwned),
    );
    if (targets.length === 0) return;

    await Promise.all(targets.map(async ([sessionName]) => {
      try {
        // `finish` automatically detaches attached personal Edge sessions and closes headless owned tasks.
        await this.invokeCli({ action: 'finish', session: sessionName, timeoutMs: 15_000 });
      } catch (error) {
        this.logger?.warn?.(`edge-agent: cleanup finish failed for task "${sessionName}": ${error?.message ?? error}`);
      }
    }));
  }

  releaseAll() {
    for (const controller of this.activeControllers) {
      try {
        controller.abort(new Error('edge-agent plugin disposed'));
      } catch {
        // Ignore abort errors during shutdown.
      }
    }
    this.activeControllers.clear();
    this.pageAccessGrants.clear();
    this.attachGrants.clear();
    this.intranetGrants.clear();
    this.defaultTaskNames.clear();
    this.sessionRegistry.clear();
  }
}
