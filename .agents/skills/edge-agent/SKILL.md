---
name: edge-agent
description: 用 Playwright CLI 操作 Microsoft Edge 网页。用户明确指定 Edge 或 Edge Agent CLI，要打开网页、读取内容、点击、填表或管理标签页时使用。通过 JSON 快照和元素引用完成操作，支持持久会话与经用户授权的现有标签页。
---

# Edge Agent

从这个 Skill 的 base directory 定位 CLI。在仓库内，从 base directory 向上三级找到 `edge-agent.cjs`。在用户目录安装的版本，读取同目录 `cli-path.txt` 的一行绝对路径。把得到的路径作为 PowerShell 变量 `$edge`，用 `node $edge <命令>` 调用。可先运行 `node $edge --version` 检查依赖是否就绪。仓库使用 Node.js 20+ 和本机 Microsoft Edge，依赖由 `npm.cmd ci` 安装。

## 操作页面

1. 用 `node $edge list` 查看会话。首次操作用 `node $edge open <网址>` 启动默认会话 `edge`，已有会话用 `node $edge goto <网址>`。需要并行或隔离任务时，用 `node $edge -s=work <命令>`，同一任务沿用同一个 `-s` 值。
2. 用 `snapshot` 读取当前页 JSON。`snapshot --depth=4` 限制树深度，`find <文字> --max-results=5` 查找局部。根据 `role` 和 `name` 选中唯一目标，读取它的 `ref`。
3. 用 `click <ref>`、`fill <ref> <文字>`、`select <ref> <选项值>` 或 `press Enter`。按任务顺序执行，动作后读取快照确认结果。导航、切页或内容变化后重新读取实际元素引用。
4. 用 `tab-list` 获取从 `0` 开始的标签编号，用 `tab-new <网址>`、`tab-select <编号>`、`tab-close <编号>` 管理标签页。结合退出码和 JSON 的 `isError` 判断失败。失败后先观察当前页面状态，再决定是否重试。

`close` 关闭自动化窗口，重开同名会话会复用浏览器资料。组合操作可用 `run-code --filename=<绝对路径>` 执行接收 `page` 的 Playwright 函数。命令细节用 `--no-json --help <命令>` 查看。

## 使用已经打开的 Edge 标签页

需要用户当前的登录态或现有标签时，在已安装 Playwright Extension 的 Edge 配置上运行 `node $edge -s=edge-existing attach --extension=msedge`。用户在浏览器授权页选中要操作的标签后，用同一会话的 `tab-list` 和 `snapshot` 确认目标。结束时运行 `node $edge -s=edge-existing detach`，标签页可以继续使用。
