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
        skillProviders.push(factory());
      },
    },
    systemPrompt: {
      section(sec) {
        promptSections.push(sec);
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
