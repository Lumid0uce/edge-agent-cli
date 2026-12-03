# Edge Agent CLI

给 Agent 操作 Microsoft Edge 的命令行入口。默认启动独立的可见 Edge 窗口，使用名为 `edge` 的持久会话，并把结果以 JSON 写入标准输出。会话跨命令保留，关闭后以同名会话重开会复用浏览器资料。[微软 Playwright CLI](https://github.com/microsoft/playwright-cli)

## 在 Windows 上运行

需要 Node.js 20+ 和 Microsoft Edge。在项目根目录执行以下命令。

```powershell
npm.cmd ci
$edge = (Resolve-Path ./edge-agent.cjs).Path
node $edge open 'https://example.com/'
node $edge snapshot
node $edge find 'Example Domain' --max-results=3
```

命令返回的 `snapshot` 是 JSON 数组。节点可包含 `role`、`name`、`ref` 和 `children`。用实际读到的引用替换下面示例中的 `e4` 和 `e7`。页面跳转、内容变化或切换标签页后，重新获取快照。

```powershell
node $edge click e4
node $edge snapshot
node $edge fill e7 '中文内容'
node $edge press Enter
node $edge snapshot
```

## 作为 DSH Skill 使用

把项目根目录作为 DSH 工作区。下面的 Skill 会出现在目录中，可以使用「用 `edge-agent` 打开这个网页，读取页面标题」来调用。[edge-agent Skill](.agents/skills/edge-agent/SKILL.md)

需要跨工作区使用时，在项目根目录执行下面的 PowerShell。命令会把 Skill 安装到当前用户的 DSH 配置目录，并记录本机 CLI 入口。若移动项目目录，重新执行这段命令更新路径。

```powershell
$edge = (Resolve-Path ./edge-agent.cjs).Path
$dshRoot = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }
$skillDir = Join-Path $dshRoot 'skills/edge-agent'
New-Item -ItemType Directory -Path $skillDir -Force | Out-Null
Set-Content -LiteralPath (Join-Path $skillDir 'cli-path.txt') -Value $edge -Encoding utf8
Copy-Item -LiteralPath .agents/skills/edge-agent/SKILL.md -Destination $skillDir
```

## 常用命令

- `open [网址]` 启动浏览器，可以在窗口内手动登录。已有会话用 `goto <网址>` 继续导航。再次 `open` 会重启同名会话。
- `tab-new [网址]` 开新标签，`tab-list` 查看标签，`tab-select <编号>` 切换，`tab-close <编号>` 关闭。编号从 `0` 开始。
- `-s=work` 指定会话和独立浏览器资料。例如 `node $edge -s=work snapshot`。
- `run-code --filename=<绝对路径>` 执行一个接收 `page` 参数的 Playwright 函数。传入本地文件时使用绝对路径。
- `list` 查看会话，`close` 关闭当前会话，`--no-json --help <命令>` 查看文本帮助。命令失败时检查退出码与 JSON 中的 `isError`。

## 操作已经打开的 Edge 标签

在日常使用的 Edge 配置中安装 Playwright Extension，再用另一个会话名连接。在浏览器的授权页选中要交给 Agent 的标签。`detach` 会断开连接并保留标签。[微软安装文档](https://github.com/microsoft/playwright/tree/main/packages/extension#readme) · [扩展商店](https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm)

```powershell
node $edge -s=edge-existing attach --extension=msedge
node $edge -s=edge-existing tab-list
node $edge -s=edge-existing snapshot
node $edge -s=edge-existing detach
```

## 验证

在项目目录运行 `node .playwright/verify-edge.cjs`，用本机 Edge 和临时会话检查表单、标签页、JSON 输出及站点数据持久化。
