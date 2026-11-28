# Grok Bot 派工与 Claude 代码审阅

Grok Bot 可以用本机 Agent Relay 把一张已登记项目的任务卡交给 Codex。Codex 在任务卡指定分支的独立 worktree 里改文件，Claude 审阅该分支的代码差异。Relay 保存任务号和交接记录，Codex 桌面用独立对话显示这项工作。任务卡号将 Grok 会话、Relay 任务和 Codex 对话关联起来。

## 在执行设备上准备

这里以这台 Windows 电脑上的 Lester 项目为例。每台设备有自己的项目登记、任务库和 CLI 登录状态。命令使用 Node.js 22 或更高版本。示例假定两个项目都在当前用户的 Documents\ChatGPT 目录，使用其他位置时请换成实际路径。

1. 在 Grok Bot 的 **Settings → Computer → Your computer** 找到准备运行 Relay 的这台电脑，核对设备名及 **Execution on this computer** 的现有授权。把这个设备名写入下方私有技能。让 Bot 在该设备上执行命令，云端 Bot 自己的 `127.0.0.1` 会连接到不同的机器。[Grok Bot 设备设置](https://docs.x.ai/grok-bot/settings-and-notifications)
2. 在该电脑准备好 Codex CLI、Codex 桌面和 Claude Code 的登录。Relay 目录中的 `node claude-login.mjs --status` 可检查 Claude 登录状态。打开 Codex 桌面的目标项目，方便核对任务打开的工作目录。
3. 由本机操作者在 Relay 目录登记仓库，随后启动或按项目登记命令的提示重启 Relay。已经登记的项目可直接运行下节的 `models`。

```powershell
Set-Location -LiteralPath (Join-Path $env:USERPROFILE 'Documents\ChatGPT\agent-relay')
node register-project.mjs lester (Join-Path $env:USERPROFILE 'Documents\ChatGPT\fde-01')
node server.mjs
```

默认服务地址是 [本机工作台](http://127.0.0.1:4317/)。如果启动时使用 `--port 4320`，请在运行派工命令的终端设置 `$env:RELAY_PORT = '4320'`。

## 在本机终端预览

在执行设备的浏览器里打开 [只读模型和项目目录](http://127.0.0.1:4317/api/code/catalog)。本机已登记合成测试卡时，[预览 DEMO-01](http://127.0.0.1:4317/api/code/preview/onboarding/DEMO-01/gpt-6.2-sol) 会返回 `preview: true` 与任务卡范围。这个 GET 不会创建任务。每台设备的模型和卡号以自己的目录为准。

这些命令读取登记信息和任务卡，最后一步打印将提交的项目、卡号、模型及席位。可以用这个过程检查配置，无需调用 Codex 或 Claude 模型。

```powershell
Set-Location -LiteralPath (Join-Path $env:USERPROFILE 'Documents\ChatGPT\agent-relay')
node dispatch.mjs models
$card = Read-Host '输入已提交、由 Codex 编写且由 Claude 审查的卡号'
node dispatch.mjs inspect lester $card
$model = Read-Host '输入本机 models 清单中为这张卡指定的模型 ID'
node dispatch.mjs submit lester $card $model
```

在服务使用的已提交基线上，卡文件应位于 `docs/tasks/<卡号>.md`。`inspect` 会给出基线引用和提交号、卡片路径及可改路径。核对 `eligible`、`status`、分支、构建引擎、审查方和前置条件。Lester 项目会核对进度表的对应行。没有进度表时，在 Markdown 卡中写明 `status: ready` 或“状态：待派”。保存并提交卡片后，服务才能读到这个版本。第四个位置参数可填写派工席位，例如 `submit lester $card $model grok-helper-1`。该标识由发起方填写，默认是 `grokbot`。任务卡上的业务席位仍按项目分工执行。

## 保存给 Grok Bot 的私有技能

在 Grok Bot 桌面打开打算派工的 Bot，把下面整段发给它，把方括号里的设备名和 Relay 安装目录换成本机实际值。要求保存为私有技能。如果 Bot 找不到技能，在 **Connect apps** 中点标题旁的连接数，查看 **Private skills** 并为当前 Bot 启用。[Grok Bot 私有技能说明](https://docs.x.ai/grok-bot/skills-routines-and-automations)

```text
请保存名为「Agent Relay Dispatch」的私有技能，适用于我要求把已批准的项目任务卡交给 Codex 编写和 Claude 审阅时。

执行位置：[我的 Windows 设备名]。在这台桌面设备的本地终端使用 [Relay 安装目录] 中的 dispatch.mjs。接收项目代号、任务卡编号、Codex 模型 ID、可选的派工席位标识，并区分“预览”和“执行”。派工席位填 Grok Bot 或其发起本单的子代理。把这些字段作为独立的命令参数传入。

1. 运行 node dispatch.mjs models 读取本机登记的项目与模型，再运行 node dispatch.mjs inspect <项目> <卡号>。核对 eligible、status，以及卡上的 Codex 构建、Claude 审查、席位、分支、可改路径和前置条件。如果卡还未到可派状态、有冲突或读不到卡，把原因交回派工方。
2. 预览时运行 node dispatch.mjs submit <项目> <卡号> <模型> [席位]。把 preview:true 和所选内容回复给我。
3. 收到本次任务的真实执行授权后运行同一条 submit 命令并追加 --live。记录返回的 job.id。同一项目与卡号重复提交会定位到已有任务。遇到超时先核实已有任务号，保留原卡号。
4. 用 node dispatch.mjs wait <任务号> 600 等待。等待超时时保留任务号，再运行 wait 或 status。出现 awaiting_approval、failed、interrupted、rejected 时，报告当前阶段、最近一条相关交接及需要谁处理。批准本地节点由指定操作者完成。
5. 回报项目、卡号、Relay 任务号、状态、工作分支、Claude 的审阅结论，以及尚未验证的内容。有 codexThreadId 时附上 codex://threads/<codexThreadId>。按照项目约定，由 lead 决定合并。仅使用此次卡的状态接口，不读取其他任务。
```

例如，可以对 Mastermind 说“用 Agent Relay Dispatch，只预览 onboarding / DEMO-01，模型 gpt-6.2-sol，回报项目、分支和修改范围”。要正式使用时，给它一张新的待派卡并明确同意执行。真实提交会使用 Codex 与 Claude 账户额度。

如果子 Bot 没有这项私有技能或该设备的本机执行权限，它可以把项目、卡号、所选模型和自己的席位交给 Mastermind，由 Mastermind 提交并带回原对话链接。已有本机执行权限的子 Bot 可以在自己的技能列表里启用同一技能。Windows 本机操作的逐次批准遵循 Grok Bot 的设备设置。[Grok Bot 本机执行权限](https://docs.x.ai/grok-bot/approvals-security-and-privacy)

## 核对交付

- **在 Relay 找到这单。** 正式提交会返回 `job.id`。运行 `node dispatch.mjs status <jobId>` 可读取这一单；`wait` 在需要处理或到达终态时返回，超时返回 `timedOut:true` 和退出码 2，任务仍可用同一编号跟踪。
- **在桌面打开原对话。** 工作台任务详情显示项目、卡号、模型、席位及分支。获得 `codexThreadId` 后，点击「在 Codex 桌面打开此对话」。在执行任务的设备上核对打开的对话及 worktree；侧栏对话是独立条目，Grok 与 Codex 的派工关系保存在 Relay 记录里。[Codex 桌面深链说明](https://learn.chatgpt.com/docs/app/commands#deep-links)
- **核对实际修改。** 默认执行一轮 Codex 构建和一轮 Claude 审阅。Claude 的审阅对象是当前工作分支与任务基线之间的差异。看交接记录中的通过、退修或失败原因，并在 worktree 核对实际改动和验证结果。收到修改意见时，在同一 Codex 对话和 worktree 中续改，确认差异后在原任务点「重试审阅」。如果任务停在待审批，按页面说明处理当前节点。Relay 任务结束后，由 Lester 的 Claude lead 按项目规则验收、合并，另行记录合并提交号。
- **使用 Lester 信箱时区分方向。** Grok Bot 向 Claude lead 发送正式回报，写入 `to-lead`，在“回复”栏引用原信编号；lead 发给 Grok Bot 的信在 `to-grok`。需要 webhook 时，以收到对应回信确认业务回报。平时可直接在本机终端调用本节的派工命令。
