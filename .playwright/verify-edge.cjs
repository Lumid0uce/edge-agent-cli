'use strict';

const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { version: pkgVersion } = require('../package.json');

const cli = path.resolve(__dirname, '..', 'edge-agent.cjs');
const semanticSession = `verify-sem-${process.pid}`;
const nodejsTask = `verify-task-${process.pid}`;
const exec = promisify(execFile);

// Isolate workspace & caller cwd in temp directories so verification never
// leaves artifacts inside the git repo or the user's real ~/.dsh/edge-agent.
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-agent-verify-'));
const workspaceDir = path.join(tempRoot, 'workspace');
const callerDir = path.join(tempRoot, 'caller');
fs.mkdirSync(workspaceDir, { recursive: true });
fs.mkdirSync(callerDir, { recursive: true });

const server = http.createServer((request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (request.url === '/other') {
    response.end('<!doctype html><title>Second tab</title><h1>第二个标签页</h1>');
    return;
  }
  if (request.url === '/nav') {
    response.end('<!doctype html><title>Navigated via ensure</title><h1>复用会话导航成功</h1>');
    return;
  }
  response.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<title>Edge CLI check</title><h1>表单验证</h1>
<label for="name">显示名称</label><input id="name" autocomplete="off">
<button id="save">保存并验证</button><p id="result" role="status"></p>
<script>
  const result = document.querySelector('#result');
  result.textContent = localStorage.getItem('saved-name') || '等待保存';
  document.querySelector('#save').onclick = () => {
    const name = document.querySelector('#name').value;
    localStorage.setItem('saved-name', name);
    result.textContent = name;
  };
</script>`);
});

async function run(...args) {
  const invocation = [cli, `-s=${semanticSession}`, ...args];
  try {
    const { stdout } = await exec(process.execPath, invocation, {
      cwd: callerDir,
      env: { ...process.env, EDGE_AGENT_HOME: workspaceDir },
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
    });
    const result = JSON.parse(stdout);
    assert(!result.isError, stdout);
    return result;
  } catch (error) {
    if (error.stdout) console.error(error.stdout.trim());
    if (error.stderr) console.error(error.stderr.trim());
    throw error;
  }
}

function runStdin(args, stdinText) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: callerDir,
      env: { ...process.env, EDGE_AGENT_HOME: workspaceDir },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        return reject(new Error(`CLI exited ${code}\nstdout: ${stdout}\nstderr: ${stderr}`));
      }
      try {
        const parsed = JSON.parse(stdout);
        assert(!parsed.isError, stdout);
        resolve(parsed);
      } catch (err) {
        reject(new Error(`Invalid JSON output: ${stdout}\n${err.message}`));
      }
    });
    child.stdin.end(stdinText, 'utf8');
  });
}

function ref(response, role, name) {
  const pending = [...response.snapshot];
  for (const node of pending) {
    if (typeof node !== 'object') continue;
    if (node.role === role && node.name === name) return node.ref;
    pending.push(...(node.children ?? []));
  }
  assert.fail(`Could not find ${role} ${name} in ${JSON.stringify(response)}`);
}

async function verify() {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const url = `http://127.0.0.1:${server.address().port}`;

  try {
    const version = await run('--version');
    assert.equal(version.version, pkgVersion);

    const diag = await runStdin(['diagnose'], '');
    assert.equal(diag.ok, true);
    assert.equal(diag.edge.found, true);
    assert.equal(diag.workspace.dir, workspaceDir);
    console.log(`Diagnose passed for Edge Agent v${pkgVersion} with isolated workspace.`);

    // ── Part 1: Tabbit-style headless background `nodejs` workflow ─────────
    const step1 = await runStdin(
      ['nodejs', '--task', nodejsTask],
      `
        await page.goto(${JSON.stringify(url)}, { waitUntil: 'domcontentloaded' });
        const ua = await page.evaluate(() => navigator.userAgent);
        assert(ua.includes('Edg/'), 'Expected real Microsoft Edge userAgent');
        state.savedLabel = '中文后台验证 & Edge';
        const obs = await observe({ maxChars: 4000 });
        const shot = artifactPath('headless-step1.png');
        await page.screenshot({ path: shot });
        return { ua, title: obs.title, hasHeading: obs.snapshot.includes('表单验证'), screenshots: [shot] };
      `,
    );
    assert.equal(step1.ok, true);
    assert.equal(step1.task, nodejsTask);
    assert.equal(step1.reused, false);
    assert.equal(step1.headed, false, 'Expected headless background Edge by default');
    assert.equal(step1.value.hasHeading, true);
    assert.equal(step1.screenshots.length, 1);
    assert.ok(fs.statSync(step1.screenshots[0]).size > 1000, 'Expected non-empty artifact screenshot');
    console.log('Tabbit-style `nodejs` started real Edge silently in headless background, ran observe(), and saved artifact screenshot.');

    // Second `nodejs` call reuses daemon, preserves `state`, interacts with page, and manages tabs.
    const step2 = await runStdin(
      ['nodejs', '--task', nodejsTask],
      `
        assert(state.savedLabel === '中文后台验证 & Edge', 'Expected state to persist across calls');
        await page.getByLabel('显示名称').fill(state.savedLabel);
        await page.getByRole('button', { name: '保存并验证' }).click();
        const statusText = await page.getByRole('status').textContent();
        const second = await context.newPage();
        await second.goto(${JSON.stringify(`${url}/other`)}, { waitUntil: 'domcontentloaded' });
        await usePage(0);
        return { statusText, tabCount: pages().length, activeTitle: await page.title() };
      `,
    );
    assert.equal(step2.reused, true);
    assert.equal(step2.value.statusText, '中文后台验证 & Edge');
    assert.equal(step2.value.tabCount, 2);
    assert.equal(step2.value.activeTitle, 'Edge CLI check');
    console.log('Second `nodejs` call reused background task, preserved `state`, saved Unicode form data, and switched tabs via usePage(0).');

    // Diagnose with --task inspects live tabs with zero browser launch.
    const taskDiag = await runStdin(['diagnose', '--task', nodejsTask], '');
    assert.equal(taskDiag.task, nodejsTask);
    assert.match(JSON.stringify(taskDiag.taskTabs), /Second tab/);
    console.log('`diagnose --task` listed open tabs of the running background task.');

    // Finish task, then reopen same task name to verify persistent profile survived.
    const finished1 = await runStdin(['finish', '--task', nodejsTask], '');
    assert.equal(finished1.ok, true);
    assert.equal(finished1.status, 'closed');

    const step3 = await runStdin(
      ['nodejs', '--task', nodejsTask, '--finish', '--delete-data'],
      `
        await page.goto(${JSON.stringify(url)}, { waitUntil: 'domcontentloaded' });
        return { restored: await page.getByRole('status').textContent() };
      `,
    );
    assert.equal(step3.reused, false);
    assert.equal(step3.value.restored, '中文后台验证 & Edge');
    assert.equal(step3.finished, true);
    console.log('Persistent profile survived `finish` + reopen, and `--finish --delete-data` cleaned up cleanly.');

    // ── Part 2: Semantic Playwright CLI commands (also headless by default!) ─
    const opened = await run('ensure', url);
    assert.equal(opened.session, semanticSession);

    const snapshot = await run('snapshot');
    const input = ref(snapshot, 'textbox', '显示名称');
    const matches = await run('find', '保存并验证', '--max-results=1');
    assert.match(JSON.stringify(matches), /保存并验证/);
    const name = '中文示例 & Edge';
    await run('fill', input, name);
    const button = ref(await run('snapshot'), 'button', '保存并验证');
    await run('click', button);
    const saved = await run('eval', '() => document.querySelector("#result").textContent');
    assert.equal(JSON.parse(saved.result), name);

    // Caller-relative path resolution for screenshot and run-code.
    await run('screenshot', '--filename=shot.png');
    const shotPath = path.join(callerDir, 'shot.png');
    assert.equal(fs.existsSync(shotPath), true, 'Expected screenshot at caller-relative path');
    assert.ok(fs.statSync(shotPath).size > 1000, 'Expected non-empty PNG screenshot');

    const codeScript = path.join(callerDir, 'check-title.js');
    fs.writeFileSync(codeScript, 'async (page) => await page.title()\n', 'utf8');
    const codeResult = await run('run-code', '--filename=check-title.js');
    assert.match(JSON.stringify(codeResult), /Edge CLI check/);
    console.log('Semantic CLI mode (headless default) + caller-relative screenshot/run-code paths passed.');

    // Verify `ensure` reuses session without restarting.
    await run('tab-new', `${url}/other`);
    const reused = await run('ensure', `${url}/nav`);
    assert.equal(reused.reused, true);
    assert.equal(reused.navigated, true);
    const tabs = await run('tab-list');
    assert.match(JSON.stringify(tabs), /Navigated via ensure/);
    assert.match(JSON.stringify(tabs), /Edge CLI check/);
    console.log('`ensure` reused the active headless session without restarting.');

    await assert.rejects(
      exec(process.execPath, [cli, `-s=${semanticSession}`, 'unknown-check-command'], {
        cwd: callerDir,
        env: { ...process.env, EDGE_AGENT_HOME: workspaceDir },
        encoding: 'utf8',
      }),
      (error) => {
        assert.equal(error.code, 1);
        assert.equal(JSON.parse(error.stdout).isError, true);
        return true;
      },
    );
    await assert.rejects(
      exec(process.execPath, [cli, '--no-json', 'open', '--headed=true'], {
        cwd: callerDir,
        env: { ...process.env, EDGE_AGENT_HOME: workspaceDir },
        encoding: 'utf8',
      }),
      (error) => {
        assert.equal(error.code, 1);
        assert.equal(error.stdout.trim(), '');
        assert.match(error.stderr, /boolean option/i);
        return true;
      },
    );
    console.log('JSON and --no-json error handling verified.');
  } finally {
    try {
      await runStdin(['finish', '--task', nodejsTask, '--delete-data'], '').catch(() => {});
      await run('finish', '--delete-data').catch(() => {});
    } finally {
      server.close();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }
}

verify().catch((error) => {
  console.error(error?.stack || error?.message || String(error));
  process.exitCode = 1;
});
