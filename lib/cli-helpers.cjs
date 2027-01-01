'use strict';

const path = require('node:path');

const PATH_FLAGS = new Set(['filename', 'file', 'config', 'profile', 'path']);

const POSITIONAL_PATH_MODES = {
  upload: 'all',
  'state-load': 'first',
  'state-save': 'first',
  'video-start': 'first',
};

const ATTACH_DEFAULT_SESSION = 'edge-existing';
const DEFAULT_SESSION = 'edge';

const VALUE_TAKING_FLAGS = new Set([
  '-s', '--session', '--task',
  '--browser', '--config', '--device', '--idle-timeout', '--profile',
  '--code', '--file', '--filename',
  '--cdp', '--endpoint', '--extension',
  '--name', '--value', '--domain', '--path', '--expires', '--sameSite',
  '--header', '--type', '--depth', '--max-results', '--format', '--output',
]);

const EDGE_BOOLEAN_FLAGS = new Set(['finish', 'delete-data']);

/**
 * Find the subcommand token in raw argv, skipping known value-taking flags
 * so options like `--profile X doctor` or `--config doctor open` route accurately.
 * @param {string[]} argv
 */
function findCommandToken(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') return argv[i + 1];
    if (VALUE_TAKING_FLAGS.has(token)) {
      if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('-')) {
        i += 1;
      }
      continue;
    }
    if (token.startsWith('-')) continue;
    return token;
  }
  return undefined;
}

/**
 * Extract Edge-specific boolean flags (`--finish`, `--delete-data` and their
 * `--no-*` / `=true|false` forms) before Playwright's `parseArgs` runs so
 * `minimist` does not swallow a following positional token as their value and
 * `=false` is never coerced to `true`.
 *
 * @param {string[]} argv
 * @param {Iterable<string>} [flagNames]
 */
function extractEdgeBooleanFlags(argv, flagNames = EDGE_BOOLEAN_FLAGS) {
  const names = flagNames instanceof Set ? flagNames : new Set(flagNames);
  const rest = [];
  const flags = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') {
      rest.push(...argv.slice(i));
      break;
    }
    if (VALUE_TAKING_FLAGS.has(token)) {
      rest.push(token);
      if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('-')) {
        rest.push(argv[++i]);
      }
      continue;
    }
    if (token.startsWith('--no-')) {
      const name = token.slice(5);
      if (names.has(name)) {
        flags[name] = false;
        continue;
      }
    } else if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx === -1) {
        const name = token.slice(2);
        if (names.has(name)) {
          flags[name] = true;
          continue;
        }
      } else {
        const name = token.slice(2, eqIdx);
        if (names.has(name)) {
          const rawVal = token.slice(eqIdx + 1).toLowerCase();
          if (rawVal === 'true' || rawVal === '1') {
            flags[name] = true;
          } else if (rawVal === 'false' || rawVal === '0') {
            flags[name] = false;
          } else {
            throw new Error(`Invalid boolean value for --${name}: "${token.slice(eqIdx + 1)}" (expected true or false)`);
          }
          continue;
        }
      }
    }
    rest.push(token);
  }

  return { argv: rest, flags };
}

/**
 * Resolve a caller-provided path against `callerCwd` before `process.chdir`.
 * Leaves empty values and Playwright's `<auto>` sentinel untouched.
 *
 * @param {unknown} value
 * @param {string} callerCwd
 */
function resolveCallerPath(value, callerCwd) {
  if (typeof value !== 'string' || value.trim() === '' || value === '<auto>') {
    return value;
  }
  return path.resolve(callerCwd, value);
}

/**
 * Resolve all caller-supplied file path flags and positional file arguments
 * relative to `callerCwd` so changing directory into the workspace never breaks
 * relative paths like `--filename=shot.png` or `upload ./report.pdf`.
 *
 * @param {Record<string, any>} args
 * @param {string} callerCwd
 */
function resolveArgsFilePaths(args, callerCwd) {
  const command = args._?.[0];

  for (const flag of PATH_FLAGS) {
    const value = args[flag];
    if (typeof value === 'string') {
      args[flag] = resolveCallerPath(value, callerCwd);
    } else if (Array.isArray(value)) {
      args[flag] = value.map((item) => resolveCallerPath(item, callerCwd));
    }
  }

  const positionalMode = POSITIONAL_PATH_MODES[command];
  if (positionalMode && Array.isArray(args._) && args._.length > 1) {
    if (positionalMode === 'first') {
      args._[1] = resolveCallerPath(args._[1], callerCwd);
    } else if (positionalMode === 'all') {
      for (let i = 1; i < args._.length; i += 1) {
        args._[i] = resolveCallerPath(args._[i], callerCwd);
      }
    }
  }

  return args;
}

