import { translate } from "./tui-language.mjs";
import { isOpenCodeOwner } from "./tui-owner.mjs";

export const tabs = [
  { id: "sessions", label: "会话" },
  { id: "tasks", label: "任务与草稿" },
  { id: "threads", label: "Codex 会话" },
  { id: "models", label: "模型目录" },
  { id: "worktrees", label: "Worktree" },
];

const states = {
  dispatching: "派单中",
  dispatch_unknown: "派单待确认",
  awaiting_send: "待发草稿",
  queued: "排队中",
  running: "运行中",
  finishing: "收尾中",
  waiting_approval: "等待审批",
  waiting_user_input: "等待输入",
  reported: "已汇报",
  failed: "失败",
  interrupted: "已中断",
  no_report: "结束，无文字报告",
  cancelled: "已取消",
  dismissed: "已停止跟踪",
};
const blockers = {
  locked: "已锁定",
  prunable: "Git 标记为可清理",
  bare: "裸仓库",
  main_worktree: "主工作树",
  missing_worktree: "目录缺失",
  unregistered_worktree: "Git 中无此记录",
  git_unconfirmed: "Git 状态待确认",
  tracked_changes: "有已跟踪文件改动",
  untracked_files: "有未跟踪文件",
  ignored_files: "有忽略文件",
  unmerged_commits: "有未合入提交",
  current_workspace: "当前工作区",
  active_tasks: "有进行中的任务",
  bindings: "仍有会话绑定",
  unlocated_bindings: "存在尚未定位的绑定",
};
const mode = (value) => (value === "cli" ? "CLI" : "App");
const state = (value) => states[value] ?? value;

const chinese = (text, ...values) => translate("zh-CN", text, ...values);

export function displayTime(value, locale = "zh-CN", t = chinese) {
  if (!value) return t("时间未知");
  const date = new Date(value);
  return Number.isFinite(+date) ? date.toLocaleString(locale, { hour12: false }) : value;
}

export function cleanupText(row, t = chinese) {
  const reasons = row.cleanup_blockers.map((value) => t(blockers[value] ?? value));
  if (reasons.length) return reasons.join(t("、"));
  return t(row.cleanup_ready ? "当前检查未发现阻塞项" : "清理状态待确认");
}

export function bridgeOpenStatus(row, t = chinese) {
  if (isOpenCodeOwner(row.owner)) return `OpenCode · ${t("打开状态未知")}`;
  if (row.antigravity?.status === "active") return t("对话已打开");
  if (row.antigravity?.status === "idle") return t("对话未打开");
  return t("打开状态未知");
}

export function bridgeActivity(row) {
  return row.recent_tasks?.find((task) => task.state === "reported" && task.summary)?.summary || row.antigravity?.title;
}

export function taskSession(row) {
  return isOpenCodeOwner(row.owner) ? `${row.session_name} · ${row.owner}` : row.session_name;
}

export function cliModelText(row, t = chinese) {
  return [
    row.execution_mode === "app" ? t("仅 CLI 生效") : "CLI",
    row.cli_model ?? t("跟随 Codex 默认"),
    row.cli_effort ?? t("默认强度"),
  ].join(" · ");
}

export function rowTitle(board, row, t = chinese, locale = "zh-CN") {
  switch (board) {
    case "sessions":
      return [
        row.name,
        row.session_name,
        mode(row.execution_mode),
        t(row.busy ? "忙" : row.thread_id ? "空闲" : "未绑定"),
        row.owner_short,
      ].join("  ·  ");
    case "tasks":
      return [
        t(state(row.state)),
        taskSession(row),
        row.id.slice(0, 8),
        displayTime(row.updated_at ?? row.created_at, locale, t),
        row.summary,
      ]
        .filter(Boolean)
        .join("  ·  ");
    case "threads":
      return [row.name || t("未命名会话"), displayTime(row.updated_at, locale, t), row.thread_id.slice(0, 8)].join(
        "  ·  ",
      );
    case "models":
      return [row.model, row.is_default && t("默认"), row.supported_reasoning_efforts.join(" / ")]
        .filter(Boolean)
        .join("  ·  ");
    case "worktrees":
      return [row.branch || t("分离 HEAD"), row.path].join("  ·  ");
  }
}

export function rowDetails(board, row, t = chinese, locale = "zh-CN") {
  switch (board) {
    case "sessions":
      return [
        [row.thread_id ? "codex://threads/" + row.thread_id : t("待绑定"), row.workspace].filter(Boolean).join("  "),
        ...(row.thread_id ? [cliModelText(row, t)] : []),
        [bridgeOpenStatus(row, t), row.antigravity?.title].filter(Boolean).join("  ·  "),
        ...(row.busy ? [row.busy_reasons.map((reason) => t(reason)).join(t("。"))] : []),
        ...row.recent_tasks.map((task) => [t(state(task.state)), task.summary].filter(Boolean).join("  ·  ")),
      ];
    case "tasks":
      return [
        row.id,
        row.detail || row.summary,
        row.workspace,
        row.report_file && t("报告 {0}", row.report_file),
      ].filter(Boolean);
    case "threads":
      return [row.thread_url, t("来源 {0}  ·  更新于 {1}", row.source, displayTime(row.updated_at, locale, t))];
    case "models":
      return [
        row.display_name,
        t("目录 ID {0}  ·  默认推理强度 {1}", row.id, row.default_reasoning_effort ?? t("未指定")),
        t("可用强度 {0}", row.supported_reasoning_efforts.join(" / ") || t("无")),
      ].filter(Boolean);
    case "worktrees":
      return [
        row.path,
        t(
          "领先 {0}  ·  已跟踪改动 {1}  ·  未跟踪 {2}  ·  忽略文件 {3}",
          row.ahead_commits ?? t("未知"),
          row.tracked_change_count ?? t("未知"),
          row.untracked_count ?? t("未知"),
          t(row.has_ignored_files === null ? "未知" : row.has_ignored_files ? "有" : "无"),
        ),
        t("会话绑定 {0}  ·  进行中的任务 {1}  ·  {2}", row.binding_count, row.active_task_count, cleanupText(row, t)),
        row.dirty_files.map((file) => `${file.status} ${file.path}`).join("  ·  "),
      ].filter(Boolean);
  }
}

