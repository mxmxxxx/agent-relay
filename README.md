# Agent Relay 本机调度台

每台设备运行自己的服务、任务库和浏览器面板。程序只监听 127.0.0.1。任务交接直接触发下一步，浏览器使用 Server-Sent Events 接收进度。任务与回执保存在本机。

## 启动与迁移

1. 在装有 Node.js 22 或更高版本的设备解压整个发行包。
2. 在解压目录执行 `node server.mjs`，Windows 也可以双击 `start.cmd`。打开 [本机调度台](http://127.0.0.1:4317/)。
3. 点「一键演示」体验起草、审阅、退回、修订和人工验收。两个本机子进程使用模板和规则，不消耗模型额度。
4. 点「新建任务」选择演示或真实执行器，设置是否需要审批。选择交接前审批时，系统先保存草稿，批准后才把它交给审阅者；选择最终验收时，审阅完成后等待决定。关闭审批时普通交接可自行完成。
5. 按 Ctrl+C 停止前台服务。使用 `node server.mjs --port 4320 --data-dir ./my-data` 可更换端口和存储位置。每个数据目录同一时刻只允许运行一个服务进程。

在另一台 Windows、macOS 或 Linux 设备上可使用同一个源码发行包，各自运行上述命令。包中不带任务、信件、账号或密钥。各设备分别进行 CLI 登录，按需指定本机信箱。每个实例独立派工；如果两台机器各自观察同一共享信箱，只在其中一台启用 Grok webhook，避免两台各自投递一遍。回环端口适用于本机，不提供局域网远程访问。

## 真实执行与权限

需要 Grok Bot 直接向 Antigravity / Claude 派发协作任务，或按任务卡在独立 Git worktree 改代码并异构审阅时，使用 [Grok Bot 协作与代码派工](GROK-ONBOARDING.md)。

- **Codex CLI** 支持起草或审阅（只读沙箱），也支持在独立 worktree 中改代码。**Claude Code** 支持起草、文本审阅和 Git 差异审阅，使用禁工具文本模式。各设备分别安装并登录所选 CLI。若自动发现失败，可在启动环境中用 `RELAY_CODEX_PATH` 或 `RELAY_CLAUDE_PATH` 指定原生命令的绝对路径。
- Claude 显示「待登录」时，在调度台项目目录打开终端运行 `node claude-login.mjs`。也可以用 `node claude-login.mjs --status` 单独核对状态。若任务已在审阅阶段暂停，完成登录后选中原任务并点「重试审阅」。系统会重新检查登录状态，将原草稿交给 Claude，沿用已经完成的起草结果。
- 真实任务会把这次的简报、上一稿和需要的反馈发给所选服务，并使用相应账号的额度。起草和审阅选择不同执行器。本机结构检查只核对长度及 Markdown 围栏，不等同于另一模型的质量审查。内置任务产生文字成果；发布、提交、合并和改写业务仓库由既有项目流程负责。
- **Antigravity** 可以通过独立的 `agy` CLI 承担通用起草、文本/差异审阅（`--mode plan --sandbox`），以及任务卡独立 worktree 代码构建（`--mode auto` 或 `accept-edits` 配合 `--sandbox`）。可用 `RELAY_ANTIGRAVITY_PATH` 指定可执行文件。若设备只装了桌面端或 IDE，先安装并登录 `agy` CLI。[Antigravity 官方无界面用法](https://antigravity.google/docs/cli/headless/)
- **Grok Bot** 可通过 `dispatch.mjs` 向本机发起通用协作任务或仓库任务卡，也可使用下文的异步信箱 routine 接口。
- 凡需人工选择，操作台会显示本地任务的审批节点。第三方自身的提权、付款或账户确认仍在原应用完成。本地验收不会批准原厂动作。
- 最多同时执行两项任务，每项默认最多返工两次。API 可设 `maxRevisions: 0` 将外部调用限制为一次起草和一次审阅。进程重启时，未完成的执行会标记中断，手动重试从未完成的阶段继续；等待人工决定的任务保留原状态。对于超时或断线产生的不确定结果，先查看供应商记录，再决定是否重试。
- `node server.mjs --demo-only` 关闭真实模型执行和对外 webhook，仍可使用本地演示与只读信箱面板。

## 观察 Lester 信箱

启动时可用 `--mailbox "你的项目/docs/mailbox"` 或 `RELAY_MAILBOX` 指定含 `to-lead` 和 `to-grok` 的本机目录。当前设备上若工具和 `fde-01` 同级，会自动找到该信箱。没有配置时，任务调度仍可独立运行。

操作台使用文件系统事件侦听信头，并每 15 秒补查一次，以处理监听中断或目录稍后出现的情况。信箱页面显示方向、编号、类型、回复关系及标题。观察器不写项目仓库、不提交 Git，正式派工和 lead 的权限仍由项目规则管理。

## 连接 Grok Bot

1. 在 **Grok Bot 桌面应用**为要接单的 Bot 建立 routine，并给此 routine 添加 webhook 触发器。约定它读取指定信件，完成后按既有格式在 `to-lead` 写回，回复栏填写原信编号。用这个 Bot 的正常权限和批准政策处理本地操作。
2. 在此设备的启动环境设置 `RELAY_NOTIFY_GROK=1`、`GROK_BOT_WEBHOOK_URL` 和 `GROK_BOT_WEBHOOK_KEY`。URL 和 key 来自该 routine，请保留在本机。重新启动服务。
3. 首次扫描只建立基线。之后出现的、需要答复的 `to-grok` 正式新信会触发一次 POST。请求带 Bearer key，只传事件名、信号编号和工作包编号。正文、客户单据、报价和仓库路径不会随请求发送。
4. HTTP 200 在面板标为已受理。观察到 `to-lead` 中回复栏精确对应原编号的正式信件，才标为已回报。遇到超时或未知结果不会自动重发。此路径依赖你自己的 routine 和凭据；可先在测试信箱验收。

[Grok Bot 官方 routine 说明](https://docs.x.ai/grok-bot/skills-routines-and-automations)

## 本地接口和测试

`GET /api/state` 获取当前实例完整快照。`GET /api/events` 返回持续的 SSE；每次变更和重连都发送最新快照。写接口使用同源 JSON 并带 `X-Relay-Action: 1`。

| 接口 | 用途 |
| --- | --- |
| `GET /api/agents` | 返回本机执行器可用状态（不含历史任务与信件），供 `dispatch.mjs` 最小权限探测。 |
| `GET /api/jobs/<id>` | 按任务 ID 查询单个通用任务或代码任务状态。 |
| `POST /api/jobs` | 提交 title、brief、mode、builder、reviewer、approval。可选 seat、approvalAt、maxRevisions、UUID 格式的 requestId。创建真实任务需显式 liveConsent。 |
| `POST /api/jobs/<id>/decision` | 用 approve 或 reject 处理一个待决节点。 |
| `POST /api/jobs/<id>/retry` | 在核实上一次执行后，显式重试失败或中断的阶段。真实任务需再次带 liveConsent。 |

在发行目录执行 `node --test`。测试会在系统临时目录创建独立实例，覆盖持久化、断线恢复、收件去重、审批拦截、本机执行器及 HTTP/SSE，不调用在线模型。
