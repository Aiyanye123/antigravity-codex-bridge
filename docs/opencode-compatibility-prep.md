# OpenCode v2 兼容准备报告

基线：本仓库 `f2d7c0f758a8c96097c7be032fcf9ace7b7f5e9a`；上游 [OpenCode v2.5.1](https://github.com/anomalyco/opencode/releases/tag/v2.5.1)。本文仅作兼容性准备，不启用 OpenCode、改写 Antigravity、迁移数据库或改变安装默认值。

## 1. 实测事实与冲突核查（证据分层）

### 仓库静态核对

| 范围 | 现状与兼容边界 |
| --- | --- |
| [MCP 入口](https://github.com/Aiyanye123/antigravity-codex-bridge/blob/f2d7c0f758a8c96097c7be032fcf9ace7b7f5e9a/src/mcp-entry.mjs#L59-L116) | 模块顶层处理启动参数、打开数据库和注册进程状态。不能直接由插件 import 当成无副作用库。显式构造一个长期存活的运行时实例，注入状态库、工作区和进程入口。 |
| [MCP 工具](https://github.com/Aiyanye123/antigravity-codex-bridge/blob/f2d7c0f758a8c96097c7be032fcf9ace7b7f5e9a/src/mcp-entry.mjs#L690-L1379) | 14 个：`bind`、`unbind`、`submit`、`status`、`list_tasks`、`recent_replies`、`list_codex_models`、`list_codex_threads`、`dismiss`、`resume_draft`、`steer`、`interrupt`、`approve`、`watch`。AGY 原样读取 `context._meta["antigravity.google/root_conversation_id"]`，只要求非空字符串且不超过 200 字符；两个发现工具不要求 owner 元数据。保留现有 schema、工具名、文本/结构化返回和错误契约。归档相关标识 `[AGY Codex task: <uuid>]`、`AGY_SUMMARY_BEGIN/END`、`AGY_DRAFT_SPEC_V1` 不按宿主改名。 |
| [运行中状态](https://github.com/Aiyanye123/antigravity-codex-bridge/blob/f2d7c0f758a8c96097c7be032fcf9ace7b7f5e9a/src/mcp-entry.mjs#L247-L277)及[控制/订阅](https://github.com/Aiyanye123/antigravity-codex-bridge/blob/f2d7c0f758a8c96097c7be032fcf9ace7b7f5e9a/src/mcp-entry.mjs#L1233-L1379) | `directRuns`、`watching`、`completedWatches` 等为进程内状态；控制需匹配当前 writer PID、活动 turn 和进程内运行对象。已有 watch 有去重、截止和 finally 清理。适配器不能每调用一次就重启 Node，也不能把 OpenCode 回推塞回 AGY 订阅。 |
| [SQLite](https://github.com/Aiyanye123/antigravity-codex-bridge/blob/f2d7c0f758a8c96097c7be032fcf9ace7b7f5e9a/core.cjs#L58-L180) | `bindings` 主键是 `(owner, session_name)`；`tasks.owner` 为非空文本。两个局部唯一索引仅约束 `writer_pid IS NOT NULL` 的行；`direct_writer_thread(thread_id)` 在同一数据库中跨 owner 生效，但未绑定的 NULL thread 不互斥。现有 `openDatabase` 也含历史迁移和清理逻辑，不能用真实库来验证“零迁移”。不给本功能引入新 schema，不等于旧初始化逻辑不会写库。 |
| [安装器](https://github.com/Aiyanye123/antigravity-codex-bridge/blob/f2d7c0f758a8c96097c7be032fcf9ace7b7f5e9a/install.mjs#L257-L405)及[代理规则](https://github.com/Aiyanye123/antigravity-codex-bridge/blob/f2d7c0f758a8c96097c7be032fcf9ace7b7f5e9a/src/agent.md) | 保留 AGY 的 `.agents` / `~/.gemini/config` 布局、`agy --version` 探测、托管文件保护、MCP 安装路径和代理规则。配置是 9 eager、5 lazy；只有 `watch` 为 `background: "always"`，超时配置 3700 秒。OpenCode 不应继承这三个 AGY 配置字段。 |
| [TUI 服务](https://github.com/Aiyanye123/antigravity-codex-bridge/blob/f2d7c0f758a8c96097c7be032fcf9ace7b7f5e9a/src/tui-service.mjs#L344-L486)、[监视数据](https://github.com/Aiyanye123/antigravity-codex-bridge/blob/f2d7c0f758a8c96097c7be032fcf9ace7b7f5e9a/src/tui-monitor-data.mjs#L251-L302)、[归档界面](https://github.com/Aiyanye123/antigravity-codex-bridge/blob/f2d7c0f758a8c96097c7be032fcf9ace7b7f5e9a/src/tui-ui.mjs#L1047-L1068) | AGY 探测依赖 `agy conversations list` 和只读会话索引；当前短标识及标签不适用于 `opencode:*`。归档是按数据库、owner、槽位记 UI 隐藏，并非删除任务；在界面和服务侧校验 idle 与忙碌状态。 |

静态上下文量级（默认 App 模式）：提取工具描述及各顶层参数的 `.describe()` 并按出现次数计，14 工具共 48 个字段位、4,047 个 ASCII 描述字符；现有 9 个 eager 对应 38 个字段位、3,227 字符。新增 820 描述字符不等于 820 token，也不含工具名、枚举、类型及宿主包装。保持一一映射可分别做权限和审计；不建议首阶段合并成通用动作搬运器。

### OpenCode 上游（文档和版本源码，非本机实测）

- **配置/插件。** [配置](https://opencode.ai/docs/config/)和[插件文档](https://opencode.ai/docs/plugins/)使用 `opencode.json(c)`、复数 `plugins`。项目根、`.opencode/` 与用户配置目录均可影响有效配置。显式本地项必须是目录，相对路径以所在配置文件为基准；自动发现另支持 `.opencode/plugins/` 和用户配置目录下的直接脚本/插件包。不要把 v1 的 `plugin` 单文件路径或 AGY MCP 字段写入 v2。
- **工具与身份。** [v2.5.1 插件接口](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/plugin/src/README.md#L12-L46)走 `Plugin.define` + `ctx.tool.transform`，工具 schema 使用 Effect Schema，工具执行入口为 `execute(params, call)`。[`call`](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/schema/src/tool.ts#L39-L59)含 `sessionID`、`agent`、`messageID`、工具调用 ID，取消信号见 [Promise API](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/plugin/src/promise/tool.ts#L11-L32)；目录从 [location](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/schema/src/location.ts#L19-L27) 获取。要区分子会话则查询 `ctx.session.get({sessionID})` 再读取记录的 [`parentID`](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/schema/src/session.ts#L31-L62)，不能假设 tool call 有 parentID 或把 fork 等同 parent。[服务端插件文档](https://opencode.ai/docs/build/plugins/server/)区分插件实例的 `ctx.location` 与会话位置；执行前以本次目标会话的 `location.directory`、`projectID` 和可用的 `subpath` 重新校验，不能用插件目录作为授权依据。保留 14 个可直接调用的工具名时，原型要验证 `options: { codemode: false }` 且不引入工具命名空间；不声明 `output` 就不返回该字段。
- **回推。** [v2 会话 API](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/plugin/src/promise/session.ts#L227-L248)不应按旧 `client.session.promptAsync` 设计。首选验证 `ctx.session.synthetic`，使用已有会话 ID、确定性的 `msg_` 前缀消息 ID、`delivery: "queue"`、`resume: true`。上游[协议](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/protocol/src/groups/session.ts#L459-L490)与[实现](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session/synthetic.ts#L15-L49)支持空闲唤醒、忙时入箱；显式 queue 避免默认 steer 插入下一次推理。相同 ID 有入箱幂等检查，但不等同一次用户可见回执，且重投可能再次尝试唤醒。在原型前不承诺任何 UI 行为。保留用户人工确认；只注入固定模板化的状态转移，远端报告作为数据通过查询工具获取。
- **v1 对照，不作为 v2 契约。** [v1.19.6 的 `promptAsync` handler](https://github.com/anomalyco/opencode/blob/v1.19.6/packages/opencode/src/server/routes/instance/httpapi/handlers/session.ts#L311-L329)启动异步工作后即返回空响应；[runner](https://github.com/anomalyco/opencode/blob/v1.19.6/packages/opencode/src/effect/runner.ts#L115-L138)忙时可等待已有运行，并非每条通知各起一个 FIFO 轮。不能从 HTTP 成功推断模型已读，也不能据此推断 v2 的排队行为。
- **权限与退出。** [Agents](https://opencode.ai/docs/agents/) 与 [Permissions](https://opencode.ai/docs/permissions/)规定 `mode: primary`、复数 `permissions` 规则数组（`action/resource/effect`），不是 AGY frontmatter；默认禁止不需要的写、shell 和委托，单独列必要权限，工具内继续独立校验。需要宿主审批时，在派单前显式调用 `ctx.permission.assert` 并传播拒绝；不假定工具可见性或 `ask` 会自动完成业务授权。插件 [setup/cleanup 契约](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/plugin/src/README.md#L149-L164)供完整重载清理使用；`ctx.tool.reload()` 只是重放工具注册，不能指望它重跑 setup 或关闭旧执行器。停止接单时使旧实例的后续回调失效；终止监听不等于杀掉执行进程，先停接单/投递，再有界收尾；未确认退出不得提前放掉 writer。强杀仍须验证恢复，并区分关闭 UI 和关闭宿主服务。
- **Bun 不是“不支持 SQLite”。** [Bun 兼容表](https://bun.com/docs/runtime/nodejs-compat#node-sqlite)注明 `node:sqlite` 已实现，也有运行时差异。针对 OpenCode 打包版本仍需实测 ABI、事务、异常码、进程和并发行为；切到 `bun:sqlite` 是另一个 API 适配工作。Node 侧车的理由是复用现有运行时、隔离阻塞及维持锁和进程控制语义。
- **命名空间不是安全边界。** AGY 现有宽松 metadata 理论上可与 `opencode:*` 相撞；保留兼容又要硬隔离不能单靠前缀。共享库先限定可信 AGY 宿主及身份来源，安装时只用隔离库检查，若必须防任意对端伪造，此阶段只提交设计：需要同意后预留命名空间或引入可验证的宿主边界。按工作区隔离也必须确保两个宿主看的是同一物理 DB、PID 命名空间与真实 thread，而不仅是同名文件。

## 2. 最小验证结果与待运行矩阵

**已实测（Windows，Node v24.18.0、SQLite 3.53.1）**：仅在一次性临时目录使用合成表、同名索引定义及虚构 owner/thread，不导入桥业务模块。父进程先提交占用，独立 Node 子进程随后尝试写入。分别得到：

| 验证项 | 结果 |
| --- | --- |
| 同库、两种 owner、同一非空 thread、都持有 writer | 拒绝第二次写入，命中 `tasks.thread_id` 唯一约束 |
| 同 owner 同槽位、不同 thread、都持有 writer | 拒绝，命中 `tasks.owner, tasks.session_name` 约束 |
| 不同 owner、不同 thread | 允许 |
| 同 thread 但第二条无 writer | 允许 |
| 不同 owner、两个 NULL thread、都有 writer | 都允许；不代表还未确认的真实会话被锁住 |
| 第一位 writer 释放后，另一个 owner 取得相同 thread | 允许 |
| 另一个 Node 子进程读写一行带 ID 的 JSON-RPC echo | 正常返回相同请求 ID 和合成 sessionID |

未命中 PowerShell PATH 及检查的常见 Windows shim/安装位置，**未验证本机 OpenCode 是否另装在 WSL 或自定义路径**。不安装、不读取真实配置、不启动 Codex 或消耗其额度；未实测 OpenCode 插件 ABI、Bun→Node、后台唤醒、竞态或退出清理。上述索引试验也是顺序争用，不是双宿主端到端并发验证。

**后续原型**：独立临时项目和 HOME/XDG/状态目录（Windows 同时覆盖配置与数据根，验证实际路径，不只设 HOME），独占 loopback 端口，禁用真实账号、自动更新及无关插件，使用假 Codex 子进程和本地确定性模型替身，TUI session 查询也注入假 reader（只读选项仍可能读取会话）。只收集会话 ID/事件顺序和匿名化结果，不记录真实提示词。逐项验收：

1. 安装探针工具；父会话和子会话各调一次，记录工具上下文字段、字段缺失路径，以及子会话归属查找结果。未绑定/无可靠 ID 时拒绝写操作，不用 cwd 或模型传入的 owner 代替。
2. 用真正 OpenCode 插件启动临时 Node 侧车，测试 echo、两个并行请求、取消、stderr 日志、截断帧和超时；不调用任何 Codex。
3. 在空闲、忙碌、结束事件紧邻并发输入、插件重载、UI 关闭与服务退出六个场景，给原会话投递四个状态（`waiting_approval`、`waiting_user_input`、`awaiting_send`、终态）；记录是否接受/存储/启动一次/丢失/打断。用有延迟的模型替身确定“忙”，不以 HTTP 接受等同实际唤醒；重试和重启后核对去重、待投递是否仍可见。
4. 两个真正的桥进程使用一个新建临时库及假 Codex，测试并发争用、取消后仍持锁、异常退出及恢复后再获得写权。单独覆盖 App/queue 或直接绕过库的写入路径；索引不保证这些路径天然受保护。

## 3. 分阶段实施蓝图

| 阶段 | 文件、契约与验收 |
| --- | --- |
| P0 先冻结行为 | 在隔离测试目录新增小型探针及契约夹具（不入生产入口）。先拿到 OpenCode v2 schema 和投递矩阵，再录制 AGY 的 `tools/list` + 调用快照，包括缺元数据、两个发现工具、structured、text-only、审批、取消和 watch 终态。以假 CLI 对话防止触发真实任务。 |
| P1 拆薄 AGY 入口 | 候选 `src/bridge-runtime.mjs` + `src/mcp-entry.mjs`：`invoke(action, owner, params, { signal })`、订阅和关闭句柄；运行时保留进程内 map 和每个任务的实际 writer。OpenCode/AGY 只提供经过验证的宿主身份、投递与生命周期；AGY 接收和输出适配保留。比较全部接口快照，使用相同启动参数并重新生成 `mcp.cjs`，AGY 文档与规则只有契约确实改变才另议。 |
| P2 接 OpenCode | 候选 `src/opencode-plugin/`、`src/opencode-sidecar.mjs`、契约测试和 `src/agent.opencode.md`。默认先用单个受插件生命周期管理的 Node 22.13+ 侧车，显式寻找可信的 Node 可执行文件并预检版本及 `node:sqlite`，不要假设插件的 `process.execPath` 是 Node。经 stdio 带请求 ID 的 JSON-RPC 传参；stdout 专用于协议、stderr 日志、明确取消和关闭。只给已经校验的 session owner 访问自己的槽位；审批始终需要人工，不能向模型伪造批准，把报告/工具输出当数据。复用同一任务标识/摘要格式（含 AGY 前缀）；不可把格式迁移和兼容混在一起。 |
| P3 安装和工具曝光 | 候选 `install.mjs`、`Install.ps1`、新增 OpenCode 代理文档。加 `--target antigravity\|opencode\|all`；默认及既有参数保持，保留注释/未知键，计划和冲突先检查、原子写入、只认领有签名或指纹的自有条目；`all` 在任何写入前完成两边预检查，失败时可恢复。隔离目录验收不存在、已存在、重复安装、JSONC、冲突和中途失败。先保持 14 个运行时动作不变；对 OpenCode 单独比较 1:1 与最小工具集，按真实注册 schema 字节、空轮上下文和任务成功率评估，不凭工具数估算 token。 |
| P4 TUI | 候选 `src/tui-service.mjs`、`src/tui-monitor-data.mjs`、`src/tui-ui.mjs`、展示/本地化/CLI 入口。按 owner 前缀分流，AGY 保留原校验；OpenCode 首版只显示已有绑定，原样保留 ID 大小写，短码用命名空间后的部分并消歧，状态未知可见且不能归档。纯 OpenCode 安装先打印带显式状态库和 Codex 可执行文件参数的 TUI 启动命令，避免落入默认 AGY 发现。待能从可靠宿主接口复核状态及写入占用再开放归档；不能把模型闲置与会话关闭等同。不放宽 AGY 新绑定的 UUID 检查。 |

**计划尽量零改动**：`core.cjs` 的 schema、锁索引及 SQL，`src/direct-run.mjs`、`src/task-state.mjs`、`src/worktree.mjs`、`src/receipt.mjs`、`src/turn-evidence.mjs`、`src/attachments.mjs`、`src/codex-discovery.mjs`、`src/draft-specs.mjs`、`src/report-files.mjs`；AGY 安装路径、工具 schema/envelope、元数据校验、授权与任务标记保持不变。若测试揭示确需修改底层，单独提出差异和回归证据。本 PR 不改任何上述文件。

## 4. 待确认决策（依赖顺序）

1. **支持范围**：默认只公布已验证的 OpenCode v2 区间；V1 需要独立适配层和测试矩阵，不能用旧文档补 v2。替代是 v2 预览开关，等待运行验证再承诺完整支持。
2. **运行时**：默认 Node 22.13+ 侧车，不用 Bun 模拟 `node:sqlite`。备选 Bun 单进程需要额外验证事务、异常类型、锁、模组和两套测试；不为少一个进程先改变可靠性边界。
3. **归属与跨宿主锁**：默认按可信 OpenCode 会话 ID 隔离 owner，共享新建或兼容的同一数据库才能共享索引；先不自动把子会话归并到根。备选经可靠 parent 链显式归并，代价是权限及取消归属验证；分库仅适合不允许两宿主共同绑定同一个目标的场景。
4. **推送**：默认从状态查询可恢复、仅在验证安全后启用空闲会话自动投递；忙时保留待投，重载后先对账。把短期重试和状态指纹留在侧车，若需要跨重启严格去重，再单独比较仅内存+保守不重发与临时侧状态文件；零迁移下不承诺 exactly-once。
5. **曝光与归档**：默认 OpenCode 保持动作一一对应以便验证，归档先禁用。待采集上下文和任务质量，再比较减少常驻工具与显式发现工具；建立可靠宿主状态接口再开启归档，不让低可见性影响人工审批或任务恢复。
