import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fallbackDefineTool, tryImportHostDependency } from './host-deps.mjs';

const require = createRequire(import.meta.url);
const { formatDoctorText } = require('../lib/doctor.cjs');

const dshToolsMod = await tryImportHostDependency('@deepseek-ai/dsh-tools');
const defineTool = typeof dshToolsMod?.defineTool === 'function' ? dshToolsMod.defineTool : fallbackDefineTool;

const IMAGE_MEDIA_BY_EXT = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
});

const ACTION_NAME_PATTERN = /^[a-z][a-z0-9-]{0,40}$/;

const EDGE_BROWSER_DESCRIPTION = [
  'Control Microsoft Edge silently in background (headless by default, no browser window pops up) via genuine Playwright.',
  'PREFERRED MODE (Tabbit-style code-first): pass `code` (an async function body) — auto-starts and reuses a background Edge task in one call.',
  'Available helpers in `code`: `page` (current page), `context`, `browser`, `pages()`, `usePage(pageOrIndex)`, `state` (persists across calls in the same live task), `observe({ maxChars })` (compact ARIA snapshot + URL/title), `artifactPath(name)`, `assert(cond, msg)`.',
  'Return small JSON-serializable values. To inspect a screenshot visually, save it via `await page.screenshot({ path: artifactPath("shot.png") })` and return `{ screenshots: [artifactPath("shot.png")] }` — screenshots are automatically attached as image blocks.',
  'Pass `finish: true` on your final call to close the background Edge task cleanly (add `delete_data: true` to wipe its profile too).',
  'Pass `list_tasks: true` (no code needed) to view tasks this conversation already has open.',
  'Only pass `headed: true` if manual user login/CAPTCHA is required; cookies persist so subsequent background headless runs reuse the same login.',
  'SEMANTIC CLI MODE: alternatively pass `action` (`ensure`, `snapshot`, `find`, `click`, `fill`, `screenshot`, `tab-list`, `attach`, `detach`, `list`, `finish`, `close`, `delete-data`) with `args`/`options`.',
  'To operate already-open personal Edge tabs, use `action: "attach"` with `options: { extension: "msedge" }` or `{ cdp: "msedge" }`, and finish with `action: "detach"`.',
].join(' ');

const EDGE_DOCTOR_DESCRIPTION = [
  'Zero-side-effect health & inventory check for Microsoft Edge automation: verifies Node.js, Playwright CLI, installed Microsoft Edge path/version, writable workspace, active background tasks (plus open tabs when `task` is passed), and discoverable personal Edge attach channels (`--extension=msedge` / `--cdp=msedge`).',
].join(' ');

/**
 * Strip `undefined`, non-finite numbers, and `-0` recursively so DSH's lossless
 * JSON validator never rejects a tool result.
 *
 * @param {unknown} value
 */
export function pruneUndefined(value) {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0))) {
      return null;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => {
      const next = pruneUndefined(item);
      return next === undefined ? null : next;
    });
  }
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    const next = pruneUndefined(item);
    if (next !== undefined) out[key] = next;
  }
  return out;
}

