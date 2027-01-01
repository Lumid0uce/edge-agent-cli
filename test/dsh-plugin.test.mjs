import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import * as plugin from '../dsh/index.mjs';
import { DEFAULT_CONFIG, normalizeConfig } from '../dsh/config.mjs';
import { EdgeAgentService, buildCliArgv } from '../dsh/service.mjs';
import { parseSkillDocument, skillProvider } from '../dsh/skill-provider.mjs';
import { pruneUndefined, registerTools, renderBrowserResult } from '../dsh/tools.mjs';
import { registerPermissionGates } from '../dsh/permissions.mjs';
import { EdgeFetchProvider } from '../dsh/web-fetch.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = require('../package.json');

test('DSH bundle manifest, exports, cordis.patch.yml, and icon are valid', () => {
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml');
  assert.equal(pkg.main, './dsh/index.mjs');
  assert.equal(pkg.exports?.['.'], './dsh/index.mjs');
  assert.equal(pkg.exports?.['./icon'], './icon.svg');

  const patchText = fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8');
  assert.match(patchText, /id:\s*edge-agent/);
  assert.match(patchText, /name:\s*edge-agent-cli/);

  const iconText = fs.readFileSync(path.join(ROOT, 'icon.svg'), 'utf8');
  assert.match(iconText, /<svg\b/);
});

test('DSH config defaults to headless background execution and unwraps Volatile fields', () => {
  assert.equal(DEFAULT_CONFIG.headed, false);
  assert.equal(DEFAULT_CONFIG.cleanupOnSessionEnd, true);

  const volatile = (val) => ({ get: () => val });
  const cfg = normalizeConfig({
    defaultSession: volatile('work'),
    headed: volatile(true),
    pageAccess: volatile('ask'),
    attachExistingAccess: volatile('invalid-value'),
    intranetFetch: volatile('never'),
    commandTimeoutMs: volatile(999_999),
    maxOutputChars: volatile(100),
  });
  assert.equal(cfg.defaultSession, 'work');
  assert.equal(cfg.headed, true);
  assert.equal(cfg.pageAccess, 'ask');
  assert.equal(cfg.attachExistingAccess, 'ask');
  assert.equal(cfg.intranetFetch, 'never');
  assert.equal(cfg.commandTimeoutMs, 300_000);
  assert.equal(cfg.maxOutputChars, 4_000);
});

test('bundled skill provider parses SKILL.md frontmatter cleanly (LF and CRLF)', async () => {
  const crlf = parseSkillDocument('---\r\nname: demo\r\ndescription: "hello"\r\n---\r\n# Body\r\n');
  assert.equal(crlf.fields.name, 'demo');
  assert.equal(crlf.fields.description, 'hello');
  assert.equal(crlf.body, '# Body\r\n');

  const candidates = await skillProvider.list();
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].name, 'edge-agent');
  assert.equal(candidates[0].rank, 600);
  assert.equal(candidates[0].source, 'bundled');
  assert.ok(candidates[0].description.length > 20);

  const loaded = await skillProvider.get({ name: 'edge-agent' });
  assert.ok(loaded?.content.includes('edge_browser'));
  assert.ok(loaded?.content.includes('artifactPath'));
  assert.equal(await skillProvider.get({ name: 'other-skill' }), undefined);
});

test('buildCliArgv maps camelCase options to Playwright flags while preserving special names', () => {
  const argv = buildCliArgv({
    action: 'cookie-set',
    session: 'work',
    args: ['sid', '123'],
    options: {
      httpOnly: true,
      sameSite: 'Lax',
      fullPage: false,
      maxResults: 5,
      header: ['A: 1', 'B: 2'],
    },
  });
  assert.deepEqual(argv, [
    '-s=work',
    '--json',
    'cookie-set',
    'sid',
    '123',
    '--httpOnly',
    '--sameSite=Lax',
    '--no-full-page',
    '--max-results=5',
    '--header=A: 1',
    '--header=B: 2',
  ]);
});

