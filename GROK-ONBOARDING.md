# 在合符 HEFU 中使用 Grok Bot 派工

Grok Bot 可以通过本机的合符工作台与 **Antigravity**、**Claude Code**、**Codex** 协同完成两类任务：

1. **直接协作任务（无需先建 Git 任务卡）**：Grok Bot 通过 `dispatch.mjs task` 把方案设计、调研草稿或审查任务交给本机 `antigravity`、`claude`、`codex` 或 `local-check`，完成后直接取回草稿与复审结论。
2. **仓库任务卡派工（独立 Git worktree 改代码 + 异构审阅）**：Grok Bot 通过 `dispatch.mjs submit` 把已提交的任务卡交给 **Antigravity** 或 **Codex** 在独立分支 worktree 中实现，再由另一模型（如 **Claude** 或 **Antigravity**）审阅真实 Git 差异。

合符在本机保存任务号、派工席位（默认 `grokbot`）和交接记录，遵循最小权限原则（只读取本单状态，不读取其他历史任务或信箱正文）。

## 在执行设备上准备

每台设备有自己的项目登记、任务库和 CLI 登录状态，需要 Node.js 22 或更高版本。

1. **绑定执行设备**：在 Grok Bot 的 **Settings → Computer → Your computer** 找到运行合符的这台电脑（macOS 或 Windows），确认设备名及 **Execution on this computer** 授权。云端 Bot 自己的 `127.0.0.1` 指向云端容器，必须指定在这台本机设备上执行命令。[Grok Bot 设备设置](https://docs.x.ai/grok-bot/settings-and-notifications)
2. **安装并登录本机 CLI**：
   - **Antigravity CLI (`agy`)**：在 macOS / Linux 执行 `curl -fsSL https://antigravity.google/cli/install.sh | bash`（或 `brew install --cask antigravity-cli`），首次在终端运行 `agy` 完成登录。
   - **Claude Code (`claude`)**：在合符项目目录运行 `node claude-login.mjs --status` 检查状态；若未登录，运行 `node claude-login.mjs`。
   - **Codex（可选）**：若需派发 Codex 任务卡，安装并登录 Codex 桌面与 CLI。
3. **启动合符（如需跑仓库任务卡，先登记项目）**：

```bash
cd /path/to/agent-relay
# 可选：登记需要 worktree 代码派工的本地 Git 仓库根目录
node register-project.mjs myproj /path/to/my-repo
node server.mjs
```

服务启动后，可在[任务工作台](http://127.0.0.1:4317/#jobs)查看派工进度。如果启动时使用 `--port 4320`，请在运行派工命令的终端设置 `RELAY_PORT=4320`。

## 从 Bot 对话验证设备连接

1. 在合符项目目录另开终端，运行 `node grok-contact.mjs new`，复制它打印的 nonce。若服务使用自定义数据目录，先将 `RELAY_DATA_DIR` 设为与服务相同的绝对路径。
2. 在 Grok Bot 对话里让 Bot 使用已绑定的这台电脑读取 `http://127.0.0.1:4317/contact/<nonce>`，把 `receipt` 字段的完整值回复到对话。将路径中的 `<nonce>` 换成上一步输出的值；端口换成实际服务端口。连通测试有效期为一小时。
3. 在刚才的终端运行 `node grok-contact.mjs confirm <nonce> <receipt>`，把两个占位符换成实际值。确认后，在[本机代理](http://127.0.0.1:4317/workbench#agents)点「重新检测」，查看「连通测试回执」的确认时间。也可以用 `node grok-contact.mjs status` 查看 `verifiedAt`。

同一页的「最近一次真实派工」显示 `grokbot` 席位创建的最近一项真实任务，点标题可查看交接过程。打开测试链接只会发出连通回执；提交演示任务也不会更新真实派工日期。

## 在本机终端验证

先查看本机已就绪的执行器、已登记项目与可用代码模型：

```bash
node dispatch.mjs agents
```

### 方式一：直接派发通用协作任务（无需建卡）

不带 `--live` 时只做本机参数与执行器可用性预览，不消耗模型额度；加上 `--live` 才正式执行：

```bash
# 1. 预览：Antigravity 起草、Claude 审阅
node dispatch.mjs task antigravity claude "缓存键与失效方案" "给出接口缓存键规范、TTL 与主动失效边界。"

# 2. 正式执行并等待完成（长文本可把第 4 个参数写成 - 并由 stdin 传入）
node dispatch.mjs task antigravity claude "缓存键与失效方案" "给出接口缓存键规范、TTL 与主动失效边界。" grokbot --live
node dispatch.mjs wait <返回的job.id> 600
```

### 方式二：按仓库任务卡在独立 Worktree 改代码

在已登记仓库的基准分支提交 `docs/tasks/<卡号>.md`，示例：

```markdown
# DEMO-01 补充健康检查接口
- builder: Antigravity
- reviewer: Claude
- branch: wp/DEMO-01-healthz
- allowed paths: src/**, test/**
- status: ready

实现 `/healthz` 路由并补充对应单元测试。
```

- `builder` 支持 `Antigravity`（或 `agy`）与 `Codex`。
- `reviewer` 支持 `Claude`、`Antigravity`、`Codex`，且必须与 `builder` 不同。
- Antigravity 任务卡可选模型：`antigravity`（默认模型，提交时可省略模型参数）、`antigravity-pro`、`antigravity-flash`。

```bash
node dispatch.mjs inspect myproj DEMO-01
node dispatch.mjs submit myproj DEMO-01 antigravity
node dispatch.mjs submit myproj DEMO-01 antigravity grokbot --live
node dispatch.mjs wait <返回的job.id> 600
```

## 保存给 Grok Bot 的私有技能

在 Grok Bot 桌面打开你的 Bot，将下面整段发给它（把方括号里的设备名和合符项目目录换成本机实际值），要求保存为私有技能。若子 Bot 找不到该技能，在 **Connect apps → Private skills** 中为该 Bot 启用。[Grok Bot 私有技能说明](https://docs.x.ai/grok-bot/skills-routines-and-automations)

```text
请保存名为「合符 HEFU 派工」的私有技能，适用于我要求你和本机 Antigravity、Claude 或 Codex 一起协作做任务或改代码时。

执行位置：[我的电脑设备名]。在这台设备的本地终端进入 [合符项目目录] 调用 dispatch.mjs。派工席位默认填 grokbot（或当前子代理名），严格区分“预览”和“真实执行（--live）”，仅读取本次任务自己的状态接口，不读取其他任务。

1. 先运行 node dispatch.mjs agents 查看本机可用的执行器（如 antigravity、claude、codex、local-check）以及已登记的代码项目和模型。如果目标执行器不可用或待登录，直接说明原因及修复命令。
2. 若是一般协作任务（方案起草、分析、代码片段推演，未指定仓库任务卡）：
   - 预览：运行 node dispatch.mjs task <builder> <reviewer> <标题> <说明> [席位]（多行说明可将第 4 个参数设为 - 并用标准输入传入；默认推荐 antigravity 搭配 claude）。把 preview:true 和所选配置回复给我。
   - 收到明确执行授权后：在同一命令末尾追加 --live 提交，记录返回的 job.id。
3. 若是已登记仓库的任务卡代码派工：
   - 运行 node dispatch.mjs inspect <项目> <卡号> 核对 eligible、status、builder、reviewer、branch 和 allowedPaths。
   - 预览：运行 node dispatch.mjs submit <项目> <卡号> [模型] [席位]（Antigravity 构建卡默认模型为 antigravity，也可指定 antigravity-pro / antigravity-flash；Codex 卡使用 models 清单中的模型）。
   - 收到明确执行授权后：追加 --live 提交并记录 job.id。重复提交同一卡号会定位到已有任务。
4. 用 node dispatch.mjs wait <job.id> 600 等待结果；若超时（退出码 2，timedOut:true），保留同一 job.id 继续 wait 或 status。若停在 awaiting_approval、failed、interrupted、rejected，汇报当前阶段与原因。
5. 完成后向我汇报：合符任务号、执行角色（builder → reviewer）、最终状态、构建产出摘要、审阅结论及未验证项；若是代码任务卡，同时附上工作分支（有 codexThreadId 时附上 codex://threads/<codexThreadId>）。
```

## 核对交付

- **在工作台查看全流程**：打开[协作视图](http://127.0.0.1:4317/#collaboration)，选择对应任务即可看到 `grokbot → antigravity → claude` 的交接时间线、草稿全文或代码复审报告。
- **核对 Worktree 改动**：代码任务卡的所有修改保留在 `data/worktrees/<项目>/<卡号>` 的独立分支中，不会自动污染主仓库或推送远端；收到退修意见后可在该 worktree 续改并在工作台点击「重试审阅」。