function evidenceLines(evidence, t, recent) {
  const commands = evidence.flatMap((item) => item?.commands?.toReversed() ?? []);
  const files = [
    ...new Set(
      evidence.flatMap(
        (item) => item?.files?.map((file) => (file.move_path ? `${file.path} → ${file.move_path}` : file.path)) ?? [],
      ),
    ),
  ];
  const latestCommands = recent ? commands.slice(0, 3) : commands;
  const latestFiles = recent ? files.slice(0, 8) : files;
  return [
    [t(recent ? "近期工具与改动" : "工具与改动"), "accent"],
    ...latestCommands.map((item) => [`[${t("退出码 {0}", item.exit_code ?? "?")}] ${item.command}`, "text", !recent]),
    ...latestFiles.map((path) => [`└ ${path}`, "muted", true]),
    ...(!commands.length && !files.length ? [[t("暂无已保存的工具记录"), "faint"]] : []),
    ...(evidence.some((item) => item?.unreadable) ? [[t("部分工具记录无法读取"), "amber"]] : []),
    ...(latestCommands.length < commands.length ||
    latestFiles.length < files.length ||
    evidence.some((item) => item?.truncated)
      ? [[t("仅显示部分工具记录"), "faint"]]
      : []),
  ];
}

export function workbenchDetails(board, row, t, locale, plain) {
  const timedState = (task) =>
    `${t(state(task.state))} · ${displayTime(task.updated_at ?? task.created_at, locale, t)}`;
  const wrapped = (text) => [text, "muted", true];
  switch (board) {
    case "sessions": {
      const latest = row.recent_tasks ?? [];
      return [
        [plain(row.thread_id ? row.name : row.session_name), "strong"],
        wrapped([bridgeOpenStatus(row, t), row.owner_short, plain(row.antigravity?.title)].filter(Boolean).join(" · ")),
        wrapped(row.thread_id ? `codex://threads/${row.thread_id}` : t("待绑定")),
        wrapped(row.workspace || t("未知")),
        [
          [`[${mode(row.execution_mode)}]`, t(row.busy ? "忙" : row.thread_id ? "空闲" : "未绑定"), row.branch]
            .filter(Boolean)
            .join(" · "),
          row.busy ? "amber" : "green",
        ],
        ...(row.thread_id ? [wrapped(cliModelText(row, t))] : []),
        ...(row.busy_reasons?.map((reason) => [t(reason), "amber", true]) ?? []),
        [t("最近任务"), "accent"],
        ...latest.map((task) => [`${timedState(task)} · ${plain(task.summary) || t("无摘要")}`, "text"]),
        ...(!latest.length ? [[t("暂无近期记录"), "faint"]] : []),
        ...evidenceLines(
          latest.map((task) => task.evidence),
          t,
          true,
        ),
      ];
    }
    case "tasks":
      return [
        [`${timedState(row)} · [${mode(row.execution_mode)}]`, "strong", true],
        wrapped(
          t(
            "绑定会话 {0}",
            [taskSession(row), row.thread_id && `codex://threads/${row.thread_id}`].filter(Boolean).join(" · "),
          ),
        ),
        wrapped(t("摘要 {0}", plain(row.summary || row.detail) || t("无摘要"))),
        wrapped(t("报告 {0}", row.report_file ?? t("未导出"))),
        ...evidenceLines([row.evidence], t, false),
      ];
    case "threads":
      return [
        [plain(row.name) || t("未命名会话"), "strong"],
        ...rowDetails(board, row, t, locale).map(wrapped),
        ...(row.workspace ? [wrapped(row.workspace)] : []),
      ];
    case "models":
      return [[row.model, "strong"], ...rowDetails(board, row, t, locale).map(wrapped)];
    case "worktrees":
      return [
        [row.branch || t("分离 HEAD"), "strong"],
        ...rowDetails(board, row, t, locale).slice(0, 3).map(wrapped),
        ...(row.dirty_files.length
          ? [[t("脏文件"), "accent"], ...row.dirty_files.map((file) => wrapped(`${file.status} ${file.path}`))]
          : []),
        ...(row.dirty_files_truncated ? [[t("仅显示部分脏文件"), "faint"]] : []),
        [t("占用者"), "accent"],
        ...(row.occupants?.length
          ? row.occupants.map((item) =>
              wrapped(
                [
                  item.session_name,
                  isOpenCodeOwner(item.owner) ? item.owner : item.owner?.slice(0, 8),
                  item.task_id?.slice(0, 8),
                  item.state && t(state(item.state)),
                ]
                  .filter(Boolean)
                  .join(" · "),
              ),
            )
          : [[t("无已定位的占用者"), "faint"]]),
      ];
  }
}
