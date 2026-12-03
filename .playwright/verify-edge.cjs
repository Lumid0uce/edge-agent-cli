const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');
const { promisify } = require('node:util');

const cli = path.resolve(__dirname, '..', 'edge-agent.cjs');
const session = `verify-${process.pid}`;
const exec = promisify(execFile);
const server = http.createServer((request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (request.url === '/other') {
    response.end('<!doctype html><title>Second tab</title><h1>第二个标签页</h1>');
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
  const invocation = [cli, `-s=${session}`, ...args];
  try {
    const { stdout } = await exec(process.execPath, invocation, {
      cwd: path.dirname(path.dirname(cli)),
      encoding: 'utf8',
      timeout: 25_000,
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
    assert.equal(version.version, '0.1.0');
    const opened = await run('open', url);
    assert.equal(opened.session, session);
    const product = await run('eval', '() => navigator.userAgent.includes("Edg/")');
    assert.equal(JSON.parse(product.result), true);
    console.log('Open returned JSON for real Microsoft Edge; session is reachable from another cwd.');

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
    console.log('Snapshot and find read the form; ref-based fill and click saved Unicode text.');

    await run('tab-new', `${url}/other`);
    const tabs = await run('tab-list');
    assert.match(JSON.stringify(tabs), /Second tab/);
    assert.match(JSON.stringify(tabs), /Edge CLI check/);
    await run('tab-select', '0');
    const selected = await run('eval', '() => document.title');
    assert.equal(JSON.parse(selected.result), 'Edge CLI check');
    await run('tab-close', '1');
    console.log('Tab creation, listing, selection, and closing succeeded.');

    await run('close');
    await run('open', url);
    const restored = await run('eval', '() => document.querySelector("#result").textContent');
    assert.equal(JSON.parse(restored.result), name);
    console.log('Site data survived closing and reopening the named session.');

    await assert.rejects(exec(process.execPath, [cli, `-s=${session}`, 'unknown-check-command']), error => {
      assert.equal(error.code, 1);
      assert.equal(JSON.parse(error.stdout).isError, true);
      return true;
    });
    console.log('Invalid commands return a JSON error with exit code 1.');
  } finally {
    try {
      await run('close');
      await run('delete-data');
    } finally {
      server.close();
    }
  }
}

verify().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
