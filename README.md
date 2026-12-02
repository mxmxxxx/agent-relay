# <img src="public/brand/hefu-mark.svg" width="40" height="40" alt=""> 合符 HEFU

合符是一个在本机运行的多代理协作工作台。把简报交给一个代理起草，再让另一个代理复审。工作台会留下草稿、修改意见和审批记录，你可以沿着协作图看清每次交接。

“合符”取自《孟子·离娄下》的“若合符节”。[查看原文](https://ctext.org/mengzi/li-lou-ii/ens)

![演示任务的协作详情。左边的圆形代理节点显示交接和退修方向，右边列出草稿与实际复审意见。](docs/images/collaboration.png)

## 从一个本地演示开始

需要 **Node.js 22 或更高版本**。项目使用 Node.js 内置模块，下载源码后即可启动。

```sh
git clone https://github.com/mxmxxxx/agent-relay.git
cd agent-relay
npm start
```

也可以从 GitHub 下载 ZIP，解压后在项目目录运行 `node server.mjs`。Windows 用户可双击 `start.cmd`。终端保持运行后，可打开[合符首页](http://127.0.0.1:4317/)，也可以直接进入[任务工作台](http://127.0.0.1:4317/workbench#jobs)。

1. 在工作台点「运行演示」。两个本机执行器会为登录功能编写验收清单、退回一次并修订。全程无需模型账号，也不消耗额度。
2. 打开[协作视图](http://127.0.0.1:4317/workbench#collaboration)，点进「验收清单接力演示」。圆形节点表示参与者，箭头标出交接和退修方向。点一个节点即可只读它发出或收到的内容，点「全部记录」恢复。勾选「显示调度事件」还可查看启动、审批等记录。这一页的地址可以收藏，稍后在同一个本机工作区打开。
3. 任务进入「待本地验收」后，在协作详情点击「批准验收」。工作台会把这项任务标为「已完成」，刷新页面仍可查看记录。

## 从 Codex 对话派工

[合符派工技能](skills/agent-relay/SKILL.md)可以从其他项目的 Codex 对话调用本机工作台。服务启动后，将整个 `skills/agent-relay` 目录安装到个人技能目录。在 macOS 或 Linux 上，也可以从仓库根目录链接它，以便随仓库更新。

```sh
mkdir -p "$HOME/.agents/skills"
ln -s "$PWD/skills/agent-relay" "$HOME/.agents/skills/agent-relay"
```

可以在 Codex 新对话中这样派工。

> $agent-relay 把接口方案交给 Codex 起草、Claude 复审，同时让 Antigravity 起草验收用例、Codex 复审。先给我预览，两项都由我最终批准。

确认执行后，每项任务都有独立的协作视图链接。一个合符实例最多同时执行两项任务，每项任务内部依次起草、复审。

### 把已有材料直接交给 Claude

在工作台点「新建任务」，将「任务类型」切换为「已有原稿，请 Claude 审核」。粘贴原稿、填写模型 ID，确认用量提示后即可送审。协作图会显示本机工作台把原稿交给 Claude，以及 Claude 返回的意见。

从项目目录运行下面的命令，可预览将由哪位代理、哪个模型审核。将 `review-notes.md` 换成你选定的 UTF-8 文本文件，最多 8,000 个字符。确认材料后，在同一命令中加上 `--live` 就会创建真实任务，使用本机 Claude 账户额度。

```sh
node dispatch.mjs review claude "复审接口方案" - --model claude-fable-5-2 < review-notes.md
```

命令返回本机任务链接。工作台记录原稿、指定模型、Claude 回执报告的实际模型与审核意见。Claude 建议修改时，任务会停在「建议修改」，你可以调整原稿后再次送审。

### 登记已在 Claude Code 中完成的项目审核

整仓审核也可以先在 Claude Code 中完成，保留 `--output-format json` 的成功回执。用下面的命令预览回执，确认后加 `--save`。将 `REVIEWED_COMMIT` 设为**被审核版本**的完整 Git 提交 SHA。

```sh
node import-review.mjs receipt.json --title "项目审核" --commit "$REVIEWED_COMMIT"
```

协作图默认显示 Claude Code 将回执交给本机合符。如果明确知道哪位代理接收了报告，可加 `--recipient codex-chat` 或其他席位标识。合符保存标题、报告、模型、提交、来源标识和接收席位。按相同参数重复登记会返回原记录，登记过程不调用模型。

## 接入你自己的 agent

安装并登录所需的 CLI 后，打开[本机代理](http://127.0.0.1:4317/workbench#agents)，点「重新检测」。这里会显示本次检测到的 CLI、可读取的登录状态、Grok Bot 的连通测试回执、最近一次以 `grokbot` 席位提交的真实任务，以及正在编写或复审的任务。点任务名称可进入该次协作。仅在切换启动模式时需要重启，例如从 `--demo-only` 切换到真实调用。

也可以在项目目录运行下面的命令查看最近一次检测结果。

```sh
node dispatch.mjs agents
```

| 想让谁参与 | 在合符中可以做什么 |
| --- | --- |
| Codex CLI、Antigravity CLI（`agy`） | 起草或审阅文本，也可按任务卡在独立 Git worktree 中实现改动或审阅差异。 |
| Claude Code（`claude`） | 起草文本、审阅草稿或代码差异。 |
| 本机结构检查（`local-check`） | 只用一个模型时可选作复审方，检查文本长度和 Markdown 围栏。 |
| Grok Bot | 从已绑定的电脑通过 CLI 派工，或通过可选的信箱 webhook 接单。 |

在工作台点「新建任务」，写明交付要求，选择「真实调用」，再选择不同的起草方与复审方。例如，让 Antigravity 起草一个缓存失效方案，再让 Claude Code 检查并发写入时会不会读到旧值。勾选「由我在本地审批」，可以在草稿发给复审方之前，或在复审结束时决定是否继续。确认提交后，所选服务会收到本次简报和执行所需的稿件、反馈，并使用对应账号的额度。

想从 Grok Bot 派工，或让 agent 在仓库里实际改代码？[Grok Bot 协作与代码派工指南](GROK-ONBOARDING.md)包含项目登记、任务卡示例和预览命令。

## 查看账号用量

在[用量页](http://127.0.0.1:4317/workbench#usage)点开软件卡片查看明细。ChatGPT 卡显示本机 Codex 记录中的额度窗口，Claude Code 卡可显示本机 token 用量，Grok Bot 卡可显示已同步的用户消息数，Antigravity 卡统计近期活跃的会话。macOS 上，Claude 和 Grok Bot 还能读取桌面应用最近采样账号的剩余额度。重置时间取决于来源提供的时间戳。Cue 和 Muse 当前仅有卡片，尚无可读的用量指标。

## 本机运行与排查

| 遇到的情况 | 操作 |
| --- | --- |
| 只想体验演示 | 运行 `npm start -- --demo-only`。此模式仅执行本地演示，并关闭对外 webhook。 |
| 默认端口已占用，或需要并行开一个工作区 | 运行 `node server.mjs --port 4320 --data-dir ./my-data`，然后打开[新工作区](http://127.0.0.1:4320/workbench#jobs)。CLI 派工时在该终端将 `RELAY_PORT` 也设为 `4320`。 |
| 已安装的 CLI 在列表中不可用 | 查看「代理状态」给出的原因。若无法定位可执行文件，启动前设置 `RELAY_CODEX_PATH`、`RELAY_CLAUDE_PATH` 或 `RELAY_ANTIGRAVITY_PATH` 为对应原生 CLI 的绝对路径。Antigravity 需要独立的 `agy` 命令。 |
| Claude 提示待登录 | 在项目目录执行 `node claude-login.mjs`。用 `node claude-login.mjs --status` 核对后，到「本机代理」点「重新检测」，再从原任务重试审阅，沿用已有草稿。 |
| 想停机或换设备 | 在服务终端按 Ctrl+C。同一目录重启会恢复任务记录和待审批项。进行中的任务会标为中断，可以从未完成阶段手动重试。 |

合符仅监听 `127.0.0.1`，默认把任务和回执保存在项目的 `data/`。每个数据目录同一时间只能运行一个实例。其他 Windows、macOS 或 Linux 设备可以各自启动本地工作区，分别登录所需的 CLI。多个实例观察同一共享信箱时，只在一个实例启用 Grok webhook，可避免重复投递。

一个实例最多同时执行两项任务。工作台创建的通用任务默认最多返工两次，CLI 的 `dispatch.mjs task` 默认最多返工一次。需要将一次执行限制为一轮起草和审阅时，可通过 API 设置 `maxRevisions: 0` 或在 CLI 指定 `--revisions 0`。若中断前的外部调用可能已经完成，可先核对供应商记录再重试。第三方提权、付款或账号确认仍在对应应用处理。代码任务保留独立工作分支，后续提交、合并和发布沿用项目流程。

## 可选的项目共享信箱

启动时可用 `--mailbox "你的项目/docs/mailbox"` 或 `RELAY_MAILBOX` 指定含 `to-lead` 和 `to-grok` 的本机目录。当前设备上若工具和 `fde-01` 同级，会自动找到该信箱。没有配置时，任务调度仍可独立运行。

操作台使用文件系统事件侦听信头，并每 15 秒补查一次，以处理监听中断或目录稍后出现的情况。信箱页面显示方向、编号、类型、回复关系及标题。观察器不写项目仓库、不提交 Git，正式派工和 lead 的权限仍由项目规则管理。

## 连接 Grok Bot

首次绑定后可从 Bot 对话验证设备连接。在项目目录运行 `node grok-contact.mjs new`，让 Bot 在绑定设备打开 `http://127.0.0.1:4317/contact/<nonce>`，把返回的 `receipt` 回复到对话。将该值交给 `node grok-contact.mjs confirm <nonce> <receipt>`，然后在[本机代理](http://127.0.0.1:4317/workbench#agents)点「重新检测」查看确认时间。[Grok Bot 派工指南](GROK-ONBOARDING.md#从-bot-对话验证设备连接)

需要用共享信箱主动唤醒 Bot 时，可另行配置 webhook。

1. 在 **Grok Bot 桌面应用**为要接单的 Bot 建立 routine，并给此 routine 添加 webhook 触发器。约定它读取指定信件，完成后按既有格式在 `to-lead` 写回，回复栏填写原信编号。用这个 Bot 的正常权限和批准政策处理本地操作。
2. 在此设备的启动环境设置 `RELAY_NOTIFY_GROK=1`、`GROK_BOT_WEBHOOK_URL` 和 `GROK_BOT_WEBHOOK_KEY`。URL 和 key 来自该 routine，请保留在本机。重新启动服务。
3. 首次扫描只建立基线。之后出现的、需要答复的 `to-grok` 正式新信会触发一次 POST。请求带 Bearer key，只传事件名、信号编号和工作包编号。正文、客户单据、报价和仓库路径不会随请求发送。
4. HTTP 200 在面板标为已受理。观察到 `to-lead` 中回复栏精确对应原编号的正式信件，才标为已回报。遇到超时或未知结果不会自动重发。此路径依赖你自己的 routine 和凭据；可先在测试信箱验收。

[Grok Bot 官方 routine 说明](https://docs.x.ai/grok-bot/skills-routines-and-automations)

## 本地接口

`GET /api/state` 获取当前实例完整快照。`GET /api/events` 返回持续的 SSE。慢连接恢复写入时直接获取最新快照，其中包含完整任务记录。快照与写任务回执带有实例标识 `instanceId` 和单调递增的状态版本 `revision`。工作台按版本应用更新，实时连接中断时每三秒查询一次快照。写接口使用同源 JSON 并带 `X-Relay-Action: 1`。

| 接口 | 用途 |
| --- | --- |
| `GET /api/agents` | 返回本机执行器可用状态（不含历史任务与信件），供 `dispatch.mjs` 最小权限探测。 |
| `POST /api/agents/refresh` | 重新探测 CLI 和可读取的登录状态，返回代理清单与检测时间，并通知工作台。 |
| `GET /api/jobs/<id>` | 按任务 ID 查询单个通用任务或代码任务状态。 |
| `POST /api/reviews` | 将指定的原稿直接交给 Claude 审核。传入 title、draft、reviewer、model 及明确的 liveConsent，可使用 requestId 幂等重发。 |
| `POST /api/reviews/import` | 登记已完成的 Claude 回执。CLI 在本机提取审核正文、模型、版本及来源摘要。可选 `recipient` 指定接收席位，默认由本机合符接收。 |
| `POST /api/jobs` | 提交 title、brief、mode、builder、reviewer、approval。可选 seat、approvalAt、maxRevisions、UUID 格式的 requestId。创建真实任务需显式 liveConsent。 |
| `POST /api/jobs/<id>/decision` | 用 approve 或 reject 处理一个待决节点。 |
| `POST /api/jobs/<id>/retry` | 在核实上一次执行后，显式重试失败或中断的阶段。真实任务需再次带 liveConsent。 |

## 参与开发

工作台使用原生 HTML、CSS 和 JavaScript。修改 `public/` 后刷新浏览器即可预览。服务端入口在 `server.mjs`，任务状态和交接流程在 `engine.mjs`，本机执行器在 `adapters.mjs`，软件用量采集在 `usage.mjs`。修改服务端文件后重启进程。

可在仓库根目录运行完整测试。

```sh
npm test
```

测试使用临时工作目录和本地执行器，覆盖任务持久化、重试、信箱、审批、代码任务和 HTTP/SSE。提交 issue 时请附上 Node.js 版本、操作系统和用演示任务可复现的步骤。提交界面改动时可附上演示截图。

## 许可证

项目代码（包括配套的 Codex 技能）采用 [Apache License 2.0](LICENSE)。仪表盘使用的软件图标归各自权利人所有，来源见[第三方素材说明](THIRD_PARTY_NOTICES.md)。
