---
name: edge-agent
description: 无界面后台（headless-first）操作 Microsoft Edge 网页：参考 Tabbit CLI 风格，支持 DSH 原生工具 `edge_browser` / `edge_doctor` 与独立 Edge Agent CLI，默认不弹窗在后台用 Playwright 代码或语义快照完成浏览、填表、抓取、截图与多标签操作；必要时可切 `--headed` 或连接用户已登录的 Edge 标签页。
---

# Edge Agent

默认在**后台无界面模式（headless）**运行真实的 Microsoft Edge，**不会弹出浏览器窗口抢焦点**。同时支持 **DSH 原生工具（优先）** 与 **独立 CLI**。

## 优先使用 DSH 原生工具（若当前环境已注册）

当工具列表中存在 `edge_browser` 和 `edge_doctor` 时，直接调用原生工具：

### 1. 代码优先模式（推荐，参考 Tabbit CLI）

直接传 `code`（async 函数体，支持顶层 `await` 与 `return`），一次调用即可完成「自动拉起/复用后台 Edge → 导航 → 等待 → 操作 → 校验 → 提取」整套流程：

```json
{
  "label": "docs-lookup",
  "code": "await page.goto('https://example.com/', { waitUntil: 'domcontentloaded' }); return await observe({ maxChars: 6000 });"
}
```

`code` 内置辅助对象：
- `page`、`context`、`browser`、`pages()`、`usePage(pageOrIndex)`（跨调用记住当前选中的标签页）
- `state`：任务级持久化内存对象，在同一存活任务内跨调用保留中间数据（无需重复抓取）
- `observe({ maxChars })`：返回 `{ url, title, tabCount, activeTabIndex, snapshot, truncated }`（ARIA 语义快照）
- `artifactPath(name)`：返回当前任务 `artifacts/` 下的安全绝对路径
- `assert(cond, msg)`：断言校验

**自动视觉看图**：在代码里保存截图并在返回值里带上 `screenshots` 数组，DSH 会自动转为图像块供你直接查看：

```js
const shot = artifactPath('page.png');
await page.screenshot({ path: shot });
return { title: await page.title(), screenshots: [shot] };
```

**收尾与复用**：
- 不传 `task` 时，自动按当前 DSH 会话分配独立的后台任务（对话结束时自动关闭，不残留后台进程）。
- 需要跨对话复用登录态时，传固定任务名如 `task: "work"`。
- 一次性任务做完时，在最后一次调用加 `finish: true`（需要同时清空 Cookie/站点数据时再加 `delete_data: true`）。
- 忘记自己开了哪些任务时，调用 `edge_browser({ list_tasks: true })`（零浏览器开销）。
- 仅在需要用户手动登录或过验证码时传 `headed: true`；同一 `task` 共享持久化资料，登完后后续调用恢复后台无界面模式仍保持登录态。

### 2. 语义 CLI 动作模式

也可以按需传 `action` 走 Playwright CLI 语义命令（同样默认后台无界面）：
- `edge_browser({ action: "ensure", args: ["https://example.com"] })`
- `edge_browser({ action: "snapshot", options: { depth: 4 } })` / `find` / `click` / `fill` / `screenshot` / `tab-list` / `finish`

### 3. 连接已打开的个人 Edge 标签页

需要操作用户日常已登录的 Edge 标签时（会触发权限确认）：
- 扩展模式：`edge_browser({ action: "attach", options: { extension: "msedge" } })`
- 内置 CDP 模式（已在 `edge://inspect/#remote-debugging` 开启，免装扩展）：`edge_browser({ action: "attach", options: { cdp: "msedge" } })`

默认使用独立会话 `edge-existing`，不会覆盖后台任务；结束时务必调用 `edge_browser({ action: "detach" })`（或 `finish: true`，绝不关闭用户的标签页）。

---

## 独立 CLI 模式（参考 Tabbit CLI 工作流）

定位 CLI：仓库内从本 Skill base directory 向上三级找 `edge-agent.cjs`；用户目录安装版读取同目录 `cli-path.txt` 第一行绝对路径，记为 `$edge`。

1. **零副作用体检**：`node $edge diagnose`（或 `node $edge diagnose --task work` 查看存活任务的标签页，不会拉起浏览器）。
2. **后台执行 Playwright 代码（推荐）**：通过 stdin 传入 async 函数体，自动在后台无界面启动并复用任务：
   ```powershell
   @'
   await page.goto("https://example.com/", { waitUntil: "domcontentloaded" });
   return await observe({ maxChars: 4000 });
   '@ | node $edge nodejs --task research
   ```
   ```bash
   node "$EDGE" nodejs --task research <<'JS'
   await page.goto("https://example.com/", { waitUntil: "domcontentloaded" });
   return await observe({ maxChars: 4000 });
   JS
   ```
3. **继续与收尾**：同 `--task` 多次调用会复用页面与 `state`；结束时执行 `node $edge finish --task research`（或在最后一次 `nodejs` 加 `--finish`）。需要手动登录时加 `--headed`。
4. **语义命令与相对路径**：`ensure`、`snapshot`、`find`、`click`、`fill`、`screenshot --filename=./shot.png`、`tab-list`、`attach --extension=msedge` / `--cdp=msedge`、`detach` 均可用；命令行相对路径自动按调用方当前目录解析。