/**
 * Apply Edge Agent CLI defaults on top of parsed Playwright CLI arguments.
 *
 * Key guarantees:
 * - JSON output is enabled by default unless `--no-json` was passed.
 * - Background-first (headless) by default (`headed: false`), matching Tabbit-style
 *   unobtrusive background automation; pass `--headed` when visual interaction is needed.
 * - `--task <name>` is accepted as an alias for `-s` / `--session`.
 * - `attach` / `detach` default to session `edge-existing` when no explicit
 *   `-s` / `--session` / `--task` or `PLAYWRIGHT_CLI_SESSION` was passed, preventing
 *   `attach` from accidentally killing/overwriting the standalone `edge` session.
 * - `attach` without target/cdp/endpoint defaults to `--extension=msedge`.
 *
 * @param {Record<string, any>} args
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ defaultSession?: string, headed?: boolean, persistent?: boolean }} [options]
 */
function applyEdgeDefaults(args, env = process.env, options = {}) {
  const command = args._?.[0];
  args.json ??= true;

  // Normalize repeated `-s` / `--session` flags (minimist returns an array) to the last value.
  if (Array.isArray(args.session)) {
    const last = [...args.session].reverse().find((v) => typeof v === 'string' && v.trim() !== '');
    args.session = last ? last.trim() : undefined;
  }

  // Support Tabbit-style `--task <name>` as an alias for `--session`.
  if (!args.session && typeof args.task === 'string' && args.task.trim() !== '') {
    args.session = args.task.trim();
  }

  const explicitSession = Boolean(
    (typeof args.session === 'string' && args.session.trim() !== '') ||
    (typeof env.PLAYWRIGHT_CLI_SESSION === 'string' && env.PLAYWRIGHT_CLI_SESSION.trim() !== ''),
  );

  if (!explicitSession) {
    if (command === 'attach' || command === 'detach') {
      args.session = ATTACH_DEFAULT_SESSION;
    } else {
      args.session = options.defaultSession || DEFAULT_SESSION;
    }
  } else if (!args.session) {
    args.session = env.PLAYWRIGHT_CLI_SESSION.trim();
  }

  if (command === 'open' || command === 'ensure' || command === 'nodejs') {
    args.browser ??= 'msedge';
    // Background headless by default (no browser UI popup); pass --headed to show window.
    args.headed ??= options.headed ?? false;
    args.persistent ??= options.persistent ?? true;
  }

  if (command === 'attach' && !args._[1] && !args.cdp && !args.endpoint) {
    if (args.extension === undefined || args.extension === true) {
      args.extension = 'msedge';
    }
  }

  return {
    args,
    command,
    explicitSession,
    session: args.session,
  };
}

/**
 * Determine whether a command should execute in the caller's original cwd
 * rather than the shared Edge Agent workspace directory.
 *
 * @param {string | undefined} command
 */
function shouldPreserveCwd(command) {
  return command === 'install';
}

/**
 * Infer whether JSON error reporting should be active before `parseArgs` runs.
 * @param {string[]} argv
 */
function inferJsonFlag(argv) {
  let json = true;
  for (const token of argv) {
    if (token === '--') break;
    if (token === '--no-json') json = false;
    else if (token === '--json') json = true;
  }
  return json;
}

/**
 * Append Edge Agent specific help text onto Playwright CLI help output.
 * @param {string} baseHelp
 */
function buildEdgeHelpText(baseHelp) {
  return [
    'edge-agent - headless-first Microsoft Edge control for agents (Tabbit-style code-first + Playwright CLI)',
    '',
    'Tabbit-style task commands (headless background Edge by default):',
    '  nodejs [--task <name>]      run an async Playwright JS body (from stdin, --code, or --file) in background Edge; auto-starts & reuses task',
    '  diagnose [--task <name>]    inspect Edge, Playwright CLI, workspace, active tasks/tabs, and attachable channels (alias: doctor)',
    '  finish [--task <name>]      cleanly close a background task (or detach an attached session); pass --delete-data to also wipe profile',
    '  ensure [url]                reuse an already-open session (navigating if url is given), or start background Edge if not running',
    '',
    'Edge Agent defaults:',
    '  - Background headless mode by default (no browser window pops up; pass --headed when manual login/UI is needed)',
    '  - JSON output enabled by default (pass --no-json for plain text)',
    `  - Default session/task: "${DEFAULT_SESSION}" (or "${ATTACH_DEFAULT_SESSION}" for attach/detach when -s/--task is omitted)`,
    '  - Persistent profile by default (--no-persistent for ephemeral in-memory context)',
    '  - Workspace/artifacts dir: EDGE_AGENT_HOME -> <DSH_HOME>/edge-agent -> ~/.edge-agent',
    '',
    baseHelp,
  ].join('\n');
}

module.exports = {
  ATTACH_DEFAULT_SESSION,
  DEFAULT_SESSION,
  PATH_FLAGS,
  POSITIONAL_PATH_MODES,
  VALUE_TAKING_FLAGS,
  findCommandToken,
  extractEdgeBooleanFlags,
  resolveCallerPath,
  resolveArgsFilePaths,
  applyEdgeDefaults,
  shouldPreserveCwd,
  inferJsonFlag,
  buildEdgeHelpText,
};
