#!/usr/bin/env node
'use strict';

const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { version } = require('./package.json');
const { resolveWorkspaceDir, ensureWorkspaceDir } = require('./lib/workspace.cjs');
const {
  findCommandToken,
  extractEdgeBooleanFlags,
  resolveArgsFilePaths,
  applyEdgeDefaults,
  shouldPreserveCwd,
  inferJsonFlag,
  buildEdgeHelpText,
} = require('./lib/cli-helpers.cjs');
const {
  ensureTaskArtifactsDir,
  buildNodejsWrapper,
  unwrapNodejsOutput,
} = require('./lib/nodejs-harness.cjs');
const { loadPlaywrightCli, runDoctor, formatDoctorText } = require('./lib/doctor.cjs');

const NODEJS_HELP = [
  'edge-agent nodejs [code]',
  '',
  'Run an async Playwright JavaScript body inside a background (headless) Microsoft Edge task.',
  'Auto-starts the task if not open and reuses it across calls (Tabbit CLI style).',
  '',
  'Injected helpers:',
  '  page, context, browser, pages(), usePage(pageOrIndex), state (persists across calls),',
  '  observe({ maxChars }), artifactPath(filename), assert(condition, message)',
  '',
  'Code input (in priority order):',
  '  --file / --filename <path>  read JavaScript from a local file (relative to caller cwd)',
  '  --code <js>                 inline JavaScript body',
  '  [code]                      positional JavaScript body',
  '  <stdin>                     pipe JavaScript via stdin (e.g. heredoc <<\'JS\' ... JS)',
  '',
  'Options:',
  '  --task / -s <name>          task/session name (defaults to "edge")',
  '  --headed / --no-headed      show browser window (default: headless background)',
  '  --persistent / --no-persistent  persist cookies/storage (default: --persistent)',
  '  --profile <dir>             custom persistent user data directory',
  '  --idle-timeout <ms>         auto-stop headless daemon after idle ms (default: 3600000)',
  '  --finish                    close/detach the task after this call finishes',
  '  --delete-data               with --finish, also wipe the task profile data',
].join('\n');

const ENSURE_HELP = [
  'edge-agent ensure [url]',
  '',
  'Reuse an already-open Edge session, or start a background (headless) persistent Microsoft Edge session if not running.',
  'When the session is already open and [url] is provided, navigates to [url] without restarting the browser.',
  '',
  'Arguments:',
  '  [url]                       optional URL to open or navigate to',
  'Options:',
  '  --task / -s <name>          task/session name (defaults to "edge")',
  '  --browser                   browser channel (defaults to msedge)',
  '  --config                    path to the configuration file',
  '  --device                    emulate a specific device',
  '  --headed / --no-headed      show browser window or run headless in background (defaults to headless)',
  '  --idle-timeout              shut the session down after inactivity (ms)',
  '  --mobile                    emulate a mobile device',
  '  --persistent / --no-persistent  use persistent profile (defaults to --persistent)',
  '  --profile                   path to a persistent user data directory',
].join('\n');

const FINISH_HELP = [
  'edge-agent finish [--task <name>] [--delete-data]',
  '',
  'Idempotently finish a background Edge task (closes headless/owned sessions; detaches attached personal Edge sessions without closing tabs).',
  '',
  'Options:',
  '  --task / -s <name>          task/session name (defaults to "edge")',
  '  --delete-data               also delete persistent profile data for this task',
].join('\n');

const DIAGNOSE_HELP = [
  'edge-agent diagnose [--task <name>]  (alias: doctor)',
  '',
  'Zero-side-effect health & inventory check: Node.js, Microsoft Edge, Playwright CLI, workspace, active tasks, optional task tabs, and attachable Edge channels.',
].join('\n');

function emitOutput(json, payload, text) {
  if (json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(text);
  }
}

function emitError(json, message, extra = {}) {
  if (json) {
    console.log(JSON.stringify({ ok: false, isError: true, error: message, ...extra }, null, 2));
  } else {
    console.error(message);
  }
  process.exitCode = 1;
}

function parseJsonLoose(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function extractFlagValue(argv, names) {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') break;
    for (const name of names) {
      if (token === name && argv[i + 1] && !argv[i + 1].startsWith('-')) {
        return argv[i + 1];
      }
      if (token.startsWith(`${name}=`)) {
        return token.slice(name.length + 1);
      }
    }
  }
  return undefined;
}

