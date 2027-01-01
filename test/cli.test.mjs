import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(ROOT, 'edge-agent.cjs');
const pkg = require('../package.json');
const {
  applyEdgeDefaults,
  resolveArgsFilePaths,
  inferJsonFlag,
  shouldPreserveCwd,
  findCommandToken,
  extractEdgeBooleanFlags,
  ATTACH_DEFAULT_SESSION,
  DEFAULT_SESSION,
} = require('../lib/cli-helpers.cjs');
const {
  sanitizeTaskDirName,
  isStandaloneFunctionExpression,
  buildNodejsWrapper,
  unwrapNodejsOutput,
} = require('../lib/nodejs-harness.cjs');
const { ipIsPrivate, hostnameLooksLocal, privateTargetReason } = require('../lib/net.cjs');
const { resolveWorkspaceDir, ensureWorkspaceDir } = require('../lib/workspace.cjs');
const { resolveNodeExecutable, buildNodeSpawnEnv } = require('../lib/node-exe.cjs');
const { installSkill } = require('../lib/install-skill.cjs');

test('edge-agent.cjs uses LF shebang so POSIX/WSL execution works', () => {
  const raw = fs.readFileSync(CLI_PATH, 'utf8');
  assert.ok(raw.startsWith('#!/usr/bin/env node\n'), 'Expected LF shebang without CR');
  assert.equal(raw.includes('\r\n'), false, 'Expected LF-only line endings');
});

test('applyEdgeDefaults defaults to headless background Edge and supports --task alias', () => {
  const openArgs = { _: ['open', 'https://example.com'] };
  const openRes = applyEdgeDefaults(openArgs, {});
  assert.equal(openRes.session, DEFAULT_SESSION);
  assert.equal(openArgs.json, true);
  assert.equal(openArgs.browser, 'msedge');
  assert.equal(openArgs.headed, false, 'Expected headless background mode by default');
  assert.equal(openArgs.persistent, true);

  // Explicit --headed must override headless default.
  const headedArgs = { _: ['nodejs'], task: 'login-flow', headed: true };
  const headedRes = applyEdgeDefaults(headedArgs, {});
  assert.equal(headedRes.session, 'login-flow');
  assert.equal(headedArgs.headed, true);
  assert.equal(headedArgs.persistent, true);

  // Explicit --no-persistent must be respected.
  const ephemeralArgs = { _: ['ensure'], persistent: false };
  applyEdgeDefaults(ephemeralArgs, {});
  assert.equal(ephemeralArgs.headed, false);
  assert.equal(ephemeralArgs.persistent, false);

  // Attach without -s/--task defaults to edge-existing so background `edge` is never killed.
  const attachArgs = { _: ['attach'] };
  const attachRes = applyEdgeDefaults(attachArgs, {});
  assert.equal(attachRes.session, ATTACH_DEFAULT_SESSION);
  assert.equal(attachArgs.extension, 'msedge');

  // Attach with --cdp must not inject --extension.
  const cdpArgs = { _: ['attach'], cdp: 'msedge' };
  applyEdgeDefaults(cdpArgs, {});
  assert.equal(cdpArgs.session, ATTACH_DEFAULT_SESSION);
  assert.equal(cdpArgs.extension, undefined);

  // Detach without -s mirrors attach default.
  const detachArgs = { _: ['detach'] };
  applyEdgeDefaults(detachArgs, {});
  assert.equal(detachArgs.session, ATTACH_DEFAULT_SESSION);

  // Explicit session env var takes priority everywhere.
  const envArgs = { _: ['attach'] };
  applyEdgeDefaults(envArgs, { PLAYWRIGHT_CLI_SESSION: 'custom-env' });
  assert.equal(envArgs.session, 'custom-env');
});

