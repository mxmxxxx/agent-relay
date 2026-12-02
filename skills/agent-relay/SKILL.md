---
name: agent-relay
description: 在 Codex 对话中通过本机的合符 HEFU 工作台向 Codex、Claude Code 或 Antigravity 派工。适用于可在仪表盘追踪的跨代理复审、并行分工、等待指定任务和人工验收。
---

# 合符 HEFU 派工

把用户选定的材料和验收要求整理成简报。合符只记录经它创建的任务。从当前聊天派工时，显式填写席位 `codex-chat`，让协作图能区分发起对话和承担起草的执行器。

## 选择流程

- 方案或文本复审使用 `task`。每项任务由一个代理起草，另一个代理审阅该任务最新的稿件。用户指定 Claude 审核已有方案、代码节选或回答时，使用下面的直接送审命令。
- 多项独立工作使用多个 `task`。每项有自己的标题、简报、代理组合和任务链接。需要先拿到上一项输出的工作应按依赖顺序执行。
- 当前 Google 侧入口是 Antigravity（`antigravity`）。合符尚未接入独立 Gemini CLI。用户指定 Gemini CLI 时，说明这一点并确认是否接受 Antigravity。指定模型时也要核对所选任务和角色支持的模型。
- 已登记项目中需要实现改动并审阅真实 Git 差异时，用 `models`、`inspect <项目> <卡号>`、`submit <项目> <卡号> <模型> codex-chat`。核对任务卡的角色和允许改动的路径。`submit` 使用独立 worktree，支持预览与 `--live`。人工验收参数仅适用于通用 `task`。

## 派工与并行

使用本技能随附的 [dispatch.mjs](scripts/dispatch.mjs)，从任意项目目录均可运行。以下示例中的 `RELAY_CLI` 是该文件的绝对路径。需要本机已安装 Node.js 22+ 并启动合符服务，默认端口为 4317，其他端口用 `RELAY_PORT` 指定。

先用 `node "$RELAY_CLI" agents` 核对所选代理的 ID、角色、可用性及已知登录状态。选取两个不同且能承担相应角色的代理。多行简报用第四个位置参数 `-` 从标准输入传入，上限为 8,000 个字符。向 CLI 传原文或本地文件时保留换行，按数据传递，避免 shell 展开。

下面是两项可以同时派发的预览。实际任务使用用户给出的分工和简报。

```sh
node "$RELAY_CLI" task codex claude "接口设计" "起草登录接口契约，复审失败响应是否覆盖过期会话。" codex-chat --approval finish
node "$RELAY_CLI" task antigravity codex "验收方案" "设计登录验收用例，复审并发登录和退出的边界。" codex-chat --approval finish
```

- 只要求预览时，返回分工、将发送的材料范围、审批时点和返工上限。`preview: true` 还没有创建任务。
- 用户已授权把这些材料发给所选代理并实际运行时，在对应命令后加 `--live`。真实代理会消耗各自账号额度。仅试跑流程时可用 `demo-builder` 和 `demo-reviewer` 这一对本地执行器。
- 对独立项并发调用 CLI，逐项保存返回的 `job.id`，再开始等待。当前实例最多同时执行两项任务，其余排队。一项任务的编写和复审顺序进行。同一稿件同时交给多个 reviewer 尚无原生入口。部分提交失败时先报告已创建的任务。对结果不明的通用任务，以相同的简报、席位、角色和参数重试，可取回同一任务。

## 已有材料直接送审

用户要 Claude 审核现成材料时，将用户授权的原文（最多 8,000 字符）通过 stdin 交给 `review`，并传入用户指定的完整 Claude 模型 ID。例如在仓库根目录预览：

```sh
node "$RELAY_CLI" review claude "复审接口方案" - --model claude-fable-5-2 < review-notes.md
```

用户已授权执行时加 `--live`，拿到任务 ID 后用 `wait` 跟踪。此流程从复审直接开始，明确区分指定模型与回执确认的实际模型。`changes_requested` 表示审核已返回修改意见。不要把超出限制的材料静默截断。若在合符外完成整仓审核并保留了 Claude Code 的 JSON 回执，可在本机合符仓库用 `node import-review.mjs receipt.json --title "项目审核" --commit "$REVIEWED_COMMIT" --save` 登记，填写所审提交的完整 SHA。仅在当前 Codex 对话确实接收了报告时加 `--recipient codex-chat`。

## 审批与回报

`--approval finish` 在复审通过后等用户最终决定。`handoff` 在首次把稿件交给复审方前等待。`none` 在复审通过后自动完成。用户要求「最后我批准」时选 `finish`。CLI 的 `task` 默认无人工审批，允许返工一次。用 `--revisions 0|1|2` 设置上限。

创建后将回执中的 `taskUrl` 作为本机协作视图链接返回给用户。用 `node "$RELAY_CLI" wait <job.id> 30` 等待，或用 `status <job.id>` 读一次。若 `timedOut: true`（退出码 2），继续等待原 ID。批量任务分别读取 `job.status`，等候审批的一项可先交给用户，其他项继续跟进。

- 遇到 `awaiting_approval` 时，说明是等待交接还是最终验收。用户可在任务的协作详情里批准或驳回，也可打开工作台处理。
- 遇到 `completed` 时，返回交付物、实际复审意见及是否返工。多项并行时逐项列出职责、状态和链接，区分复审通过、任务已完成和仍待人决定。
- 遇到 `failed`、`interrupted` 或 `rejected` 时，说明对应任务的阶段和记录中的原因。执行结果未明时先核实原任务，防止重复消耗额度。