function readStdinText() {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

/**
 * Ensure a daemon session is running (reusing an existing compatible session
 * without restarting it). Returns `{ entry, session, reused, pid }`.
 */
async function ensureDaemonSession(args, pw, sessionName) {
  const clientInfo = pw.registryMod.createClientInfo();
  const registry = await pw.registryMod.Registry.load();
  const existingEntry = registry.entry(clientInfo, sessionName);

  if (existingEntry) {
    const existing = new pw.sessionMod.Session(existingEntry);
    if (existing.isCompatible(clientInfo) && await existing.canConnect()) {
      return {
        clientInfo,
        registry,
        entry: existingEntry,
        session: existing,
        reused: true,
        pid: null,
      };
    }
    await existing.stop().catch(() => {});
  }

  const startArgs = {
    session: sessionName,
    browser: args.browser ?? 'msedge',
    headed: Boolean(args.headed),
    persistent: args.persistent !== false,
    ...(args.profile ? { profile: args.profile } : {}),
    ...(args.config ? { config: args.config } : {}),
    ...(args.device ? { device: args.device } : {}),
    ...(args.mobile ? { mobile: true } : {}),
    ...(args['idle-timeout'] !== undefined ? { 'idle-timeout': args['idle-timeout'] } : {}),
  };

  const { pid } = await pw.sessionMod.Session.startDaemon(clientInfo, startArgs, 'open');
  const newEntry = await registry.loadEntry(clientInfo, sessionName);
  const newSession = new pw.sessionMod.Session(newEntry);

  return {
    clientInfo,
    registry,
    entry: newEntry,
    session: newSession,
    reused: false,
    pid,
  };
}

/**
 * Idempotently finish a task (closes owned daemons, detaches attached sessions).
 */
async function finishDaemonSession(pw, sessionName, { deleteData = false } = {}) {
  const clientInfo = pw.registryMod.createClientInfo();
  const registry = await pw.registryMod.Registry.load();
  const entry = registry.entry(clientInfo, sessionName);

  if (!entry) {
    return {
      ok: true,
      task: sessionName,
      session: sessionName,
      status: 'not-open',
      deletedData: false,
    };
  }

  const session = new pw.sessionMod.Session(entry);
  const wasAttached = Boolean(entry.config?.attached);
  const { wasOpen } = await session.stop({ closeTabs: false });

  let deletedData = false;
  if (deleteData && !wasAttached) {
    const res = await session.deleteData();
    deletedData = Boolean(res?.existed || res?.deletedUserDataDir);
  }

  return {
    ok: true,
    task: sessionName,
    session: sessionName,
    status: wasOpen ? (wasAttached ? 'detached' : 'closed') : 'not-open',
    attached: wasAttached,
    deletedData,
  };
}

async function handleNodejs(args, pw, workspaceDir, json) {
  if (args.help || args.h) {
    emitOutput(json, { help: NODEJS_HELP }, NODEJS_HELP);
    return;
  }

  if (!pw.registryMod || !pw.sessionMod) {
    emitError(json, 'Playwright CLI daemon modules are unavailable for `nodejs` command.');
    return;
  }

  const allowedFlags = new Set([
    'task', 'session', 'code', 'file', 'filename',
    'browser', 'config', 'device', 'headed', 'idle-timeout', 'mobile', 'persistent', 'profile',
    'finish', 'delete-data', 'json', 'raw',
  ]);
  const unknownFlags = Object.keys(args).filter((k) => k !== '_' && !allowedFlags.has(k));
  if (unknownFlags.length > 0) {
    emitError(json, `Unknown option${unknownFlags.length > 1 ? 's' : ''}: ${unknownFlags.map((f) => `--${f}`).join(', ')}`);
    return;
  }

  let userCode = '';
  const filePath = args.file || args.filename;
  if (typeof filePath === 'string' && filePath.trim() !== '') {
    userCode = fs.readFileSync(filePath, 'utf8');
  } else if (typeof args.code === 'string' && args.code.trim() !== '') {
    userCode = args.code;
  } else if (typeof args._[1] === 'string' && args._[1].trim() !== '') {
    userCode = args._[1];
  } else {
    userCode = await readStdinText();
  }

  if (!userCode || userCode.trim() === '') {
    emitError(json, 'No JavaScript code provided. Pipe code via stdin or pass --code / --file.');
    return;
  }

  process.chdir(workspaceDir);

  const sessionName = pw.registryMod.resolveSessionName(args.session);
  const taskArtifactsDir = ensureTaskArtifactsDir(workspaceDir, sessionName);
  const wrappedSource = buildNodejsWrapper(userCode, { taskArtifactsDir });

  const tmpDir = path.join(workspaceDir, '.playwright-cli', 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const tempCodeFile = path.join(tmpDir, `nodejs-${Date.now()}-${randomBytes(4).toString('hex')}.js`);
  fs.writeFileSync(tempCodeFile, wrappedSource, 'utf8');

  let state;
  try {
    state = await ensureDaemonSession(args, pw, sessionName);
    let runResult;
    let runError = null;
    try {
      runResult = await state.session.run(
        state.clientInfo,
        { _: ['run-code'], filename: tempCodeFile },
        { raw: false, json: true },
      );
    } catch (err) {
      runError = err;
    }

    let finishInfo = null;
    if (args.finish === true) {
      finishInfo = await finishDaemonSession(pw, sessionName, {
        deleteData: args['delete-data'] === true,
      }).catch((err) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    }

    if (runError) {
      emitError(json, runError instanceof Error ? runError.message : String(runError), {
        task: sessionName,
        reused: state.reused,
        ...(finishInfo ? { finished: finishInfo.ok === true, finishStatus: finishInfo.status } : {}),
      });
      return;
    }

    const parsedRaw = parseJsonLoose(runResult.text);
    if (runResult.isError || (parsedRaw && typeof parsedRaw === 'object' && parsedRaw.isError === true)) {
      const errMsg =
        (parsedRaw && typeof parsedRaw === 'object' && typeof parsedRaw.error === 'string' && parsedRaw.error) ||
        (typeof runResult.text === 'string' && runResult.text.trim()) ||
        'Playwright execution failed';
      emitError(json, errMsg, {
        task: sessionName,
        reused: state.reused,
        ...(finishInfo ? { finished: finishInfo.ok === true, finishStatus: finishInfo.status } : {}),
      });
      return;
    }

    const unwrapped = unwrapNodejsOutput(parsedRaw);
    const payload = {
      ok: true,
      task: sessionName,
      session: sessionName,
      reused: state.reused,
      headed: state.entry?.config?.browser ? !state.entry.config.browser.launchOptions?.headless : Boolean(args.headed),
      value: unwrapped.value,
      ...(unwrapped.url !== undefined ? { url: unwrapped.url } : {}),
      ...(unwrapped.tabCount !== undefined ? { tabCount: unwrapped.tabCount } : {}),
      ...(unwrapped.screenshots.length > 0 ? { screenshots: unwrapped.screenshots } : {}),
      ...(finishInfo ? { finished: finishInfo.ok === true, finishStatus: finishInfo.status } : {}),
    };

    if (json) {
      console.log(JSON.stringify(payload, null, 2));
    } else if (args.raw) {
      console.log(typeof unwrapped.value === 'string' ? unwrapped.value : JSON.stringify(unwrapped.value, null, 2));
    } else {
      console.log(JSON.stringify(payload.value, null, 2));
    }
  } finally {
    try {
      fs.unlinkSync(tempCodeFile);
    } catch {
      // Ignore cleanup failure.
    }
  }
}

async function handleEnsure(args, pw, workspaceDir, json) {
  if (args.help || args.h) {
    emitOutput(json, { help: ENSURE_HELP }, ENSURE_HELP);
    return;
  }

  const openFlags = new Set(['browser', 'config', 'device', 'headed', 'idle-timeout', 'mobile', 'persistent', 'profile', 'json', 'raw', 'session', 'task']);
  const unknownFlags = Object.keys(args).filter((key) => key !== '_' && !openFlags.has(key));
  if (unknownFlags.length > 0) {
    emitError(json, `Unknown option${unknownFlags.length > 1 ? 's' : ''}: ${unknownFlags.map((f) => `--${f}`).join(', ')}`);
    return;
  }
  if (args._.length > 2) {
    emitError(json, `error: too many arguments: expected 1, received ${args._.length - 1}`);
    return;
  }

  process.chdir(workspaceDir);

  if (pw.registryMod && pw.sessionMod) {
    const clientInfo = pw.registryMod.createClientInfo();
    const registry = await pw.registryMod.Registry.load();
    const sessionName = pw.registryMod.resolveSessionName(args.session);
    const entry = registry.entry(clientInfo, sessionName);

    if (entry) {
      const existing = new pw.sessionMod.Session(entry);
      if (existing.isCompatible(clientInfo) && await existing.canConnect()) {
        const targetUrl = args._[1];
        const runArgs = targetUrl ? { _: ['goto', targetUrl] } : { _: ['tab-list'] };
        const result = await existing.run(clientInfo, runArgs, { raw: Boolean(args.raw), json });
        if (result.isError) {
          process.exitCode = 1;
        }
        const parsed = json ? parseJsonLoose(result.text) : result.text;
        if (json) {
          console.log(JSON.stringify({
            session: sessionName,
            reused: true,
            navigated: Boolean(targetUrl),
            result: parsed,
            ...(result.isError ? { isError: true } : {}),
          }, null, 2));
        } else {
          console.log(`### Reused browser session \`${sessionName}\`.`);
          if (result.text) console.log(result.text);
        }
        return;
      }
    }
  }

  delete args.task;
  args._[0] = 'open';
  await pw.programMod.program({ args, embedderVersion: version });
}

async function handleFinish(args, pw, workspaceDir, json) {
  if (args.help || args.h) {
    emitOutput(json, { help: FINISH_HELP }, FINISH_HELP);
    return;
  }
  if (!pw.registryMod || !pw.sessionMod) {
    emitError(json, 'Playwright CLI daemon modules are unavailable for `finish` command.');
    return;
  }
  const allowedFlags = new Set(['task', 'session', 'delete-data', 'json', 'raw']);
  const unknownFlags = Object.keys(args).filter((k) => k !== '_' && !allowedFlags.has(k));
  if (unknownFlags.length > 0) {
    emitError(json, `Unknown option${unknownFlags.length > 1 ? 's' : ''}: ${unknownFlags.map((f) => `--${f}`).join(', ')}`);
    return;
  }
  if (args._.length > 1) {
    emitError(json, `error: too many arguments: expected 0, received ${args._.length - 1}`);
    return;
  }
  process.chdir(workspaceDir);
  const sessionName = pw.registryMod.resolveSessionName(args.session);
  const res = await finishDaemonSession(pw, sessionName, {
    deleteData: args['delete-data'] === true,
  });
  emitOutput(
    json,
    res,
    `Task '${res.task}': ${res.status}${res.deletedData ? ' (profile data deleted)' : ''}.`,
  );
}

async function main() {
  const argv = process.argv.slice(2);
  const callerCwd = process.cwd();
  let json = inferJsonFlag(argv);

  try {
    const rawCommand = findCommandToken(argv);
    if (rawCommand === 'doctor' || rawCommand === 'diagnose') {
      if (argv.includes('--help') || argv.includes('-h')) {
        emitOutput(json, { help: DIAGNOSE_HELP }, DIAGNOSE_HELP);
        return;
      }
      const task = extractFlagValue(argv, ['--task', '--session', '-s']);
      const report = await runDoctor({
        packageRoot: __dirname,
        packageVersion: version,
        ...(task ? { task } : {}),
      });
      emitOutput(json, report, formatDoctorText(report));
      if (!report.ok) {
        process.exitCode = 1;
      }
      return;
    }

    const pw = loadPlaywrightCli(__dirname);
    if (!pw.ok) {
      emitError(json, pw.error);
      return;
    }

    const { parseArgs, program } = pw.programMod;
    const extracted = extractEdgeBooleanFlags(argv);
    const args = parseArgs(extracted.argv);
    Object.assign(args, extracted.flags);
    applyEdgeDefaults(args, process.env);
    json = Boolean(args.json);

    const command = args._[0];

    if ((!command && !args.version && !args.v) || ((args.help || args.h) && !command)) {
      const helpText = buildEdgeHelpText(pw.helpData?.global || '');
      emitOutput(json, { help: helpText }, helpText);
      return;
    }

    resolveArgsFilePaths(args, callerCwd);

    const workspaceDir = ensureWorkspaceDir(resolveWorkspaceDir(process.env), __dirname);

    if (command === 'nodejs') {
      await handleNodejs(args, pw, workspaceDir, json);
      return;
    }

    if (command === 'ensure') {
      await handleEnsure(args, pw, workspaceDir, json);
      return;
    }

    if (command === 'finish') {
      await handleFinish(args, pw, workspaceDir, json);
      return;
    }

    // Remove Edge-specific alias `--task` before passing through to Playwright's strict flag validator.
    delete args.task;

    if (!shouldPreserveCwd(command)) {
      process.chdir(workspaceDir);
    }

    await program({ args, embedderVersion: version });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    emitError(json, message);
  }
}

main();
