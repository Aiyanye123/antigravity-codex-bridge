# antigravity-codex-bridge

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

antigravity-codex-bridge 在 Windows、macOS 和 Linux 本机连接 Antigravity CLI 与 Codex，由 Gemini 协调并验收，Codex 在你的项目里执行任务。

- Gemini 整理需求、派发任务、后台等待结果，并按验收条件跟进遗漏。默认接收结果摘要，节省对话上下文，需要时再取完整回复。
- 查一处配置、对比两份短文件之类的只读任务，Gemini 可以交给 Antigravity 自己的 `agydex-local` 子代理，不用开 Codex 会话。源码修改、构建测试和大范围排查继续由 Codex 处理。
- 可以在默认会话或多个并行会话中新建、绑定 Codex 会话。不同任务可放在各自的独立 Git 工作树（独立目录）中并行推进。
- Gemini 可用 Antigravity 原生终端查找证据、执行已获授权的日常 Git 操作。源码修改、代码审阅、构建测试和长材料交给 Codex。
- 桥接在本机运行，无需常驻服务。绑定和任务记录保存在本地 SQLite，已完结任务的完整回复保留 30 天后自动清理。

## 安装

先在同一台电脑上准备以下工具，并在 Antigravity 和 Codex 中分别完成登录。

| 需要什么 | 如何获取 |
| --- | --- |
| Node.js 22.13 或更新版本，推荐 24 LTS | [Node.js 下载](https://nodejs.org/en/download) |
| Antigravity CLI，推荐 1.5.13 或更新版本 | [Google Antigravity 安装指南](https://antigravity.google/docs/cli/tutorial) |
| 支持 `app-server` 和 `queue` 的原生 Codex CLI | [OpenAI 的 Codex CLI 安装指南](https://learn.chatgpt.com/docs/cli) |
| Codex App 模式需安装带 Codex 的 ChatGPT 应用。Linux 版处于预览阶段，桥接使用 `xdg-open` 打开链接。 | [Windows](https://learn.chatgpt.com/docs/windows/windows-app) · [macOS](https://learn.chatgpt.com/docs/app) · [Linux](https://learn.chatgpt.com/docs/linux/linux-app) |
| PowerShell 7，仅在 Windows 使用 `Install.ps1` 入口时需要 | [Microsoft 安装指南](https://learn.microsoft.com/powershell/scripting/install/installing-powershell-on-windows) |
| Git，用于创建工作树 | [Git 下载](https://git-scm.com/downloads) |

在新终端确认以下命令可用。`queue` 帮助应显示 `--thread` 和 `--message`。Codex CLI 模式使用 Codex CLI 0.171.0 的 app-server 协议。Windows 上用 `Get-Command codex.exe` 确认可找到原生可执行文件。

```text
node --version
agy --version
codex queue --help
codex app-server --help
```

### 手动安装

在 GitHub 点 **Code → Download ZIP**，解压到一个会长期保留的目录。也可以用 Git 克隆仓库。

```sh
git clone https://github.com/Aiyanye123/antigravity-codex-bridge.git
cd antigravity-codex-bridge
```

从桥接目录为当前用户执行安装。仓库已包含运行文件。

```text
node install.mjs --global
```

Windows 上也可以继续使用 PowerShell 7 入口。

```powershell
.\Install.ps1 -Global
```

如果只想在一个项目配置桥接，从桥接目录运行 `node install.mjs --workspace <路径>` 或 `.\Install.ps1 -Workspace <路径>`。

在交互终端中省略 `--target`（PowerShell 为 `-Target`）时，先选择 Antigravity、OpenCode 或两者。当前作用域已配置的宿主会标记为 `(current)` 并预选。首次安装预选 PATH 中可找到的宿主，都找不到时预选 Antigravity。用 ↑/↓、j/k 或 Tab 移动，空格切换勾选，也可按 1 或 2 直接切换。至少选一项，按回车确认。行输入模式可输入 `1`、`2`、`1,2`、`1 2` 或 `all`，直接回车保留预选。

省略模式参数时，接着用上下方向键选择 Codex App 或 CLI 模式，按回车确认。首次安装高亮 App，重装现有 CLI 配置时高亮并标记当前的 CLI 模式。按 Esc 或 Ctrl+C 取消。

脚本可用 `--target antigravity|opencode|all` 和 `--default-mode app|cli`（PowerShell 为 `-Target` 和 `-DefaultMode`）分别跳过两个菜单。重定向输入或输出时，未指定的宿主和模式分别默认为 Antigravity 和 App。

安装后在目标项目目录运行 `agy --agent agydex`。Antigravity 配置引用安装目录中的文件，请保留该目录。

### OpenCode v2（按需启用）

OpenCode v2 是可选的第二个宿主。请使用 [OpenCode v2.5.1](https://github.com/anomalyco/opencode/releases/tag/v2.5.1)，并在同一台电脑上准备独立的 Node.js 22.13+。明确选择安装范围：

```sh
node install.mjs --workspace /path/to/project --target opencode --default-mode cli
# 或：node install.mjs --global --target opencode --default-mode cli
```

`--target all` 配置两个宿主；`--target antigravity` 只配置 Antigravity。安装后重启 OpenCode 服务，在目标项目中选择桥接 Agent 再派单。不要把 v1 的 `plugin` 或 `promptAsync` 示例直接用于 v2。配置引用桥接目录，请保留该目录。

OpenCode 使用独立的 owner 命名空间。要让两宿主共享 CLI 写入互斥，用现有状态目录选项指向同一机器上的**同一个 SQLite 文件**，不要复制正在使用的库。审批以 Codex 界面或宿主的真实确认提示为准，不从通知内容中推断授权。通知入队不等于模型已答复；没收到通知时，用状态工具核对任务。TUI 中状态未核实的 OpenCode 记录保持可见。

安装后的桥接会把实际任务派给 Codex；这和开发验证不同。运行无额度验证时，用独立临时工作区、配置与状态目录，并使用假的 Codex 可执行文件。

用已下载的 v2.5.1 可执行文件运行可选联调测试。它只使用本地假模型和临时状态，不需要登录 Codex：

```sh
OPENCODE_TEST_BIN=/absolute/path/to/opencode node --test test/opencode-e2e.test.mjs
```

Windows 用户在桥接目录打开 PowerShell 7，按下面的示例安装。用 `-Target all` 配置两个宿主，用 `-Target antigravity` 只配置 Antigravity。安装器和可选联调测试都能通过 PATH 上的 npm 启动脚本定位官方包内的原生程序。也可以将 `OPENCODE_TEST_BIN` 设为 `opencode.exe` 的绝对路径。

```powershell
.\Install.ps1 -Workspace 'C:\Work\MyProject' -Target opencode -DefaultMode cli

# 可选联调测试
$env:OPENCODE_TEST_BIN = (Get-Command opencode).Source
node --test test/opencode-e2e.test.mjs
```

### 使用 Codex CLI 模式

通过 SSH 或在没有图形界面的主机上使用时，安装 Codex CLI 后运行 `node install.mjs --global --default-mode cli`。Windows PowerShell 入口是 `.\Install.ps1 -Global -DefaultMode cli`。要恢复 Codex App 模式作为默认值，在相同安装范围重新运行安装器并指定 `--default-mode app` 或 `-DefaultMode app`，再重启 Antigravity。默认模式适用于新会话和新绑定。要切换已有绑定，告诉 Antigravity 下一个任务用哪种模式。

升级时，在原目录更新桥接文件，按需要的默认模式重跑安装器，再重启 Antigravity。做过工作区安装的项目也要各更新一次。安装器沿用已托管配置中的状态目录，显式传 `--state-directory <路径>` 时切换目录。安装器更新托管的角色和 MCP 设置，保留其他 MCP 服务。遇到手动修改的角色或同名服务冲突时，提示需要核对的文件。升级后首次启动时，桥接会自动转换已有任务和绑定保存的模式值。

### 让 Agent 帮你安装

把下面整段发给能操作本机终端的 Agent。

```text
请在这台电脑上为当前用户安装 antigravity-codex-bridge。
请先阅读并遵循仓库的 README，地址为 https://github.com/Aiyanye123/antigravity-codex-bridge
如果已经在项目目录，优先使用现有副本。否则用 Git 克隆或下载 ZIP，放在当前用户可写、以后会保留的目录。保留现有配置和会话数据库。
检查 Node.js 22.13+、Antigravity CLI 和原生 Codex CLI。检查 codex queue --help 和 codex app-server --help。App 模式还需检查 Codex App。缺失的依赖按 README 链接的官方指南安装。需要我完成登录或系统弹窗时，告诉我具体要做什么。
从桥接目录运行 node install.mjs --global --default-mode app。如果我要求只用 CLI，改用 --default-mode cli。安装器发现配置冲突时，保留原配置并告诉我冲突的位置。
用 agy agents 和 agy mcp list 确认能找到 agydex 和 codex_bridge。最后告诉我安装位置和验证结果，以及如何在我的工作目录运行 agy --agent agydex。验证安装时无需派发真实任务。
```

## 快速开始

### 让 Antigravity 子代理处理小任务

安装或升级后，在项目目录重新运行 `agy --agent agydex`。可以直接说：**「让 Antigravity 本地子代理读 README.md，列出安装前需要准备的工具，不用 Codex。」** 协调者把文件路径和问题交给 `agydex-local`。它是 [Antigravity 原生子代理](https://antigravity.google/docs/subagents/?tab=cli)，在同一工作区使用独立对话，沿用 Antigravity 的模型。它可以读指定文件、向主会话回复，也可以拟一段文字供你使用；没有终端、编辑文件、调用下一级子代理或继承 MCP 服务的权限。

在运行中的 CLI 输入 `/agents` 可以看子代理进度，选中它按 `k` 可以停止。结果回到发起任务的 Antigravity 对话，不会创建桥接任务、启动 Codex 回合或改变现有绑定。子代理不可用或任务超出能力时，协调者会说明原因，不会自动转给 Codex。明确说「让 Codex 处理」仍走原来的桥接流程。OpenCode 宿主不受影响。

助手的指令只允许使用 `read_file` 和 `send_message`。CLI 1.6.4 还会向助手展示 `list_resources`、`read_resource` 和 `manage_task`，因此不能单靠工具清单保证权限隔离。

无需账号或真实模型调用也能验证：把 `AGY_TEST_BIN` 设为原生 `agy` 可执行文件的绝对路径，再运行 `node --test test/antigravity-e2e.test.mjs`（已用 CLI 1.6.5 验证）。测试使用临时用户目录和回环地址上的模拟 Gemini 端点，由真实 CLI 启动子代理、读取文件并向主会话回传结果。

### 在当前目录创建 Codex 会话

进入你想让 Codex 工作的目录，再启动 Antigravity。Windows 路径例如 `C:\Work\MyProject`，macOS 或 Linux 路径例如 `~/Work/MyProject`。请换成实际项目路径。

```sh
cd ~/Work/MyProject
agy --agent agydex
```

在 Antigravity 里发一个任务，例如「让 Codex 看一下这个目录，简单说明主要文件的用途，先保持文件原样。」

Codex App 模式（`app`）会打开预填的 App 草稿。确认内容后保留任务标记，再点**发送**。Codex CLI 模式（`cli`）由 CLI 直接启动回合。

打开或重开 App 草稿后，协调者会提醒你发送，并立即在后台监听。30 秒内检测到发送时，原监听继续等待执行结果。若仍未检测到发送，监听返回 `watch_state: "awaiting_send"`，协调者提醒一次并自动再监听 30 秒。第二次仍未检测到发送时，自动重试停止，你可以发送后查询结果、重开草稿或放弃。如果多个会话中出现同一任务标记，协调者会保留告警并等你确认正确的会话。

新建 App 草稿的编码后链接超过 20,000 字符时，桥接把完整任务正文保存到状态库同级的 `draft-specs/`。输入框保留任务标记、简短预览、规格文件路径和完整回执指令。`submit` 和 `resume_draft` 通过 `draft_spec_file` 返回路径。恢复待发草稿时复用原文件，缺失时从保存的正文重建。启动时仅清理 Codex 已确认终结且超过 30 天的规格文件，待发、投递未确认、已放弃跟踪及无对应任务的文件继续保留。

规格文件可能位于会话工作区外，跨目录读取依赖 Codex App 的权限。严格工作区沙箱阻止读取时，可按当前权限策略授权读取该文件，或处理原草稿后改用直接传入任务正文的 CLI 模式。

### 绑定已有 Codex 会话

在 Codex App 打开目标会话，macOS 按 `⌘` + `⌥` + `L`，Windows 和 Linux 按 `Ctrl` + `Alt` + `L` 复制会话链接，再贴到 Antigravity。仅用 CLI 时，可以直接提供已保存会话的完整 UUID。 [Codex App 快捷键](https://learn.chatgpt.com/docs/reference/commands#keyboard-shortcuts)

```text
绑定这个 Codex 会话 codex://threads/00000000-0000-4000-8000-000000000001
```

Gemini 确认绑定和工作目录后，你就可以在 Antigravity 提任务。App 模式下，任务会进入该 Codex 会话的 App 队列，使用其工作目录和模型设置。任务一直显示已入队时，在 Codex App 打开对应会话查看。

你明确给出 Codex 会话链接或 UUID 并要求派发时，Gemini 可在一次 `submit` 中用 `bind_session` 完成两步。目标槽位必须未绑定或已指向同一会话，且待发草稿已处理。同一会话沿用保存的执行模式。`bind_session` 与 `new_chat: true`、`worktree: true`、`follow_up_task_id` 互斥。建立绑定后派发失败会保留绑定，投递未确认时先查原任务。

### Codex CLI 模式与审批

要切到 CLI 模式，可以让 Antigravity 在 `submit` 传入 `execution_mode: "cli"`，立即向新 Codex 会话或已绑定的 Codex 会话派发任务。同一绑定后续沿用 CLI 模式。要切回 App 模式，传 `execution_mode: "app"`。

CLI 模式默认沿用本机 Codex 设置，可以按任务指定 `sandbox` 或 `approval_policy`。Windows 上显式指定只读或工作区可写时，该执行进程使用 MXC。保持 Antigravity 对话打开，以便收到审批请求和结果摘要。你可以要求 Gemini 中途调整或中断进行中的 CLI 回合。Codex 请求审批或输入时，Gemini 会展示具体请求，取得你的决定后用 `approve` 回传。`submit` 或 `approve` 已返回可处理的请求时，Gemini 会直接展示并等待你的决定。没有新的待处理请求且任务仍在进行时，才调用 `watch`。

CLI 派单同时省略 `model` 和 `effort` 时，会使用绑定中保存的模型和推理强度。会话空闲时可在 TUI 设置或清除，保存后，后续派单可直接使用这些值。向已有会话显式传入任一字段时，仍须由你同意后传 `persist_thread_settings: true`。回合被接受后，显式设置会替换已保存的两项配置，省略的字段跟随 Codex 设置。新会话按任务目录的模型目录核对，已有会话按恢复后返回的实际提供商核对。

CLI 回合结束后，桥接会释放对 Codex 会话的占用。该会话正被其他进程占用时，沿用会话设置且只带文字或普通文件的任务可自动转入 App 队列一次，并返回 `app_fallback: true`。使用自定义沙箱、审批策略、显式或已保存的 CLI 模型或强度、原生图片时，会报告占用冲突。可以等会话空闲，或确认按 App 会话设置重新派单，并以工作区路径传递图片。

正在运行的 CLI 模式任务可用 `status` 加 `include_progress: true` 按需查看简短计划、当前操作、补丁记录、用量和模型改派。`can_steer` 与 `can_interrupt` 表示当前桥接能否发出中途调整或中断请求。连接不可用时会说明原因。普通进度更新期间，`watch` 继续等待。

App 和 CLI 模式任务的 `watch` 终态回执与 `status(report_mode: "summary")` 默认使用 `evidence_mode: "compact"`。精简证据包含已观察到的命令总数（有记录时）、短命令结果、失败命令输出摘录，以及有界的成功原生补丁文件清单（`changed_files`），并标明移动目标和截断情况。用 `evidence_mode: "full"` 可展开桥接已保留的证据，包括成功命令输出。`status` 取全文或仅查状态时默认使用 `evidence_mode: "none"`。单独取证时可用 `status` 传 `report_mode: "none", evidence_mode: "full"`。需要核对 shell 写入或工作树最终净改动时，另查 Git 差异。实时进度与模型改派来自 CLI 模式，历史恢复会保留断线前已记录的改派。证据随任务回复保留 30 天。

等待前已确定要看全文时，可用 `watch(report_mode: "full")`。它默认省略证据，也可显式指定 `evidence_mode`。多个任务共享同一回合时，摘要之后可返回一次全文，之后的等待省略重复回执。需要重新读取时仍可用 `status`。

`watch` 和 `status` 取全文时，若正文不超过 12,288 UTF-8 字节且 MCP 工具结果 JSON 不超过 14,336 字节，则直接返回原文。任一项超限时返回摘要与 `report_kind: "file"`，可用 `read_file` 读 `report_file`，或按 `report_headings` 的文件行号跳读。UTF-8 Markdown 文件顶部附任务信息，正文保留原样，保存在状态库同级的 `reports/<项目>-<hash6>/`。SQLite 仍保留原文时，再查全文可重建丢失的导出。桥接启动时直接删除超过 30 天的受管报告缓存，并移除已空的项目目录。

`watch`、`status`、`list_tasks` 及各绑定的最新任务可以为已回复回合显示可选的 `outcome`。`completed` 表示交付与必要验证已完成，`partial` 表示仍有工作或验证未完成，`blocked` 表示缺少关键前置条件。它是 Codex 对整轮的自评，不改变任务状态。摘要省略已识别的标签行，全文保留原样。

### 并行安排任务

日常工作沿用默认会话 `default`。要并行时，让 Antigravity 把任务分别派往 `docs`、`feature-a` 等并行会话。恢复草稿或跟进任务时沿用原名称。`bindings` 总览会显示各绑定的 Codex 会话、工作目录、最新任务状态和待审批或待输入数量。要按时间查看全部并行会话的近期任务，让 Antigravity 调用 `list_tasks` 并传入 `all_sessions: true`，省略 `session_name`。

`status` 省略 `task_id` 时默认附带绑定总览和当前绑定目录。指定任务 ID 时，可传 `include_bindings: true` 获取这两项信息。

需要隔离改动时，可以要求「用工作树新开一个并行会话」。Git 需在 PATH 中，当前检出需已有提交。以 `feature-a` 为例，桥接从当前检出的 HEAD 创建分支 `agy/feature-a-3f8a1b2c`，在主检出的同级目录创建 `MyProject-agy-feature-a-3f8a1b2c`。短 ID 取任务 UUID 去掉短横线后的前 8 位。未提交的改动留在原检出。也可以绑定已有工作树中的 Codex 会话。解绑或放弃任务后，工作树与分支保留，由你自行合并或清理。

验收时，让 Antigravity 调用 `list_tasks` 并传入 `include_worktrees: true`，即可只读查看当前对话已绑定的工作树，以及当前仓库中符合桥接命名的链接工作树，含旧版 UUID 分支。视图会显示未提交改动、基线已知时的领先提交和已提交文件，以及分支提交是否已进入主检出 `HEAD` 的历史。两张文件清单各列最多 20 条，并标明是否截断。

`cleanup_ready` 为 `true` 表示本次可见检查均通过，`false` 表示发现阻塞，`null` 表示无法确认。`cleanup_blockers` 会指出本地改动、忽略文件、未合入提交、锁定、活跃任务或现存绑定等原因。体检只报告忽略项是否存在，省略文件名。占用检查覆盖共用的桥接状态库，无法判断外部进程或手动 App 回合是否仍在使用工作树。由用户决定是否清理。

新建工作树时，`worktree_environment.missing_local_paths` 可提示主检出存在、新检出缺少的常见本地配置或依赖目录。桥接仅检查这些候选项的存在和 Git 跟踪状态，复制和准备环境由用户决定。

### 日常操作

任务复杂或需求还不明确时，可以先用 Antigravity 自带的 `/grill-me` 逐项厘清需求和验收标准，再由 `agydex` 派发给 Codex。澄清时若需要深入摸底代码库，由 Codex 做只读盘点。

| 你想做什么 | 怎么操作 |
| --- | --- |
| 看当前绑在哪个会话 | 在 Antigravity 说「现在绑定的是哪个 Codex 会话？」 |
| 查进度或结果 | 说「查进度」看状态，「查结果」看结果摘要，「看完整回复」取原文。有任务 ID 时也可以指定该任务。 |
| 回看已绑定的会话 | 说「看看绑定的 Codex 会话最近聊了什么」。最多返回六条已完成回复，每条附上问题和回复的短摘录。 |
| 查看近期任务 | 说「列出我的任务」，可看到任务 ID、状态、目录和 UTC 时间。旧记录未保存的时间显示为未知。 |
| 恢复未发送的首个任务 | 说「恢复草稿」并给出任务 ID。桥接在本地暂存 App 草稿正文，接收任务或放弃时清除。只在一个窗口点发送。没有保存正文的旧草稿仍可从原窗口发送。 |
| 放弃草稿或停止跟踪 | 指定任务说「放弃草稿」或「停止跟踪」。请关闭 App 中已放弃的草稿。已发送的任务仍可能继续执行。 |
| 换成另一个已有会话 | 发送新的 Codex 会话链接并要求绑定。 |
| 解除当前绑定 | 说「取消绑定」或「解绑」。已派发的任务仍可查询。 |
| 改用一个新会话 | 说「新开一个 Codex 会话处理」。App 模式会先打开 App 草稿，想立即派发任务时可要求使用 CLI 模式。 |
| 退出后恢复绑定 | 用 `/resume` 选回原来的 Antigravity 对话。也可以在同一目录运行 `agy --agent agydex -c` 恢复最近的对话，或用 `--conversation` 加对话 ID 精确恢复。 |

### 终端与桥接工具

`agydex` 通过 `commandExecutionPolicy: sandbox` 启用原生终端，实际运行遵循 Antigravity 的沙箱和权限设置。Gemini 可用内置查看和检索工具，也可在当前工作区通过终端做定向只读核查或已获授权的日常 Git 操作。命令需控制输出，跳过凭据、锁文件和符号链接。文本检索可选装 `rg`，文档检索可选装 `rga` 及所需适配器。用 `rg --version` 和 `rga --version` 确认命令可用。短篇 Office 文档也可用现成的只读解析工具查阅。 [ripgrep-all](https://github.com/phiresky/ripgrep-all)

源码修改、代码审阅、构建测试、其他目录的核查和长材料处理均交给 Codex。Git 写入前，Gemini 必须确认同一工作树没有进行中的 Codex 任务。拉取和合并只允许快进，推送须获用户对目标分支的明确授权。禁止强推、`reset --hard`、`clean` 和改写历史。

桥接提供 14 个 MCP 工具。`bind`、`unbind`、`submit`、`status`、`list_tasks`、`recent_replies`、`dismiss`、`resume_draft`、`steer`、`interrupt`、`approve` 和 `watch` 用于会话和任务操作。另有两个只读工具，可以在当前工作区直接使用，无需先绑定会话。

- `list_codex_models` 显示当前生效的模型设置和对应提供商的模型目录。默认用名称列表显示可用推理强度与服务档位。用 `detail: "full"` 可获取带说明的完整对象，两种格式使用相同的分页方式。查询不会更改设置。
- `list_codex_threads` 从 Codex 本地索引查找工作目录与当前工作区完全匹配的近期未归档会话，包括 `codex exec` 创建的会话。工具返回标题和可用于 `bind` 的链接。列表也可能包含使用其他账号时保存在本机的会话。索引可能滞后于最新活动，不可用时工具会报错。

`dismiss`、`resume_draft`、`recent_replies`、`list_codex_models`、`list_codex_threads` 通过 Antigravity 的本地 schema 缓存和 `call_mcp_tool` 按需加载。其余工具预加载，`watch` 继续在后台运行。已有安装可在原范围重跑安装器，再重启 Antigravity 加载新配置。

### 本地终端 CLI 与 TUI

在桥接器目录执行一次 `npm link`。然后切到项目目录，直接运行 `agydex` 打开交互界面，也可用 `agydex sessions`、`agydex models` 直接查询。无需链接时，可以在项目目录运行 `node <桥接器目录>/tui.mjs`，或在桥接器目录运行 `npm run tui -- --workspace <项目目录>`。

工具优先从工作区的 `.agents/mcp_config.json` 查找 `codex_bridge`，没有项目配置项时再查 `~/.gemini/config/mcp_config.json`。可用 `--scope project` 或 `--scope global` 指定配置，顶栏会显示所用来源。也可以指定 `--workspace <目录>`、`--state-db <已有数据库文件>`、`--codex <程序>` 和 `--default-mode app|cli`。

| 子命令 | 用途 |
| --- | --- |
| `sessions`、`bind <链接或 UUID>`、`unbind --yes`、`mode app\|cli` | 查看、改绑、解绑和切换模式。多个 Antigravity 对话时，用 `--owner <短码>` 选择，可从 `sessions` 查短码。具名会话用 `--session <名称>` 指定。 |
| `model <模型 ID> [--effort <强度>]`、`model --clear` | 设置或清除已绑定空闲会话的 CLI 模型配置。支持 `--owner` 和 `--session`。 |
| `tasks`、`resume <任务 ID>`、`dismiss <任务 ID> --yes`、`replies <会话 ID>` | 查看记录中的任务状态和报告路径、重开原草稿、停止跟踪或预览近期回复。重开后只在一个窗口发送。停止跟踪后，已派出的任务可能仍在 Codex 中运行。 |
| `threads`、`models`、`worktrees` | 查看 Codex 会话、模型目录、工作树占用及清理阻塞项。`threads --directory <目录> --query <关键词>` 可筛选关联工作树中的当前页。`threads` 和 `models` 都支持用 `--cursor` 翻页。 |
| `worktrees --prune [--yes]` | 预览当前仓库的 Git 失效工作树登记，加 `--yes` 执行清理。 |

表中的子命令都支持 `--json`。交互界面默认打开首页，顶部提供「绑定会话」「查看会话」「Worktree」「设置」「实时监控」。输入 `/` 打开命令菜单，`Tab` 补全命令或在输入栏、顶部按钮、列表、动作栏之间切换焦点。在业务列表输入文字即可筛选已加载的记录，`Esc` 清空筛选或返回首页。也可以用鼠标点击操作按钮。输入 `/quit` 或按 `Ctrl+C` 退出。在 Windows 的独立 Git Bash 窗口中，如果原生 Node 没有识别到终端，可用 `winpty node ...` 进入交互模式。

终端宽度达到 96 列时，业务页面显示为双栏工作台。拖动分隔线调整比例，松开时保存，双击恢复为 55:45。窄窗口将列表与记录概览上下排列。「会话」直接显示最近三条任务及已保存的命令、退出码和改动路径。「任务与草稿」显示报告摘要、导出路径和该任务的工具记录。点选概览或用 `Tab` 聚焦即可滚动查看。

点击顶栏「绑定会话」或输入 `/bind`，先选 Codex 会话，再选一个空闲且未绑定的桥接会话。当前工作区或关联工作树中，已保存且使用 `agydex` agent 的 Antigravity 对话可直接首次绑定 `default` 会话。已有 Codex 链接或 UUID 时，可输入 `/bind <链接或 UUID>` 直接选择桥接会话。要更换已有绑定，在「查看会话」选中对应记录，再点「更换绑定」，可浏览 Codex 会话或粘贴链接或 UUID。

在「会话」中选中已绑定的会话，点「切换模型」，选择模型及默认或指定的推理强度。选择「跟随 Codex 默认」可清除两项配置。在「模型目录」选中模型，点「应用到会话」，再选择空闲会话及该会话目录支持的强度。会话有进行中的任务、CLI 进程占用或待发草稿时，无法修改。App 模式会保留设置供以后使用 CLI 时生效。换绑到不同会话、另开会话替换绑定或解绑会清除旧设置。MCP 的 `status` 和 `list_tasks` 会在 `bindings` 中显示已保存的 `cli_model` 和 `cli_effort`，值为 `null` 表示跟随 Codex 设置。

「会话」默认只列出已绑定的会话。可用底部「显示未绑定」查看历史槽位。在「设置 → 界面与语言 → 自动刷新间隔」输入 `30s`、`2m`、`30秒` 或 `2分钟`，保存后立即生效，默认 4 秒。自动刷新适用于空闲时的首页、会话、任务和 Codex 会话第一页，也适用于打开的绑定候选弹窗。用 `/refresh` 重新查询会话标题、Git 工作树范围和报告导出路径。重开草稿、停止跟踪和复制等操作可从对应视图的按钮执行。

会话列表和绑定弹窗显示 Antigravity 对话的打开状态。未绑定项会显示最近完成任务的摘要，或者用 Antigravity 对话标题补充用途。要清理旧条目，在「查看会话」选中记录再点「归档会话」。归档只调整 TUI 列表，保留绑定、任务历史和原对话，可从「已归档」恢复。Antigravity 对话仍打开、无法确认关闭，或桥接会话仍有任务、草稿、占用时，不能归档。已归档条目若检测到对话打开、状态未知或桥接任务占用，也会重新显示。

运行 `agydex monitor`，或在 TUI 顶栏点「实时监控」或输入 `/monitor`，即可查看 Antigravity 对话和 Codex 会话的实时任务动态。选中会话可查看命令、计划和最近结果。命令预览会略去可识别的外层 Shell 包装。监控只读 SQLite 和本地 CLI 进度心跳。App 模式显示任务状态与用时。暂停动画后仍会接收状态更新。运行 `agydex monitor --demo` 或输入 `/monitor demo` 可看三个会话并行执行的纯内存回放，演示可以在没有桥接数据库的目录启动。

打开 `/theme`，可以结合代码、差异和徽标预览八套配色。按 `Enter` 保存，按 `Esc` 恢复。新配置默认使用雾蓝深空和像素桥。`/settings` 按分类组织外观、壁纸、徽标和语言等选项。支持本地 PNG、JPG、BMP 壁纸，纵向每个终端字符采样两次，亮度可设为 10% 至 40%。Windows 使用 System.Drawing，macOS 或 Linux 可用 ffmpeg、ImageMagick 或带 Pillow 的 Python 3。「高清终端背景配置」可切换到透明主题，并生成能复制到 Windows Terminal 的原图配置片段。偏好保存在 `~/.config/agy-bridge/tui-settings.json`，也可通过 `AGY_BRIDGE_TUI_CONFIG` 指定文件。

派单、实时进度和审批、追加指令、中断与等待回执由原桥接处理。会话或相关 Codex 会话被占用时，管理工具会拒绝改绑、解绑或切换模式。

在 **Worktree** 页选择「清理失效记录」，会先列出相关分支及已缺失的路径，再由你确认。操作使用 `git worktree prune` 清理当前仓库的失效登记，保留现有目录和本地分支。失效登记有进行中的桥接任务，或 Git 预检包含确认范围外的记录时，操作会停止。

在「徽标样式 → 自定义徽标」中可以选择 UTF-8 `.txt`、PNG、JPG、JPEG 或 BMP。推荐透明底 PNG，首页和设置预览都会保留透明区域。

## 完成通知、文件和本地数据

- **等待与汇报。** 保持 Antigravity 对话打开，Gemini 会在后台等待任务结果，每次最多一小时。收到结果后，它会对照原需求核对 Codex 的回复、跟进遗漏，并沿用你当前使用的语言汇报。提问也用该语言，派发给 Codex 的任务正文默认沿用该语言，除非你另有指定。需要时可读取文档或明确提及的结果文件。常规且已授权的细节可以直接跟进。涉及范围变更、重要取舍或 Codex App 审批时，Gemini 会请你处理。退出 Antigravity 后，可恢复原对话并说「查结果」。
- **图片和文件。** 两种模式的 `submit` 均支持 `image_paths`（最多 10 张 PNG、JPEG 或 WebP，每张不超过 10 MiB）和 `file_paths`（最多 10 个非符号链接的普通文件，每个不超过 20 MiB）。请提供本机绝对路径。同一路径在两组出现时按图片处理。CLI 用原生 `localImage` 传递图片，App 引导 Codex 通过 `view_image` 查看图片。两种模式都引导 Codex 按需读取普通文件。
- **附件暂存。** 通过路径传递的附件如果已在目标工作区内，直接引用原路径，重开草稿时也沿用该路径。工作区外的附件复制到目标工作区或新工作树下的 `.agydex-attachments/<任务 ID>/`。Git 仓库产生暂存时使用仓库本地排除规则。待发、排队和执行中的任务保留副本。确认派发失败或明确放弃未发送草稿时清理副本，其他已确认结束且无写入者的任务由桥接启动时清理超过 30 天的副本。投递未确认或已发出但仍在执行的任务继续保留副本。
- **配置和记录。** 全局配置位于 `~/.gemini/config`，Windows 对应 `%USERPROFILE%\.gemini\config`。项目配置位于工作区的 `.agents`。绑定、任务状态和完整回复默认保存在桥接安装目录的 `.state/bridge.sqlite`。桥接启动时会清理距最后更新超过 30 天的已完结任务回复，任务记录和绑定仍可查询。桥接随 Antigravity 启动，任务内容由 Antigravity 和 Codex 各自的模型服务处理。

## 常见问题

| 遇到的情况 | 可以怎么处理 |
| --- | --- |
| `Agent Not Found` | 在工作目录运行 `agy agents` 和 `agy mcp list`，检查 `agydex` 和 `codex_bridge`。确认安装范围正确，从该目录重新启动 Antigravity。 |
| PowerShell 执行策略阻止 ZIP 中的 `Install.ps1` | 用对应安装范围的 Node 命令，例如 `node install.mjs --global`。也可以审阅脚本后执行 `Unblock-File -LiteralPath .\Install.ps1`，再运行包装脚本。 |
| Codex CLI 探测失败 | 按上面的官方指南安装或更新原生 Codex CLI。Windows 用 `Get-Command codex.exe`，macOS 和 Linux 用 `command -v codex` 检查路径。 |
| Linux 打不开 App 草稿 | 有图形会话时检查 `xdg-open` 与 `codex://` 协议关联。用 SSH 或没有图形界面时，可以要求使用 CLI 模式，或在安装时设置 `--default-mode cli`。打开器超时后先检查原草稿，避免重复发送。 |
| `thread/read: thread not loaded` | App 模式可在 Codex App 打开会话后重试。CLI 模式可绑定本机 CLI 能读取的会话，或新开 Codex 会话。 |
| Codex 做完了，Antigravity 还没汇报 | 在原对话说「查结果」。等待发送的 App 草稿需在 Codex App 发送。CLI 模式的审批出现在 Antigravity，App 模式的审批出现在 Codex App。 |

## 许可协议

antigravity-codex-bridge 使用 [MIT + NO CLAUDE 协议（MITNC-1.0）](LICENSE)。第三方依赖的许可声明见 [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt)。