test('pruneUndefined and renderBrowserResult enforce lossless JSON, bounded text, and image blocks', () => {
  const cleaned = pruneUndefined({ a: 1, b: undefined, c: Number.NaN, d: -0, list: [1, undefined, 'x'] });
  assert.deepEqual(cleaned, { a: 1, c: null, d: null, list: [1, null, 'x'] });

  const huge = renderBrowserResult({ status: 'succeeded', value: 'x'.repeat(5000) }, 200);
  assert.equal(huge.length, 1);
  assert.match(huge[0].text, /output truncated at 200 chars/);

  const withImg = renderBrowserResult({
    status: 'succeeded',
    screenshotRecords: [{ path: '/tmp/a.png', attached: true, attachment: { id: 'img-1' } }],
  }, 1000);
  assert.equal(withImg.length, 2);
  assert.deepEqual(withImg[1], { type: 'image', attachment: { id: 'img-1' } });
});

function createMockCordisHost(options = {}) {
  const registeredTools = new Map();
  const events = new Map();
  const promptSections = [];
  const skillProviders = [];
  const fetchProviders = [];
  const provided = new Map();
  const effectCleanups = [];
  const savedImages = [];

  const services = {
    tools: {
      register(tool) {
        registeredTools.set(tool.name, tool);
        return () => registeredTools.delete(tool.name);
      },
    },
    skills: {
      registerProvider(factory) {
        const provider = factory();
        skillProviders.push(provider);
        return () => {
          const idx = skillProviders.indexOf(provider);
          if (idx >= 0) skillProviders.splice(idx, 1);
        };
      },
    },
    systemPrompt: {
      section(sec) {
        promptSections.push(sec);
        return () => {
          const idx = promptSections.indexOf(sec);
          if (idx >= 0) promptSections.splice(idx, 1);
        };
      },
    },
    web: {
      registerFetchProvider(provider) {
        fetchProviders.push(provider);
        return () => {
          const idx = fetchProviders.indexOf(provider);
          if (idx >= 0) fetchProviders.splice(idx, 1);
        };
      },
    },
    attachments: options.attachments ?? {
      imageLimits: { maxImageBytes: 2_000_000, maxMessageImageBytes: 4_000_000 },
      async saveImage(img) {
        savedImages.push(img);
        return { id: `att-${savedImages.length}`, mediaType: img.mediaType };
      },
    },
    approval: options.approval,
    permissionPresets: options.permissionPresets,
  };

  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: services.tools,
    get(key) {
      return services[key];
    },
    provide(key, val) {
      provided.set(key, val);
    },
    inject(deps, cb) {
      const subset = {};
      for (const dep of deps) {
        if (services[dep] === undefined) return;
        subset[dep] = services[dep];
      }
      cb(subset);
    },
    on(eventName, handler) {
      let list = events.get(eventName);
      if (!list) {
        list = [];
        events.set(eventName, list);
      }
      list.push(handler);
      return () => {
        const idx = list.indexOf(handler);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') effectCleanups.push(cleanup);
    },
  };

  async function runPreExecute(exec) {
    const handlers = events.get('tools/pre-execute') || [];
    let index = 0;
    const next = async () => {
      const handler = handlers[index++];
      if (!handler) return { kind: 'allow' };
      return handler(exec, next);
    };
    return next();
  }

  function emit(eventName, ...args) {
    for (const handler of events.get(eventName) || []) {
      handler(...args);
    }
  }

  return {
    ctx,
    registeredTools,
    promptSections,
    skillProviders,
    fetchProviders,
    provided,
    effectCleanups,
    savedImages,
    runPreExecute,
    emit,
  };
}

test('DSH plugin apply() registers tools, skill provider, web_fetch provider, system prompt, and tears down cleanly', () => {
  const host = createMockCordisHost({ approval: {} });
  plugin.apply(host.ctx, {});

  assert.equal(host.registeredTools.has('edge_browser'), true);
  assert.equal(host.registeredTools.has('edge_doctor'), true);
  assert.equal(host.skillProviders.length, 1);
  assert.equal(host.promptSections.length, 1);
  assert.equal(host.fetchProviders.length, 1);
  assert.equal(host.fetchProviders[0].id, 'edge-browser');
  assert.equal(host.provided.has('edgeAgent'), true);

  for (const cleanup of host.effectCleanups) cleanup();
  assert.equal(host.registeredTools.size, 0);
  assert.equal(host.skillProviders.length, 0);
  assert.equal(host.promptSections.length, 0);
  assert.equal(host.fetchProviders.length, 0);
});