function isInsideDir(baseDir, candidatePath) {
  const rel = path.relative(path.resolve(baseDir), path.resolve(candidatePath));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Load screenshot files into DSH's attachment store (up to 8 images, matching dsh-tabbit).
 */
async function loadScreenshots(ctx, filePaths, allowedRoot, signal) {
  const attachments = typeof ctx.get === 'function' ? ctx.get('attachments') : undefined;
  const records = [];
  for (const filePath of filePaths.slice(0, 8)) {
    if (!isInsideDir(allowedRoot, filePath)) {
      records.push({
        path: filePath,
        attached: false,
        error: 'Screenshot path is outside the allowed Edge Agent workspace/artifacts directory.',
      });
      continue;
    }
    const ext = path.extname(filePath).slice(1).toLowerCase();
    const mediaType = IMAGE_MEDIA_BY_EXT[ext];
    if (!mediaType) {
      records.push({ path: filePath, attached: false, error: `Unsupported image extension ".${ext}".` });
      continue;
    }
    if (!attachments || typeof attachments.saveImage !== 'function') {
      records.push({ path: filePath, attached: false, error: 'DSH attachment service unavailable; screenshot left on disk.' });
      continue;
    }
    try {
      const info = await stat(filePath);
      const maxBytes = Math.min(
        attachments.imageLimits?.maxImageBytes ?? 5_000_000,
        attachments.imageLimits?.maxMessageImageBytes ?? 8_000_000,
      );
      if (info.size > maxBytes) {
        records.push({
          path: filePath,
          attached: false,
          error: `Image is ${info.size} bytes (cap ${maxBytes}); retry without fullPage or use jpeg/webp.`,
        });
        continue;
      }
      if (signal?.aborted) break;
      const data = await readFile(filePath);
      const ref = await attachments.saveImage({ data: new Uint8Array(data), mediaType });
      records.push({ path: filePath, attached: true, attachment: ref });
    } catch (error) {
      records.push({
        path: filePath,
        attached: false,
        error: `Failed to read screenshot: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  return records;
}

/**
 * Render structured tool output into DSH ContentBlocks (bounded JSON text + image blocks).
 */
export function renderBrowserResult(value, maxChars = 30_000) {
  const { screenshotRecords, ...textual } = value || {};
  const payload = Array.isArray(screenshotRecords) && screenshotRecords.length > 0
    ? {
        ...textual,
        screenshots: screenshotRecords.map((s) => (
          s.error ? { path: s.path, attached: false, error: s.error } : { path: s.path, attached: true }
        )),
      }
    : textual;

  let text;
  try {
    text = JSON.stringify(payload, null, 2);
  } catch {
    text = String(payload);
  }
  if (text.length > maxChars) {
    text = [
      text.slice(0, maxChars),
      '',
      `… (output truncated at ${maxChars} chars; narrow your observe({ maxChars }) / snapshot({ depth: 4 }) or return smaller JSON)`,
    ].join('\n');
  }
  const blocks = [{ type: 'text', text }];
  for (const shot of screenshotRecords || []) {
    if (shot.attachment !== undefined) {
      blocks.push({ type: 'image', attachment: shot.attachment });
    }
  }
  return blocks;
}

/**
 * Register native `edge_browser` and `edge_doctor` tools on `ctx.tools`.
 */
export function registerTools(ctx, service) {
  const tools = (typeof ctx.get === 'function' ? ctx.get('tools') : undefined) ?? ctx.tools;
  if (!tools || typeof tools.register !== 'function') {
    ctx.logger?.warn?.('edge-agent: DSH tools service is unavailable; skipping tool registration.');
    return [];
  }

  const edgeBrowserTool = defineTool({
    name: 'edge_browser',
    description: EDGE_BROWSER_DESCRIPTION,
    parameters: {
      code: {
        type: 'string',
        description:
          'Preferred (Tabbit-style): async JavaScript body to run inside headless background Microsoft Edge. Globals: page, context, browser, pages(), usePage(p), state, observe({ maxChars }), artifactPath(name), assert. Return JSON-serializable data.',
      },
      action: {
        type: 'string',
        description:
          'Optional Playwright/Edge semantic CLI action when not using `code` (e.g. ensure, snapshot, find, click, fill, screenshot, tab-list, attach, detach, list, finish, close, delete-data).',
      },
      task: {
        type: 'string',
        description:
          'Named background Edge task/session. Omit to use this conversation\'s default isolated background task (auto-cleaned on conversation end). Pass a fixed name like "work" to share persistent cookies across conversations.',
      },
      label: {
        type: 'string',
        description:
          'Short readable name for the default background task on the first call in a conversation (e.g. "github-search"). Ignored once the default task is established.',
      },
      list_tasks: {
        type: 'boolean',
        description:
          'List background Edge tasks currently tracked by this conversation (zero browser I/O). Ignores code/action.',
      },
      finish: {
        type: 'boolean',
        description:
          'Close this background Edge task (or detach if attached) after this call finishes. Set true on your final call for one-off work.',
      },
      delete_data: {
        type: 'boolean',
        description: 'Only with finish: true. Also delete the persistent browser profile data for this task.',
      },
      headed: {
        type: 'boolean',
        description:
          'Override headless background default. Keep false/omitted for silent background execution; set true only when the user needs to see the window (e.g. manual login or CAPTCHA).',
      },
      args: {
        type: 'array',
        items: { type: 'string' },
        description: 'Positional arguments for semantic `action` mode (e.g. ["https://example.com"], ["e4"]).',
      },
      options: {
        type: 'object',
        additionalProperties: true,
        description: 'Optional CLI flags for semantic `action` mode (e.g. { depth: 4, maxResults: 5, extension: "msedge", cdp: "msedge" }).',
      },
      session: {
        type: 'string',
        description: 'Alias for `task` (kept for backward compatibility).',
      },
      ephemeral: {
        type: 'boolean',
        description: 'Auto-close/detach a named task when the current DSH conversation ends.',
      },
      attach_screenshot: {
        type: 'boolean',
        description: 'Attach captured screenshots into model context as image blocks (defaults to true).',
      },
      timeout_ms: {
        type: 'integer',
        description: 'Per-call timeout in milliseconds (5000 to 300000; defaults to plugin setting).',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => renderBrowserResult(value, service.currentSettings().maxOutputChars),
    },
    timeoutMs: 310_000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const agentId = exec?.agent !== undefined ? String(exec.agent.id) : 'shared';
      const callerCwd = typeof exec?.agent?.cwd === 'string' ? exec.agent.cwd : undefined;
      const requestedTask = (typeof args.task === 'string' && args.task.trim() !== '')
        ? args.task.trim()
        : (typeof args.session === 'string' && args.session.trim() !== '' ? args.session.trim() : undefined);

      // ── Branch 1: zero-I/O task memory readout (Tabbit pattern) ──────────
      if (args.list_tasks === true) {
        const tasks = service.trackedSessions(agentId);
        const defaultTask = service.currentDefaultTask(agentId);
        return pruneUndefined({
          status: 'succeeded',
          taskCount: tasks.length,
          ...(defaultTask !== undefined ? { defaultTask } : {}),
          tasks,
        });
      }

      const rawAction = typeof args.action === 'string' ? args.action.trim() : '';
      const hasCode = typeof args.code === 'string' && args.code.trim() !== '';

      // ── Branch 2: Tabbit-style code-first execution (headless default!) ──
      if (hasCode && (rawAction === '' || rawAction === 'nodejs' || rawAction === 'run-code')) {
        const { session: task, autoOwned } = service.resolveSessionForAction('nodejs', requestedTask, agentId, args.label);
        const outcome = await service.evaluateCode({
          task,
          code: args.code,
          headed: args.headed,
          finish: args.finish === true,
          deleteData: args.delete_data === true,
          cwd: callerCwd,
          timeoutMs: args.timeout_ms,
          signal: exec?.signal,
        });

        const codeSessionMeta = {
          ...(autoOwned ? { autoOwned: true } : {}),
          ...(args.ephemeral !== undefined ? { ephemeral: Boolean(args.ephemeral) } : {}),
        };

        if (!outcome.ok) {
          if (args.finish === true && outcome.data?.finished === true) {
            service.forgetSession(agentId, task, { closed: true });
          } else {
            // A failed/timed-out/cancelled run (even with finish: true if finish did not complete)
            // may leave the daemon alive; keep tracking it so conversation cleanup can finish it.
            service.rememberSession(agentId, task, codeSessionMeta);
          }
          return pruneUndefined({
            status: 'failed',
            mode: 'nodejs',
            task,
            error: outcome.error,
            ...(outcome.timedOut ? { timedOut: true } : {}),
            ...(outcome.cancelled ? { cancelled: true } : {}),
            ...(outcome.data !== null && outcome.data !== undefined ? { result: outcome.data } : {}),
          });
        }

        const data = outcome.data && typeof outcome.data === 'object' ? outcome.data : {};
        if (args.finish === true && data.finished !== false) {
          service.forgetSession(agentId, task, { closed: true });
        } else {
          service.rememberSession(agentId, task, codeSessionMeta);
        }

        let screenshotRecords;
        if (args.attach_screenshot !== false && Array.isArray(data.screenshots) && data.screenshots.length > 0) {
          const artifactsRoot = service.taskArtifactsDir(task);
          screenshotRecords = await loadScreenshots(ctx, data.screenshots, artifactsRoot, exec?.signal);
        }

        return pruneUndefined({
          status: 'succeeded',
          mode: 'nodejs',
          task,
          reused: data.reused,
          headed: data.headed,
          url: data.url,
          tabCount: data.tabCount,
          value: data.value ?? null,
          ...(args.finish === true ? { finished: true, finishStatus: data.finishStatus } : {}),
          ...(screenshotRecords ? { screenshotRecords } : {}),
        });
      }

      // ── Branch 3: `finish: true` standalone without code/action ──────────
      if (!rawAction && !hasCode && args.finish === true) {
        const target = requestedTask || service.currentDefaultTask(agentId) || service.currentSettings().defaultSession;
        const outcome = await service.invokeCli({
          action: 'finish',
          session: target,
          options: args.delete_data === true ? { 'delete-data': true } : {},
          cwd: callerCwd,
          timeoutMs: args.timeout_ms,
          signal: exec?.signal,
        });
        if (outcome.ok) service.forgetSession(agentId, target, { closed: true });
        return pruneUndefined({
          status: outcome.ok ? 'succeeded' : 'failed',
          action: 'finish',
          task: target,
          ...(outcome.ok ? { result: outcome.data, finished: true } : { error: outcome.error }),
        });
      }

      // ── Branch 4: Semantic Playwright CLI action mode ────────────────────
      if (!rawAction) {
        return pruneUndefined({
          status: 'failed',
          error: 'Provide `code` (recommended headless Playwright script), `action` (semantic CLI command), `list_tasks: true`, or `finish: true`.',
        });
      }

      if (!ACTION_NAME_PATTERN.test(rawAction)) {
        return pruneUndefined({
          status: 'failed',
          error: `Invalid action "${rawAction}". Pass a lowercase Playwright/Edge CLI command such as "ensure", "snapshot", "click", "attach", or "finish".`,
        });
      }

      if (rawAction === 'doctor' || rawAction === 'diagnose') {
        const report = await service.doctor(requestedTask);
        return pruneUndefined({
          status: report.ok ? 'succeeded' : 'failed',
          action: rawAction,
          result: report,
        });
      }

      const { session, autoOwned } = service.resolveSessionForAction(rawAction, requestedTask, agentId, args.label);
      const positional = Array.isArray(args.args) ? args.args.map((v) => String(v)) : [];
      const options = args.options && typeof args.options === 'object' && !Array.isArray(args.options)
        ? { ...args.options }
        : {};

      if (args.headed !== undefined && (rawAction === 'open' || rawAction === 'ensure' || rawAction === 'nodejs')) {
        options.headed = Boolean(args.headed);
      }
      if (rawAction === 'finish' && args.delete_data === true && options['delete-data'] === undefined && options.deleteData === undefined) {
        options['delete-data'] = true;
      }
      if (hasCode && rawAction === 'eval' && positional.length === 0) {
        positional.unshift(args.code);
      }

      let managedScreenshotPath = null;
      const shouldAttachShot = rawAction === 'screenshot' && args.attach_screenshot !== false;
      if (rawAction === 'screenshot') {
        if (typeof options.filename === 'string' && options.filename.trim() !== '') {
          managedScreenshotPath = path.resolve(callerCwd || service.workspaceDir(), options.filename.trim());
          options.filename = managedScreenshotPath;
        } else if (shouldAttachShot) {
          managedScreenshotPath = await service.allocateScreenshotPath(options.type || 'png');
          options.filename = managedScreenshotPath;
        }
      }

      const outcome = await service.invokeCli({
        action: rawAction,
        session,
        args: positional,
        options,
        cwd: callerCwd,
        timeoutMs: args.timeout_ms,
        signal: exec?.signal,
      });

      const actionEphemeral = args.ephemeral !== undefined ? { ephemeral: Boolean(args.ephemeral) } : {};

      if (!outcome.ok) {
        if (rawAction === 'nodejs') {
          if (options.finish === true && outcome.data?.finished === true) {
            service.forgetSession(agentId, session, { closed: true });
          } else {
            service.rememberSession(agentId, session, {
              ...(autoOwned ? { autoOwned: true } : {}),
              ...actionEphemeral,
            });
          }
        }
        return pruneUndefined({
          status: 'failed',
          action: rawAction,
          session,
          error: outcome.error,
          ...(outcome.timedOut ? { timedOut: true } : {}),
          ...(outcome.cancelled ? { cancelled: true } : {}),
          ...(outcome.data !== null && outcome.data !== undefined ? { result: outcome.data } : {}),
        });
      }

      if (rawAction === 'attach') {
        service.rememberSession(agentId, session, { attached: true, ...actionEphemeral });
      } else if (rawAction === 'open') {
        service.rememberSession(agentId, session, { attached: false, ...actionEphemeral });
      } else if (rawAction === 'ensure' || rawAction === 'nodejs') {
        if (rawAction === 'nodejs' && options.finish === true) {
          service.forgetSession(agentId, session, { closed: true });
        } else {
          service.rememberSession(agentId, session, {
            ...(autoOwned ? { autoOwned: true } : {}),
            ...actionEphemeral,
          });
        }
      } else if (rawAction === 'close' || rawAction === 'detach' || rawAction === 'finish' || rawAction === 'delete-data') {
        service.forgetSession(agentId, session, { closed: true });
      }

      let finishOutcome = {};
      if (args.finish === true && !['close', 'detach', 'finish', 'delete-data'].includes(rawAction)) {
        const fin = await service.invokeCli({
          action: 'finish',
          session,
          options: args.delete_data === true ? { 'delete-data': true } : {},
          cwd: callerCwd,
          timeoutMs: 15_000,
        });
        if (fin.ok) service.forgetSession(agentId, session, { closed: true });
        finishOutcome = fin.ok ? { finished: true } : { finishError: fin.error };
      }

      let screenshotRecords;
      if (shouldAttachShot && managedScreenshotPath) {
        screenshotRecords = await loadScreenshots(ctx, [managedScreenshotPath], service.workspaceDir(), exec?.signal);
      }

      return pruneUndefined({
        status: 'succeeded',
        action: rawAction,
        session,
        result: outcome.data,
        ...finishOutcome,
        ...(screenshotRecords ? { screenshotRecords } : {}),
      });
    },
  });

  const edgeDoctorTool = defineTool({
    name: 'edge_doctor',
    description: EDGE_DOCTOR_DESCRIPTION,
    parameters: {
      task: {
        type: 'string',
        description: 'Optional running task/session name to also inspect its open tabs without launching any browser.',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: value.summary || JSON.stringify(value, null, 2) }],
    },
    timeoutMs: 30_000,
    isConcurrencySafe: () => true,
    async execute(args) {
      const task = typeof args?.task === 'string' && args.task.trim() !== '' ? args.task.trim() : undefined;
      const report = await service.doctor(task);
      return pruneUndefined({
        ...report,
        summary: formatDoctorText(report),
      });
    },
  });

  const disposers = [];
  for (const tool of [edgeBrowserTool, edgeDoctorTool]) {
    try {
      const dispose = tools.register(tool);
      if (typeof dispose === 'function') disposers.push(dispose);
    } catch (error) {
      ctx.logger?.warn?.(`edge-agent: failed to register tool "${tool.name}": ${error?.message ?? error}`);
    }
  }
  return disposers;
}