test('nodejs harness detects async bodies vs standalone functions and unwraps output', () => {
  assert.equal(isStandaloneFunctionExpression('await page.goto("https://example.com"); return 1;'), false);
  assert.equal(isStandaloneFunctionExpression('function helper() { return 1; }\nreturn helper();'), false);
  assert.equal(isStandaloneFunctionExpression('async (page) => await page.title()'), true);
  assert.equal(isStandaloneFunctionExpression('async function(page) { return page.url(); }'), true);

  assert.equal(sanitizeTaskDirName('Research / Tab #1'), 'Research-Tab-1');

  const wrappedBody = buildNodejsWrapper('return await page.title();', { taskArtifactsDir: '/tmp/art' });
  assert.match(wrappedBody, /const state = \(context\.__edgeAgentState/);
  assert.match(wrappedBody, /const observe = async/);
  assert.match(wrappedBody, /const __run = async \(\) =>/);

  const wrappedFn = buildNodejsWrapper('async (page) => await page.title()', { taskArtifactsDir: '/tmp/art' });
  assert.match(wrappedFn, /const __userFn =/);

  const unwrapped = unwrapNodejsOutput({
    result: JSON.stringify({
      __edgeNodejsResult: true,
      value: { title: 'Hi', screenshots: ['/tmp/art/a.png'] },
      url: 'https://example.com/',
      tabCount: 2,
    }),
  });
  assert.deepEqual(unwrapped, {
    value: { title: 'Hi', screenshots: ['/tmp/art/a.png'] },
    screenshots: ['/tmp/art/a.png'],
    url: 'https://example.com/',
    tabCount: 2,
  });
});

test('net helper identifies private IPs and local hostnames for SSRF containment', () => {
  assert.equal(ipIsPrivate('127.0.0.1'), true);
  assert.equal(ipIsPrivate('10.0.0.5'), true);
  assert.equal(ipIsPrivate('192.168.1.10'), true);
  assert.equal(ipIsPrivate('172.16.5.1'), true);
  assert.equal(ipIsPrivate('::1'), true);
  assert.equal(ipIsPrivate('::ffff:127.0.0.1'), true);
  assert.equal(ipIsPrivate('8.8.8.8'), false);

  assert.equal(hostnameLooksLocal('localhost'), true);
  assert.equal(hostnameLooksLocal('intranet.local'), true);
  assert.equal(hostnameLooksLocal('redis'), true);
  assert.equal(hostnameLooksLocal('example.com'), false);

  assert.ok(privateTargetReason('http://127.0.0.1:8080/admin'));
  assert.ok(privateTargetReason('http://localhost:3000'));
  assert.equal(privateTargetReason('https://example.com/page'), undefined);
});

test('resolveArgsFilePaths resolves relative flags and positional paths against callerCwd', () => {
  const callerCwd = path.resolve(os.tmpdir(), 'edge-caller-test');

  const shotArgs = { _: ['screenshot'], filename: 'out/page.png' };
  resolveArgsFilePaths(shotArgs, callerCwd);
  assert.equal(shotArgs.filename, path.join(callerCwd, 'out', 'page.png'));

  const fileArgs = { _: ['nodejs'], file: 'scripts/scrape.js' };
  resolveArgsFilePaths(fileArgs, callerCwd);
  assert.equal(fileArgs.file, path.join(callerCwd, 'scripts', 'scrape.js'));

  const autoArgs = { _: ['snapshot'], filename: '<auto>' };
  resolveArgsFilePaths(autoArgs, callerCwd);
  assert.equal(autoArgs.filename, '<auto>');

  const uploadArgs = { _: ['upload', './a.txt', 'nested/b.pdf'] };
  resolveArgsFilePaths(uploadArgs, callerCwd);
  assert.deepEqual(uploadArgs._, [
    'upload',
    path.join(callerCwd, 'a.txt'),
    path.join(callerCwd, 'nested', 'b.pdf'),
  ]);

  assert.equal(shouldPreserveCwd('install'), true);
  assert.equal(shouldPreserveCwd('nodejs'), false);
});

test('inferJsonFlag handles --no-json, --json, and -- terminator', () => {
  assert.equal(inferJsonFlag(['open']), true);
  assert.equal(inferJsonFlag(['--no-json', 'open']), false);
  assert.equal(inferJsonFlag(['--no-json', '--json', 'open']), true);
  assert.equal(inferJsonFlag(['eval', '--', '--no-json']), true);
});

test('workspace resolution respects EDGE_AGENT_HOME and seeds cli.config.json once', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-ws-test-'));
  try {
    const ws = resolveWorkspaceDir({ EDGE_AGENT_HOME: path.join(tmp, 'home') });
    ensureWorkspaceDir(ws, ROOT);
    const cfgFile = path.join(ws, '.playwright', 'cli.config.json');
    assert.equal(fs.existsSync(cfgFile), true);

    fs.writeFileSync(cfgFile, '{"custom":true}\n', 'utf8');
    ensureWorkspaceDir(ws, ROOT);
    assert.equal(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).custom, true);

    const dshWs = resolveWorkspaceDir({ DSH_HOME: path.join(tmp, 'dsh-root') });
    assert.equal(dshWs, path.join(tmp, 'dsh-root', 'edge-agent'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('node executable helper handles Electron fallback env cleanly', () => {
  const resolved = resolveNodeExecutable(process.env);
  assert.equal(resolved.useElectronAsNode, false);
  assert.ok(fs.existsSync(resolved.command));

  const electronEnv = buildNodeSpawnEnv({ PATH: 'x' }, { useElectronAsNode: true });
  assert.equal(electronEnv.ELECTRON_RUN_AS_NODE, '1');

  const normalEnv = buildNodeSpawnEnv({ ELECTRON_RUN_AS_NODE: '1', PATH: 'x' }, { useElectronAsNode: false });
  assert.equal(normalEnv.ELECTRON_RUN_AS_NODE, undefined);
});

test('cross-platform skill installer copies SKILL.md and writes cli-path.txt', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-skill-install-'));
  try {
    const res = installSkill({ packageRoot: ROOT, target: 'dsh', dshHome: tmp });
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(res.skillFile), true);
    assert.equal(fs.readFileSync(res.cliPathFile, 'utf8').trim(), CLI_PATH);
    assert.equal(res.depsInstalled, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI smoke: --version, --help, diagnose, idempotent finish, and -s doctor flag parsing', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-cli-smoke-'));
  const env = { ...process.env, EDGE_AGENT_HOME: tmp };
  try {
    const ver = await execFileAsync(process.execPath, [CLI_PATH, '--version'], { env, encoding: 'utf8' });
    assert.equal(JSON.parse(ver.stdout).version, pkg.version);

    const help = await execFileAsync(process.execPath, [CLI_PATH, '--help'], { env, encoding: 'utf8' });
    const helpJson = JSON.parse(help.stdout);
    assert.match(helpJson.help, /nodejs \[--task <name>\]/);
    assert.match(helpJson.help, /diagnose \[--task <name>\]/);
    assert.match(helpJson.help, /finish \[--task <name>\]/);

    const textHelp = await execFileAsync(process.execPath, [CLI_PATH, '--no-json', '--help'], { env, encoding: 'utf8' });
    assert.match(textHelp.stdout, /headless-first Microsoft Edge control/);

    const sessionNamedDoctor = await execFileAsync(process.execPath, [CLI_PATH, '-s', 'doctor', '--version'], {
      env,
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(sessionNamedDoctor.stdout).version, pkg.version);

    const diag = await execFileAsync(process.execPath, [CLI_PATH, 'diagnose'], { env, encoding: 'utf8' });
    const report = JSON.parse(diag.stdout);
    assert.equal(report.version, pkg.version);
    assert.equal(report.playwright.ok, true);
    assert.equal(report.workspace.dir, tmp);

    // Idempotent finish on non-existent task succeeds cleanly.
    const fin = await execFileAsync(process.execPath, [CLI_PATH, 'finish', '--task', 'nonexistent-task'], {
      env,
      encoding: 'utf8',
    });
    const finJson = JSON.parse(fin.stdout);
    assert.equal(finJson.ok, true);
    assert.equal(finJson.status, 'not-open');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test('net helper blocks URL-normalized IPv6 forms of private IPv4 (mapped, compatible, NAT64, 6to4)', () => {
  for (const url of [
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:10.0.0.1]/',
    'http://[::ffff:0:127.0.0.1]/',
    'http://[::127.0.0.1]/',
    'http://[64:ff9b::7f00:1]/',
    'http://[64:ff9b:1::1]/',
    'http://[2002:7f00:1::]/',
  ]) {
    assert.ok(privateTargetReason(url), `${url} should be treated as private`);
  }
  assert.equal(ipIsPrivate('0:0:0:0:0:0:0:1'), true);
  assert.equal(ipIsPrivate('0:0:0:0:0:0:0:0'), true);
  assert.equal(privateTargetReason('http://[::ffff:8.8.8.8]/'), undefined);
  assert.equal(privateTargetReason('http://[2606:4700::1111]/'), undefined);
});

test('findCommandToken and extractEdgeBooleanFlags handle flag ordering, =false, and -- terminator', async () => {
  assert.equal(findCommandToken(['--profile', 'mydir', 'doctor']), 'doctor');
  assert.equal(findCommandToken(['--config', 'doctor', 'open']), 'open');
  assert.equal(findCommandToken(['-s', 'doctor', '--version']), undefined);

  assert.deepEqual(extractEdgeBooleanFlags(['--finish', 'nodejs', 'return 1']), {
    argv: ['nodejs', 'return 1'],
    flags: { finish: true },
  });
  assert.deepEqual(extractEdgeBooleanFlags(['finish', '--delete-data=false']), {
    argv: ['finish'],
    flags: { 'delete-data': false },
  });
  assert.deepEqual(extractEdgeBooleanFlags(['nodejs', '--finish=true', '--no-delete-data']), {
    argv: ['nodejs'],
    flags: { finish: true, 'delete-data': false },
  });
  assert.deepEqual(extractEdgeBooleanFlags(['eval', '--', '--finish', '--delete-data']), {
    argv: ['eval', '--', '--finish', '--delete-data'],
    flags: {},
  });
  assert.throws(() => extractEdgeBooleanFlags(['finish', '--delete-data=maybe']), /Invalid boolean value/);

  // Repeated -s flags normalize to the last value instead of falling back to default.
  const multiSession = { _: ['open'], session: ['first', 'second'] };
  applyEdgeDefaults(multiSession, {});
  assert.equal(multiSession.session, 'second');

  // CLI smoke: --profile X diagnose routes to diagnose, and finish rejects unknown flags.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-cli-flags-'));
  const env = { ...process.env, EDGE_AGENT_HOME: tmp };
  try {
    const diag = await execFileAsync(process.execPath, [CLI_PATH, '--profile', 'p1', 'diagnose'], {
      env,
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(diag.stdout).workspace.dir, tmp);

    await assert.rejects(
      execFileAsync(process.execPath, [CLI_PATH, 'finish', '--delete_data'], { env, encoding: 'utf8' }),
      (err) => {
        assert.equal(err.code, 1);
        assert.match(JSON.parse(err.stdout).error, /Unknown option.*--delete_data/);
        return true;
      },
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runDoctor does not hold mutated process.cwd across async inspection calls', async () => {
  const { runDoctor } = require('../lib/doctor.cjs');
  const tmp1 = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-doc-cwd-1-'));
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-doc-cwd-2-'));
  const originalCwd = process.cwd();
  try {
    const [r1, r2] = await Promise.all([
      runDoctor({ packageRoot: ROOT, workspaceDir: tmp1 }),
      runDoctor({ packageRoot: ROOT, workspaceDir: tmp2 }),
    ]);
    assert.equal(r1.workspace.dir, tmp1);
    assert.equal(r2.workspace.dir, tmp2);
    assert.equal(process.cwd(), originalCwd, 'Host process.cwd() must remain intact after concurrent runDoctor calls');
  } finally {
    process.chdir(originalCwd);
    fs.rmSync(tmp1, { recursive: true, force: true });
    fs.rmSync(tmp2, { recursive: true, force: true });
  }
});