test('permission gates guard attachExistingAccess and pageAccess with session grant memory', async () => {
  let settings = normalizeConfig({ pageAccess: 'always', attachExistingAccess: 'ask' });
  const host = createMockCordisHost({ approval: {} });
  const service = new EdgeAgentService(() => settings, host.ctx.logger);
  registerPermissionGates(host.ctx, service);

  const agent = { id: 'session-1', session: 's1' };

  const codeDecision = await host.runPreExecute({
    name: 'edge_browser',
    callId: 'c1',
    agent,
    arguments: { code: 'return await page.title();' },
  });
  assert.equal(codeDecision.kind, 'allow');

  const attachAsk = await host.runPreExecute({
    name: 'edge_browser',
    callId: 'c2',
    agent,
    arguments: { action: 'attach', options: { extension: 'msedge' } },
  });
  assert.equal(attachAsk.kind, 'ask');

  host.emit('tools/result', { name: 'edge_browser', callId: 'c2', agent }, { isError: false, value: { status: 'failed' } });
  const attachRetry = await host.runPreExecute({
    name: 'edge_browser',
    callId: 'c3',
    agent,
    arguments: { action: 'attach', options: { extension: 'msedge' } },
  });
  assert.equal(attachRetry.kind, 'ask');

  host.emit('tools/result', { name: 'edge_browser', callId: 'c3', agent }, { isError: false, value: { status: 'succeeded' } });
  const attachSecond = await host.runPreExecute({
    name: 'edge_browser',
    callId: 'c4',
    agent,
    arguments: { action: 'attach', options: { extension: 'msedge' } },
  });
  assert.equal(attachSecond.kind, 'allow');

  await service.releaseAgent('session-1');
  const afterDispose = await host.runPreExecute({
    name: 'edge_browser',
    callId: 'c5',
    agent,
    arguments: { action: 'attach', options: { extension: 'msedge' } },
  });
  assert.equal(afterDispose.kind, 'ask');

  settings = normalizeConfig({ pageAccess: 'never' });
  const denied = await host.runPreExecute({
    name: 'edge_browser',
    callId: 'c6',
    agent,
    arguments: { list_tasks: true },
  });
  assert.equal(denied.kind, 'deny');
});

test('permission gates bypass on danger-full-access and explain remediation without approval channel', async () => {
  const settings = normalizeConfig({ pageAccess: 'always', attachExistingAccess: 'ask' });

  const headlessHost = createMockCordisHost({ approval: undefined });
  const headlessSvc = new EdgeAgentService(() => settings, headlessHost.ctx.logger);
  registerPermissionGates(headlessHost.ctx, headlessSvc);
  const noApproval = await headlessHost.runPreExecute({
    name: 'edge_browser',
    callId: 'h1',
    agent: { id: 'a1', session: 's1' },
    arguments: { action: 'attach' },
  });
  assert.equal(noApproval.kind, 'deny');
  assert.match(noApproval.reason, /edge-agent\.attachExistingAccess/);

  const fullHost = createMockCordisHost({
    approval: undefined,
    permissionPresets: { current: () => 'danger-full-access' },
  });
  const fullSvc = new EdgeAgentService(() => settings, fullHost.ctx.logger);
  registerPermissionGates(fullHost.ctx, fullSvc);
  const bypassed = await fullHost.runPreExecute({
    name: 'edge_browser',
    callId: 'f1',
    agent: { id: 'a1', session: 's1' },
    arguments: { action: 'attach' },
  });
  assert.equal(bypassed.kind, 'allow');
});

