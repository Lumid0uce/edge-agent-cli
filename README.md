# Edge Agent CLI（后台无界面优先 · 含 DSH 原生插件）

参考 [Tabbit CLI](https://github.com/Tabbit-Browser/dsh-tabbit) 的 **Code-First + 任务隔离** 设计，基于 [微软 Playwright CLI](https://github.com/microsoft/playwright-cli) 驱动本机真实 Microsoft Edge。

- **默认不打开浏览器界面（Headless Background First）**：所有操作静默在后台运行，不弹窗、不抢桌面焦点；闲置 1 小时自动回收后台进程。
- **需要登录/验证码时随时切换有头**：对同一任务加 `--headed`（或 `headed: true`）即可弹出窗口手动登录，共享同一份持久化资料，之后切回后台无界面继续自动执行。
- **代码优先 + 语义命令双模式**：既支持 Tabbit 风格的 `nodejs --task <name>` 一次调用跑完多步 Playwright 脚本（stdin 管道输入、`state` 跨调用持久、`observe()`、`artifactPath()`、`finish`），也完整保留 Playwright CLI 的 `snapshot` / `find` / `click` / `fill` / `attach` 语义命令。
- **原生适配 DSH（DeepSeek Harness）**：标准 Cordis Bundle 插件，一键安装即提供原生工具 `edge_browser`、`edge_doctor`、可选的无头 Edge `web_fetch` 抓取器、随包 Skill、权限门禁与会话自动清理。

---

## 作为 DSH 原生插件安装（推荐）

```bash
# 从 GitHub 安装到 DSH 桌面端 / Web 端 profile
dsh plugin --profile desktop add github:Lumid0uce/edge-agent-cli

# 或本地开发目录链接安装（先在仓库目录执行 npm ci）
dsh plugin --profile desktop add link:<本仓库绝对路径>
```

安装后重启 DSH 即生效，无需手动拷贝 `SKILL.md` 或维护 `cli-path.txt`。插件向 DSH 注册以下能力：

1. **原生工具 `edge_browser`（默认后台无界面）**：
   - **代码优先模式（推荐）**：直接传 `code`（async 函数体），内建 `page`、`context`、`browser`、`pages()`、`usePage(p)`、`state`（跨调用持久）、`observe({ maxChars })`、`artifactPath(name)`、`assert`，通过 stdin 管道直传，无 Windows 引号与命令行长度限制；支持 `finish: true` 用完即收、`list_tasks: true` 零开销查看本会话任务。
   - **自动看图**：脚本返回 `{ screenshots: [artifactPath("x.png")] }`（或 `action: "screenshot"`）时，自动校验路径边界并存入 DSH 图像附件，多模态模型直接看图。
   - **语义 CLI 模式**：同样支持 `action: "ensure" | "snapshot" | "find" | "click" | "fill" | "tab-list" | "attach" | "detach" | "finish"`。
   - **每任务串行锁 + 全局 4 并发限流**：同一任务不会并发撞车，不同后台任务可安全并行。
2. **原生工具 `edge_doctor`**：零副作用体检（Node / Edge 版本 / Playwright CLI / 工作目录 / 存活任务及标签页 / 可附加的个人 Edge 通道）。
3. **无头 Edge `web_fetch` Provider（`id: edge-browser`）**：挂载到 `ctx.web`，支持静默渲染 JS 网页并做私有地址/内网重定向围堵（SSRF 防护）；不会强行覆盖用户已有的 `tabbit-browser` 或 `http` 配置，可和平共存并按需启用。
4. **随包 `edge-agent` Skill（rank 600）+ 系统提示词 + 权限门禁 + 生命周期清理**：
   - 独立后台 Edge 默认放行（`pageAccess: "always"`）；连接个人已登录 Edge（`attach`）默认每会话询问一次（`attachExistingAccess: "ask"`，支持 `danger-full-access` 跳过）。
   - 对话结束（`agent/disposed`）自动 `finish` 本会话创建的后台任务，附加的个人 Edge 始终走 `detach` 不误关标签页。
   - Electron 桌面端自动解析真实 `node.exe`（优先使用 DSH 内置运行时），兜底 `ELECTRON_RUN_AS_NODE=1`。

### DSH 插件实时配置项

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `headed` | `false` | 默认后台无界面运行；设为 `true` 则默认显示 Edge 窗口 |
| `persistent` | `true` | 默认持久化 Cookie 与站点数据 |
| `defaultSession` | `"edge"` | 显式复用共享会话时的默认名称 |
| `workspaceDir` | `""` | 自定义工作与产物目录（默认 `<DSH_HOME>/edge-agent`） |
| `pageAccess` | `"always"` | 独立后台 Edge 权限策略：`always` / `ask` / `never` |
| `attachExistingAccess` | `"ask"` | 连接个人已有 Edge 标签页策略：`ask` / `always` / `never` |
| `intranetFetch` | `"ask"` | `edge-browser` `web_fetch` 访问内网/本地地址策略：`ask` / `always` / `never` |
| `cleanupOnSessionEnd` | `true` | 对话结束时自动关闭该会话创建的默认后台任务 |
| `commandTimeoutMs` | `90000` | 单次执行超时（ms，范围 5000–300000） |
| `maxOutputChars` | `30000` | 返回给模型的文本截断上限（防止超大快照撑爆上下文） |

---

## 作为独立 CLI 运行（参考 Tabbit CLI 风格）

需要 Node.js 20+ 和本机 Microsoft Edge。安装依赖后即可使用：

```powershell
npm.cmd ci
$edge = (Resolve-Path ./edge-agent.cjs).Path

# 1. 零副作用环境体检
node $edge diagnose

# 2. 后台无界面执行 Playwright 脚本（自动启动并复用名为 research 的后台 Edge 任务）
@'
await page.goto("https://example.com/", { waitUntil: "domcontentloaded" });
state.visited = page.url();
return await observe({ maxChars: 4000 });
'@ | node $edge nodejs --task research

# 3. 同一任务继续执行（复用页面与 state，不弹窗），并保存截图到任务 artifacts
@'
const shot = artifactPath("page.png");
await page.screenshot({ path: shot });
return { visited: state.visited, title: await page.title(), screenshots: [shot] };
'@ | node $edge nodejs --task research

# 4. 收尾：关闭后台 Edge 任务（加 --delete-data 可同时清空该任务资料）
node $edge finish --task research
```

在 Bash / macOS / Linux 中同样支持 heredoc：

```bash
node ./edge-agent.cjs nodejs --task research --finish <<'JS'
await page.goto("https://example.com/", { waitUntil: "domcontentloaded" });
return { title: await page.title(), url: page.url() };
JS
```

### 需要手动登录或查看界面时

对同一个任务名加 `--headed` 打开可见窗口完成登录，关闭后再切回无头后台模式即可复用 Cookie：

```powershell
node $edge ensure --task work --headed 'https://example.com/login'
# 手动登录后关闭窗口
node $edge finish --task work
# 后续后台无界面任务自动继承 work 的登录态
node $edge nodejs --task work --code 'await page.goto("https://example.com/dashboard"); return await page.title();'
```

### 语义命令模式（Playwright CLI 全兼容）

```powershell
node $edge ensure 'https://example.com/'        # 后台启动或复用（不重启已有会话）
node $edge snapshot --depth=4
node $edge find 'Example Domain' --max-results=3
node $edge click e4
node $edge fill e7 '中文内容'
node $edge screenshot --filename=./result.png   # 相对路径按调用方当前工作目录解析
node $edge finish
```

> **工作目录隔离**：会话与默认产物放在 `<DSH_HOME>/edge-agent`（可用 `EDGE_AGENT_HOME` 覆盖，无 DSH 时为 `~/.edge-agent`），不污染仓库与 `node_modules/`；命令行传入的相对路径自动按调用时所在目录解析。

### 连接已经打开的个人 Edge 标签页

`attach` / `detach` 未指定 `-s` / `--task` 时默认使用 `edge-existing`，不会干扰后台任务：

1. **Playwright Extension**：[安装文档](https://github.com/microsoft/playwright/tree/main/packages/extension#readme) · [扩展商店](https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm)
   ```powershell
   node $edge attach --extension=msedge
   node $edge nodejs --task edge-existing --code 'return await observe({ maxChars: 4000 });'
   node $edge finish --task edge-existing   # 附加会话自动走 detach，不关闭用户标签页
   ```
2. **Edge 内置远程调试 CDP（免装扩展）**：打开 `edge://inspect/#remote-debugging` 启用远程调试后执行：
   ```powershell
   node $edge attach --cdp=msedge
   node $edge finish --task edge-existing
   ```

### 仅安装独立 Skill（不装 DSH 插件时）

```bash
npm run install:skill                      # 安装到 <DSH_HOME>/skills/edge-agent
node lib/install-skill.cjs --target agents # 安装到 ~/.agents/skills/edge-agent
```

---

## 测试与验证

```bash
# 离线单元测试 + DSH Cordis 插件契约测试（无需启动浏览器）
npm test

# 真机后台无界面 Edge 端到端验证（不弹窗；验证 diagnose、nodejs stdin、state 跨调用持久、observe、artifactPath 截图、finish、ensure 复用、相对路径与数据持久化）
npm run verify
```