test('edge_browser code-first mode runs headless by default, attaches artifact screenshots, tracks tasks, and cleans up on dispose', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-dsh-tool-'));
  const invocations = [];

  const mockSpawnRunner = async (_cmd, argv, opts) => {
    const cliArgs = argv.slice(1);
    invocations.push({ argv: cliArgs, stdin: opts.stdin });
    const actionIdx = cliArgs.indexOf('--json') + 1;
    const action = cliArgs[actionIdx];
    const sFlag = cliArgs.find((a) => a.startsWith('-s='));
    const taskName = sFlag ? sFlag.slice(3) : 'edge';

    if (action === 'nodejs') {
      const artDir = path.join(tmp, 'tasks', taskName, 'artifacts');
      fs.mkdirSync(artDir, { recursive: true });
      const shotFile = path.join(artDir, 'preview.png');
      fs.writeFileSync(shotFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      return {
        error: null,
        exitCode: 0,
        timedOut: false,
        cancelled: false,
        stderr: '',
        stdout: JSON.stringify({
          ok: true,
          task: taskName,
          reused: false,
          headed: cliArgs.includes('--headed'),
          url: 'https://example.com/',
          tabCount: 1,
          value: { receivedCode: opts.stdin.trim(), screenshots: [shotFile] },
          screenshots: [shotFile],
        }),
      };
    }

    return {
      error: null,
      exitCode: 0,
      timedOut: false,
      cancelled: false,
      stderr: '',
      stdout: JSON.stringify({ ok: true, task: taskName, status: 'closed' }),
    };
  };

  try {
    const settings = normalizeConfig({ workspaceDir: tmp, cleanupOnSessionEnd: true });
    const host = createMockCordisHost();
    const service = new EdgeAgentService(() => settings, host.ctx.logger, { spawnRunner: mockSpawnRunner });
    registerTools(host.ctx, service);

    const browserTool = host.registeredTools.get('edge_browser');
    const execCtx = { agent: { id: 'session-abcd1234', cwd: tmp }, signal: new AbortController().signal };

    // 1. Code-first call auto-creates labeled background task, defaults to --no-headed, attaches artifact screenshot.
    const res1 = await browserTool.execute(
      { label: 'Docs Search', code: 'return await page.title();' },
      execCtx,
    );
    assert.equal(res1.status, 'succeeded');
    assert.equal(res1.task, 'docs-search-edge-abcd12');
    assert.equal(res1.headed, false);
    assert.equal(invocations[0].argv.includes('--no-headed'), true);
    assert.equal(invocations[0].stdin, 'return await page.title();');
    assert.equal(host.savedImages.length, 1);

    const blocks = browserTool.output.render({}, res1);
    assert.equal(blocks.length, 2);
    assert.equal(blocks[1].type, 'image');

    // 2. list_tasks returns tracked conversation tasks with zero subprocess calls.
    const countBeforeList = invocations.length;
    const listed = await browserTool.execute({ list_tasks: true }, execCtx);
    assert.equal(invocations.length, countBeforeList);
    assert.equal(listed.taskCount, 1);
    assert.equal(listed.defaultTask, 'docs-search-edge-abcd12');

    // 3. Explicit named non-ephemeral task stays alive on conversation end, while auto-owned task finishes.
    await browserTool.execute({ task: 'shared-login', code: 'return 1;' }, execCtx);
    invocations.length = 0;
    await service.releaseAgent('session-abcd1234');

    const cleanedTasks = invocations.map((i) => `${i.argv[0]} ${i.argv[2]}`);
    assert.deepEqual(cleanedTasks, ['-s=docs-search-edge-abcd12 finish']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('EdgeFetchProvider enforces private target blocking and redirect containment', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-fetch-test-'));
  let mockFinalUrl = 'https://example.com/final';

  const mockSpawnRunner = async (_cmd, argv) => {
    const action = argv[argv.indexOf('--json') + 1];
    if (action === 'nodejs') {
      return {
        error: null,
        exitCode: 0,
        timedOut: false,
        cancelled: false,
        stderr: '',
        stdout: JSON.stringify({
          ok: true,
          value: {
            finalUrl: mockFinalUrl,
            status: 200,
            title: 'Example Page',
            text: 'Rendered content from headless Edge.',
            truncated: false,
          },
        }),
      };
    }
    return { error: null, exitCode: 0, timedOut: false, cancelled: false, stderr: '', stdout: '{"ok":true}' };
  };

  try {
    const settings = normalizeConfig({ workspaceDir: tmp, intranetFetch: 'ask' });
    const service = new EdgeAgentService(() => settings, undefined, { spawnRunner: mockSpawnRunner });
    const provider = new EdgeFetchProvider(service);

    // Public URL succeeds and formats title + text.
    const ok = await provider.fetch({ url: 'https://example.com/' });
    assert.equal(ok.url, 'https://example.com/final');
    assert.equal(ok.statusCode, 200);
    assert.match(ok.body.content, /^# Example Page\n\nRendered content/);

    // Direct private URL blocked when intranetFetch != always.
    await assert.rejects(() => provider.fetch({ url: 'http://127.0.0.1:8080/secret' }), /private\/intranet/i);

    // Redirect from public URL to localhost blocked (SSRF redirect containment).
    mockFinalUrl = 'http://127.0.0.1:9000/admin';
    await assert.rejects(() => provider.fetch({ url: 'https://short.example/go' }), /redirected to a private target/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test('buildCliArgv places dash-prefixed positionals after a -- terminator', () => {
  assert.deepEqual(
    buildCliArgv({ action: 'fill', session: 'w', args: ['e3', '-secret'], options: { submit: true } }),
    ['-s=w', '--json', 'fill', '--submit', '--', 'e3', '-secret'],
  );
});

test('invokeCli releases its concurrency slot when setup throws and never exceeds the limit', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-agent-slot-'));
  try {
    let active = 0;
    let peak = 0;
    const runner = async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return { stdout: '{}', stderr: '', exitCode: 0, error: null, timedOut: false, cancelled: false };
    };
    let broken = true;
    const service = new EdgeAgentService(() => {
      if (broken) throw new Error('settings unavailable');
      return { ...DEFAULT_CONFIG, workspaceDir: tmp };
    }, undefined, { spawnRunner: runner });

    for (let i = 0; i < 6; i += 1) {
      await assert.rejects(service.invokeCli({ action: 'tab-list', session: `s${i}` }), /settings unavailable/);
    }
    assert.equal(service.inFlight, 0);

    broken = false;
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => service.invokeCli({ action: 'tab-list', session: `p${i}` })),
    );
    assert.ok(results.every((r) => r.ok));
    assert.ok(peak <= 4, `peak concurrency ${peak} exceeded limit`);
    assert.equal(service.inFlight, 0);
    assert.equal(service.taskQueues.size, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('rememberSession preserves ephemeral/attached/autoOwned flags and keeps timed-out finish tasks tracked', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-dsh-meta-'));
  let mode = 'ok';
  const calls = [];
  const runner = async (_cmd, argv) => {
    const cliArgs = argv.slice(1);
    const action = cliArgs[cliArgs.indexOf('--json') + 1];
    calls.push({ action, argv: cliArgs });
    if (mode === 'timeout') {
      return { stdout: '', stderr: '', exitCode: 1, error: new Error('timed out'), timedOut: true, cancelled: false };
    }
    if (mode === 'fail-finish') {
      return { stdout: JSON.stringify({ ok: false, error: 'boom' }), stderr: '', exitCode: 1, error: new Error('boom'), timedOut: false, cancelled: false };
    }
    return { stdout: JSON.stringify({ ok: true, value: 1 }), stderr: '', exitCode: 0, error: null, timedOut: false, cancelled: false };
  };

  try {
    const settings = normalizeConfig({ workspaceDir: tmp, cleanupOnSessionEnd: true });
    const host = createMockCordisHost();
    const service = new EdgeAgentService(() => settings, host.ctx.logger, { spawnRunner: runner });
    registerTools(host.ctx, service);
    const tool = host.registeredTools.get('edge_browser');
    const execCtx = { agent: { id: 'agent-meta', cwd: tmp } };

    // 1. Create ephemeral named task, then run a second call without repeating `ephemeral: true`.
    await tool.execute({ task: 'scratch', code: 'return 1;', ephemeral: true }, execCtx);
    await tool.execute({ task: 'scratch', code: 'return 2;' }, execCtx);
    assert.equal(service.trackedSessions('agent-meta').find((t) => t.task === 'scratch')?.ephemeral, true);

    // 2. A timed-out `finish: true` run must NOT forget the session (daemon may still be alive).
    mode = 'timeout';
    const timedOut = await tool.execute({ task: 'scratch', code: 'return 3;', finish: true }, execCtx);
    assert.equal(timedOut.status, 'failed');
    assert.equal(service.trackedSessions('agent-meta').some((t) => t.task === 'scratch'), true);

    // 3. Failed standalone `finish: true` must NOT forget the session either.
    mode = 'fail-finish';
    const failedFinish = await tool.execute({ task: 'scratch', finish: true }, execCtx);
    assert.equal(failedFinish.status, 'failed');
    assert.equal(service.trackedSessions('agent-meta').some((t) => t.task === 'scratch'), true);

    // 4. Attached session metadata is preserved when running `code` against it, and `delete_data` respects camelCase `options.deleteData`.
    mode = 'ok';
    await tool.execute({ action: 'attach', task: 'personal' }, execCtx);
    await tool.execute({ task: 'personal', code: 'return 1;' }, execCtx);
    assert.equal(service.trackedSessions('agent-meta').find((t) => t.task === 'personal')?.attached, true);

    calls.length = 0;
    await tool.execute({ action: 'finish', task: 'personal', delete_data: true, options: { deleteData: false } }, execCtx);
    assert.equal(calls[0].argv.includes('--no-delete-data'), true);
    assert.equal(calls[0].argv.includes('--delete-data'), false);

    // 5. `releaseAgent` cleans up the preserved ephemeral `scratch` task.
    calls.length = 0;
    await service.releaseAgent('agent-meta');
    assert.deepEqual(calls.map((c) => `${c.argv[0]} ${c.action}`), ['-s=scratch finish']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('permission gates guard cross-conversation reuse of attached sessions and clear pendingGrants on dispose', async () => {
  const settings = normalizeConfig({ pageAccess: 'always', attachExistingAccess: 'ask' });
  const host = createMockCordisHost({ approval: {} });
  const service = new EdgeAgentService(() => settings, host.ctx.logger);
  const disposers = registerPermissionGates(host.ctx, service);

  const agentA = { id: 'conv-a', session: 'sa' };
  const agentB = { id: 'conv-b', session: 'sb' };

  // Agent A attaches `edge-existing`.
  service.grantAttach('conv-a');
  service.rememberSession('conv-a', 'edge-existing', { attached: true });

  // Agent A can reuse `edge-existing` freely.
  const aReuse = await host.runPreExecute({
    name: 'edge_browser',
    callId: 'a1',
    agent: agentA,
    arguments: { task: 'edge-existing', code: 'return 1;' },
  });
  assert.equal(aReuse.kind, 'allow');

  // Agent B has NO attach grant, so running `code` on `edge-existing` must prompt for attach approval.
  const bReuse = await host.runPreExecute({
    name: 'edge_browser',
    callId: 'b1',
    agent: agentB,
    arguments: { task: 'edge-existing', code: 'return document.cookie;' },
  });
  assert.equal(bReuse.kind, 'ask');

  // Detaching `edge-existing` is allowed without a new attach prompt.
  const bDetach = await host.runPreExecute({
    name: 'edge_browser',
    callId: 'b2',
    agent: agentB,
    arguments: { action: 'detach', task: 'edge-existing' },
  });
  assert.equal(bDetach.kind, 'allow');

  // After Agent A disposes (without detaching), `edge-existing` is still known to be attached.
  await service.releaseAgent('conv-a');
  assert.equal(service.isAttachedSession('edge-existing'), true);

  // Disposing Agent B clears its unconsumed pending grant; a late `tools/result` must not grant attach.
  host.emit('agent/disposed', { agent: agentB });
  host.emit('tools/result', { name: 'edge_browser', callId: 'b1', agent: agentB }, { isError: false, value: { status: 'succeeded' } });
  assert.equal(service.hasAttachGrant('conv-b'), false);

  // Once closed/detached, the session name is no longer marked attached.
  service.forgetSession('conv-a', 'edge-existing', { closed: true });
  assert.equal(service.isAttachedSession('edge-existing'), false);

  for (const d of disposers) d();
});

test('invokeCli cancels queued waiters on signal abort and releaseAll without spawning', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-agent-cancel-'));
  let spawned = 0;
  const gates = [];
  const runner = async (_cmd, _argv, opts) => {
    spawned += 1;
    await new Promise((resolve) => {
      const done = () => resolve();
      gates.push(done);
      opts.signal?.addEventListener('abort', done, { once: true });
    });
    return { stdout: '{}', stderr: '', exitCode: 0, error: null, timedOut: false, cancelled: Boolean(opts.signal?.aborted) };
  };

  try {
    const service = new EdgeAgentService(() => ({ ...DEFAULT_CONFIG, workspaceDir: tmp }), undefined, { spawnRunner: runner });

    // Fill all 4 concurrency slots.
    const active = Array.from({ length: 4 }, (_, i) => service.invokeCli({ action: 'tab-list', session: `a${i}` }));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(spawned, 4);

    // 5th call is queued and aborted before a slot frees up -> returns immediately without spawning.
    const ac = new AbortController();
    const queuedAbort = service.invokeCli({ action: 'tab-list', session: 'q-abort', signal: ac.signal });
    ac.abort();
    const abortedRes = await queuedAbort;
    assert.equal(abortedRes.ok, false);
    assert.equal(abortedRes.cancelled, true);

    // 6th call is queued when releaseAll() runs -> cancelled without ever spawning.
    const queuedDispose = service.invokeCli({ action: 'tab-list', session: 'q-dispose' });
    service.releaseAll();
    const disposedRes = await queuedDispose;
    assert.equal(disposedRes.ok, false);
    assert.equal(disposedRes.cancelled, true);

    await Promise.all(active);
    assert.equal(spawned, 4, 'Queued waiters must not spawn after abort or releaseAll');
    assert.equal(service.inFlight, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('EdgeFetchProvider blocks non-http(s) redirects and private intermediate redirect hops, and normalizeConfig ignores null/empty numbers', async () => {
  const cfg = normalizeConfig({ commandTimeoutMs: null, maxOutputChars: '' });
  assert.equal(cfg.commandTimeoutMs, DEFAULT_CONFIG.commandTimeoutMs);
  assert.equal(cfg.maxOutputChars, DEFAULT_CONFIG.maxOutputChars);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-fetch-chain-'));
  let mockValue = { finalUrl: 'file:///etc/passwd', redirectChain: [], status: 200, title: '', text: 'secret', truncated: false };
  const runner = async (_cmd, argv) => {
    const action = argv[argv.indexOf('--json') + 1];
    if (action === 'nodejs') {
      return { error: null, exitCode: 0, timedOut: false, cancelled: false, stderr: '', stdout: JSON.stringify({ ok: true, value: mockValue }) };
    }
    return { error: null, exitCode: 0, timedOut: false, cancelled: false, stderr: '', stdout: '{"ok":true}' };
  };

  try {
    let pageAccess = 'always';
    const service = new EdgeAgentService(() => normalizeConfig({ workspaceDir: tmp, pageAccess, intranetFetch: 'ask' }), undefined, { spawnRunner: runner });
    const provider = new EdgeFetchProvider(service);

    // file:// redirect is blocked.
    await assert.rejects(() => provider.fetch({ url: 'https://example.com/' }), /unsupported scheme/i);

    // Intermediate private hop (public -> private -> public) is blocked.
    mockValue = {
      finalUrl: 'https://public.example/done',
      redirectChain: ['https://public.example/done', 'http://127.0.0.1:8080/internal', 'https://public.example/start'],
      status: 200,
      title: 'Done',
      text: 'ok',
      truncated: false,
    };
    await assert.rejects(() => provider.fetch({ url: 'https://public.example/start' }), /redirected to a private target/i);

    // Volatile pageAccess = "never" takes effect immediately in available() without waiting for cache expiry.
    provider.available();
    pageAccess = 'never';
    assert.equal(provider.available(), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
