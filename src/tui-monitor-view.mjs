import { basename } from "node:path";
import { clipLine, textWidth, wrapLine } from "./tui-terminal.mjs";
import { reportGlowMs } from "./tui-monitor.mjs";

export const monitorPhrases = {
  调度星图: "Dispatch map",
  "1 个对话": "1 Chat",
  "{0} 个对话": "{0} Chats",
  "1 个会话": "1 Session",
  "{0} 个会话": "{0} Sessions",
  "{0} 运行中 · {1} 待确认": "{0} Running · {1} Pending",
  当前工作区暂无会话: "No sessions in this workspace",
  会话详情: "Session Details",
  实时动态: "Live activity",
  暂无新动态: "No recent events",
  选择会话查看进度: "Select a session to see progress",
  本地实时: "Local live",
  演示回放: "Demo playback",
  返回实时: "Back to live",
  暂停动画: "Pause animation",
  继续动画: "Resume animation",
  动画已暂停: "Animation paused",
  刷新监控: "Refresh monitor",
  未命名会话: "Unnamed session",
  "工作目录 {0}": "Directory {0}",
  "分支 {0}": "Branch {0}",
  "会话 {0}": "Session {0}",
  实时操作: "Live operations",
  执行计划: "Execution plan",
  "步骤 {0}/{1}": "Step {0}/{1}",
  最近结果: "Latest Result",
  "{0} 条命令 · {1} 个文件": "{0} commands · {1} files",
  "{0} 条命令 · {1} 个已改文件": "{0} commands · {1} changed files",
  已收到结果: "Result received",
  已派发任务: "Task dispatched",
  "派发任务至 {0}": "Dispatched task to {0}",
  开始执行: "Started execution",
  新操作: "New operation",
  等待确认: "Awaiting confirmation",
  已回报结果: "Result reported",
  等待发送草稿: "Waiting to send draft",
  等待批准命令: "Waiting for command approval",
  等待批准操作: "Waiting for operation approval",
  等待批准文件修改: "Waiting for file-change approval",
  等待授予权限: "Waiting for permission",
  正在派发: "Dispatching",
  派发状态待确认: "Dispatch unconfirmed",
  等待回答问题: "Waiting for an answer",
  文件操作: "File operation",
  命令执行: "Command execution",
  工具调用: "Tool call",
  "修改 {0} 个文件": "Changed {0} files",
};

const statuses = {
  idle: ["空闲", "faint", "○"],
  dispatching: ["正在派发", "accent", "›"],
  dispatch_unknown: ["派发状态待确认", "amber", "!"],
  queued: ["排队中", "accent", "›"],
  awaiting_send: ["等待发送草稿", "amber", "!"],
  running: ["运行中", "green", "●"],
  finishing: ["收尾中", "green", "‹"],
  waiting_approval: ["等待批准命令", "amber", "!"],
  waiting_user_input: ["等待回答问题", "amber", "!"],
  reported: ["已汇报", "green", "✓"],
  failed: ["失败", "red", "×"],
  interrupted: ["已中断", "red", "×"],
  no_report: ["无文字报告", "muted", "○"],
  cancelled: ["已取消", "muted", "○"],
  dismissed: ["已停止跟踪", "muted", "○"],
};
const eventStyles = {
  dispatch: ["已派发任务", "accent", "›"],
  working: ["开始执行", "green", "●"],
  operation: ["新操作", "accent", "✦"],
  attention: ["等待确认", "amber", "!"],
  report: ["已回报结果", "green", "✓"],
};
const spinner = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const live = new Set([
  "dispatching",
  "dispatch_unknown",
  "queued",
  "awaiting_send",
  "running",
  "finishing",
  "waiting_approval",
  "waiting_user_input",
]);
const timing = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});
const flightMs = 1500;
const receptionMs = reportGlowMs;
const connectorWidth = 8;
const trails = {
  dark: { accent: ["#254a7e", "#5b9df5", "#b5dbff"], green: ["#225f59", "#46b8a0", "#a3f5d2"] },
  light: { accent: ["#92afd9", "#4b74af", "#124c9a"], green: ["#81bcac", "#398d77", "#116852"] },
};

function topology(snapshot) {
  return (snapshot?.managers ?? []).flatMap((manager) =>
    (manager.workers ?? []).map((worker) => ({ manager, worker })),
  );
}

function milliseconds(value) {
  return typeof value === "number" ? value : Date.parse(value ?? "");
}

function elapsed(startedAt, now) {
  const seconds = Math.floor((now - milliseconds(startedAt)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

function workerName(worker, t) {
  return worker.label || worker.branch || worker.session || t("未命名会话");
}

function sessionTotals(t, count, running, pending) {
  const sessions = t(count === 1 ? "1 个会话" : "{0} 个会话", count);
  return `${sessions} · ${t("{0} 运行中 · {1} 待确认", running, pending)}`;
}

function workerStatus(worker, t, phase = 0) {
  const [label, role, icon] = statuses[worker.state] ?? statuses.idle;
  const attention = worker.attention && !Object.hasOwn(statuses, worker.attention) ? worker.attention : null;
  return [t(attention || label), role, worker.state === "running" ? spinner[phase % spinner.length] : icon];
}

function operationLabel(operation, t) {
  if (operation.type === "fileChange") {
    const count = /^Files changed: ([0-9]+)$/u.exec(operation.summary ?? "")?.[1];
    return `✎ ${count ? t("修改 {0} 个文件", count) : operation.summary || t("文件操作")}`;
  }
  if (operation.type === "commandExecution") return `❯ ${operation.summary || t("命令执行")}`;
  return `◇ ${operation.summary || t("工具调用")}`;
}

function actionBar(frame, state, { x, y, w }) {
  const labels = [
    state.monitor.demo ? "返回实时" : "演示回放",
    state.monitor.paused ? "继续动画" : "暂停动画",
    "刷新监控",
  ];
  const icons = ["▷", "Ⅱ", "↻"];
  const translated = labels.map((label) => state.t(label));
  const required = translated.reduce((width, label) => width + textWidth(label) + 5, 0) - 1;
  let left = x;
  for (const [index, label] of (required <= w ? translated : icons).entries()) {
    const selected = state.focus.area === "monitor-actions" && state.focus.index === index;
    const active = selected || (index === 0 && state.monitor.demo) || (index === 1 && state.monitor.paused);
    const surface = active ? "select" : "panel";
    const cells = textWidth(label) + 4;
    frame.put(y, left, `‹ ${label} ›`, active ? "accent" : "text", surface, cells);
    frame.target(y, left, cells, ["monitor-action", index]);
    left += cells + 1;
  }
}

function visibleRows(entries, scroll, workerId, height, stride) {
  if (!entries.length || height < 2) return [];
  const selected = entries.findIndex(({ worker }) => worker.id === workerId);
  scroll.index = selected < 0 ? Math.min(scroll.index, entries.length - 1) : selected;
  let start = Math.min(scroll.offset, scroll.index);
  let cells = 0;
  for (let index = scroll.index; index >= start; index--) {
    const manager = entries[index].manager;
    cells += stride + (index === scroll.index || entries[index + 1].manager !== manager ? 1 : 0);
    if (cells > height && index < scroll.index) {
      start = index + 1;
      break;
    }
  }
  scroll.offset = start;

  const rows = [];
  let lastManager;
  let line = 0;
  for (let index = start; index < entries.length; index++) {
    const entry = entries[index];
    const group = entry.manager !== lastManager;
    if (line + Number(group) + stride > height) break;
    if (group) line++;
    const last = entries[index + 1]?.manager !== entry.manager;
    rows.push({ ...entry, index, group, line, last });
    line += stride;
    lastManager = entry.manager;
  }
  return rows;
}

function pulse(frame, state, worker, { x, y, width, surface }, recent) {
  const { now, frame: phase = 0, paused } = state.monitor;
  const eventAge = recent ? now - milliseconds(recent.time) : Infinity;
  const movingEvent = eventAge >= 0 && eventAge < flightMs && ["dispatch", "report"].includes(recent.type);
  let role = "border";
  let position = 0;
  let direction = 1;
  let head = "▶";
  if (movingEvent) {
    direction = recent.type === "report" ? -1 : 1;
    position = Math.min(width - 1, Math.floor((eventAge * width) / flightMs));
    role = direction < 0 ? "green" : "accent";
  } else if (worker.state === "running") {
    position = phase % width;
    role = "green";
    head = "◆";
  } else if (["dispatching", "queued"].includes(worker.state)) {
    position = phase % width;
    role = "accent";
  } else if (worker.state === "finishing") {
    position = phase % width;
    direction = -1;
    role = "green";
  } else if (worker.attention || ["awaiting_send", "waiting_approval", "waiting_user_input"].includes(worker.state)) {
    position = width - 1;
    role = "amber";
    head = phase % 6 < 3 ? "◆" : "◇";
  }
  if (direction < 0) {
    position = width - position - 1;
    head = "◀";
  }
  frame.put(y, x, "─".repeat(width), role === "amber" ? "amber" : "border", surface, width);
  if (role === "border") return;
  const shades = trails[state.settings.theme === "clean-light" ? "light" : "dark"][role];
  if (shades && !paused) {
    for (let trail = 2; trail >= 1; trail--) {
      const offset = position - direction * trail;
      if (offset >= 0 && offset < width)
        frame.put(y, x + offset, trail === 1 ? "━" : "·", role, surface, 1, shades[2 - trail]);
    }
  }
  frame.put(y, x + position, head, role, surface, 1, shades?.[2]);
}

function drawBubbles(frame, y, x, w, surface, bubbles) {
  if (w < 6) return;
  const visible = bubbles.slice(0, Math.max(1, Math.floor(w / 11)));
  let left = x;
  for (const [index, [bubble, role]] of visible.entries()) {
    const remaining = visible.length - index - 1;
    const width = x + w - left - 11 * remaining;
    const span = `‹ ${clipLine(bubble, width - 4)} ›`;
    left += frame.put(y, left, span, role, surface, width) + 1;
  }
}

function workerBubbles(worker, t, reporting) {
  if (reporting && worker.report) {
    const counts = t("{0} 条命令 · {1} 个文件", worker.report.commandCount ?? 0, worker.report.fileCount ?? 0);
    return [[`✓ ${t("已汇报")} · ${counts}`, "green"]];
  }
  const bubbles = [];
  const operation = worker.progress?.operations?.[0];
  const file = worker.progress?.files?.[0];
  const steps = worker.progress?.plan?.steps;
  if (operation) bubbles.push([operationLabel(operation, t), "accent"]);
  if (file) bubbles.push([`✎ ${file}`, "green"]);
  if (steps?.length) {
    const finished = steps.filter((step) => step.status === "completed").length;
    const step = steps.some((item) => ["inProgress", "in_progress"].includes(item.status)) ? finished + 1 : finished;
    bubbles.push([`◉ ${t("步骤 {0}/{1}", step, steps.length)}`, "muted"]);
  }
  return bubbles;
}

function chart(frame, state, area, entries, workerEvents, managerReports) {
  const { x, y, w, h } = area;
  const { t, monitor, focus, settings } = state;
  if (h < 1) return 1;
  if (!entries.length) {
    frame.put(y, x + 1, t("当前工作区暂无会话"), "muted", "panel", w - 2);
    return 1;
  }
  const stride = h >= 9 && settings.density !== "compact" ? 2 : 1;
  const rows = visibleRows(entries, monitor.scroll, monitor.workerId, h, stride);
  for (const { manager, worker, index, group, line, last } of rows) {
    const at = y + line;
    if (group) {
      const reportAge = monitor.now - milliseconds(managerReports.get(manager.id)?.time);
      const received = reportAge >= flightMs && reportAge < receptionMs;
      const glyph = received && monitor.frame % 4 < 2 ? "◎" : "◉";
      frame.put(at - 1, x + 1, glyph, received ? "green" : "accent", "panel");
      const identity = manager.label?.replace(/^Antigravity · /u, "");
      const label = ["Antigravity", identity, manager.workspace, received && t("已收到结果")]
        .filter(Boolean)
        .join(" · ");
      const totals = sessionTotals(t, manager.workers.length, manager.runningCount ?? 0, manager.attentionCount ?? 0);
      const totalsWidth = textWidth(totals);
      const showTotals = !received && totalsWidth + 23 <= w;
      const maxLabel = w - 4 - (showTotals ? totalsWidth + 2 : 0);
      frame.put(at - 1, x + 3, label, received ? "green" : "strong", "panel", maxLabel);
      if (showTotals) frame.put(at - 1, x + w - totalsWidth - 1, totals, "muted", "panel", totalsWidth);
    }
    const selected = index === monitor.scroll.index;
    const surface = selected ? "select" : "panel";
    if (selected) frame.selected(at, x, w, focus.area === "monitor-list" ? "▍" : "›");
    frame.target(at, x, w, ["monitor-row", worker.id], at + stride - 1);
    const recent = workerEvents.get(worker.id);
    const reportAge = monitor.now - milliseconds(recent?.time);
    const reporting =
      worker.state === "reported" && recent?.type === "report" && reportAge >= 0 && reportAge < receptionMs;
    const [status, role, icon] = workerStatus(
      worker.state === "reported" && !reporting ? { state: "idle" } : worker,
      t,
      monitor.frame,
    );
    const length = Math.min(connectorWidth, Math.max(3, Math.floor(w / 8)));
    frame.put(at, x + 1, last ? "└" : "├", "border", surface, 1);
    pulse(frame, state, worker, { x: x + 2, y: at, width: length, surface }, recent);
    const start = x + length + 3;
    frame.put(at, start, icon, role, surface, 1);
    const clock = ["running", "finishing"].includes(worker.state) && elapsed(worker.startedAt, monitor.now);
    const statusText = [status, clock].filter(Boolean).join(" · ");
    const statusWidth = Math.max(3, Math.floor(w * 0.4));
    const shortStatus = clipLine(statusText, statusWidth);
    const stateX = x + w - 1 - textWidth(shortStatus);
    const titleWidth = Math.max(1, stateX - start - 3);
    const mode = worker.mode === "cli" ? "[CLI]" : "[App]";
    const title = workerName(worker, t);
    const bubbles = workerBubbles(worker, t, reporting);
    const badgeWidth = titleWidth >= 10 ? textWidth(mode) + 1 : 0;
    const bubbleSpace =
      stride === 1 && bubbles.length && titleWidth >= 24
        ? Math.min(reporting ? 34 : 21, Math.floor(titleWidth * 0.58))
        : 0;
    const cellWidth = frame.put(
      at,
      start + 2,
      title,
      selected ? "strong" : "text",
      surface,
      Math.max(1, titleWidth - badgeWidth - bubbleSpace),
    );
    if (badgeWidth) frame.put(at, start + 3 + cellWidth, mode, "muted", surface, textWidth(mode));
    if (stateX > start + 2) frame.put(at, stateX, shortStatus, role, surface, statusWidth);

    if (stride === 2) {
      if (!last) frame.put(at + 1, x + 1, "│", "border", "panel");
      const available = x + w - start - 1;
      if (bubbles.length) drawBubbles(frame, at + 1, start, available, "panel", bubbles);
      else {
        const context = [worker.directory && basename(worker.directory), worker.session].filter(Boolean).join(" · ");
        if (context) frame.put(at + 1, start, context, "muted", "panel", available);
      }
    } else if (bubbles.length && badgeWidth) {
      const bubbleX = start + cellWidth + textWidth(mode) + 4;
      drawBubbles(frame, at, bubbleX, stateX - bubbleX - 1, surface, bubbles);
    }
  }
  return Math.max(1, rows.length);
}

function selectedDetails(worker, t, now) {
  if (!worker) return [[t("选择会话查看进度"), "faint"]];
  const [label, role, icon] = workerStatus(worker, t);
  const mode = worker.mode === "cli" ? "[CLI]" : "[App]";
  const timer = live.has(worker.state) && elapsed(worker.startedAt, now);
  const details = [[`${workerName(worker, t)} ${mode} · ${icon} ${label}${timer ? ` · ${timer}` : ""}`, role]];
  const { progress, report } = worker;
  if (progress) {
    const operations = progress.operations ?? [];
    if (operations.length) details.push([t("实时操作"), "accent"]);
    for (const operation of operations) details.push([operationLabel(operation, t), "text", true]);
    if (progress.plan?.steps?.length) {
      details.push([t("执行计划"), "accent"]);
      for (const { step, status } of progress.plan.steps) {
        const mark = status === "completed" ? "✓" : ["inProgress", "in_progress"].includes(status) ? "›" : "·";
        details.push([`${mark} ${step}`, mark === "✓" ? "green" : "muted", true]);
      }
    }
    if (progress.commandCount || progress.files?.length) {
      details.push([
        t("{0} 条命令 · {1} 个已改文件", progress.commandCount ?? 0, progress.files?.length ?? 0),
        "muted",
      ]);
      for (const path of progress.files ?? []) details.push([`✎ ${path}`, "text", true]);
    }
  }
  if (report) {
    details.push(
      [t("最近结果"), "accent"],
      [t("{0} 条命令 · {1} 个文件", report.commandCount ?? 0, report.fileCount ?? 0), "green"],
    );
    if (report.summary) details.push([report.summary, "text", true]);
    for (const { command, exitCode } of report.commands ?? []) {
      details.push([
        `❯ ${command}${exitCode == null ? "" : ` · ${t("退出码 {0}", exitCode)}`}`,
        exitCode ? "amber" : "muted",
        true,
      ]);
    }
    for (const path of report.files ?? []) details.push([`✎ ${path}`, "muted", true]);
  }
  if (worker.branch) details.push([t("分支 {0}", worker.branch), "muted", true]);
  if (worker.directory) details.push([t("工作目录 {0}", worker.directory), "muted", true]);
  const session = [worker.session, worker.threadTitle || worker.threadCode].filter(Boolean).join(" · ");
  if (session) details.push([t("会话 {0}", session), "muted", true]);
  return details;
}

function drawDetails(frame, state, area, worker) {
  const { x, y, h, w } = area;
  if (h <= 0) return;
  const { t, monitor, focus } = state;
  const details = selectedDetails(worker, t, monitor.now);
  const lines = details.flatMap(([line, role, wrap]) =>
    (wrap ? wrapLine(line, w) : [line]).map((text) => [text, role]),
  );
  const needsScroll = lines.length > h && h > 1;
  const capacity = needsScroll ? h - 1 : h;
  const scroll = monitor.detailScroll;
  scroll.page = capacity;
  scroll.max = Math.max(0, lines.length - capacity);
  scroll.offset = Math.min(scroll.max, scroll.offset);
  for (const [index, [line, role]] of lines.slice(scroll.offset, scroll.offset + capacity).entries()) {
    frame.put(y + index, x, line, role, "panel", w);
  }
  if (needsScroll) {
    const label = t("↑↓ 滚动信息 {0}/{1}", scroll.offset + 1, scroll.max + 1);
    frame.put(y + h - 1, x, label, focus.area === "monitor-detail" ? "accent" : "faint", "panel", w);
  }
  frame.target(y, x, w, ["monitor-detail"], y + h - 1);
}

function drawEvents(frame, t, { x, y, h, w }, events, entries) {
  if (h <= 0) return;
  const visible = events
    .filter((event) => Object.hasOwn(eventStyles, event.type))
    .slice(-h)
    .reverse();
  if (!visible.length) frame.put(y, x, t("暂无新动态"), "faint", "panel", w);
  const byId = new Map(entries.map(({ worker }) => [worker.id, worker]));
  for (const [index, event] of visible.entries()) {
    const [label, role, icon] = eventStyles[event.type];
    const stamp = milliseconds(event.time);
    const time = Number.isFinite(stamp) ? timing.format(stamp) : "--:--:--";
    const worker = byId.get(event.workerId);
    const name = worker && workerName(worker, t);
    const text =
      event.type === "dispatch" && name
        ? t("派发任务至 {0}", name)
        : [t(label), name, event.type === "operation" && event.label].filter(Boolean).join(" · ");
    frame.put(y + index, x, time, "faint", "panel", w);
    frame.put(y + index, x + 9, icon, role, "panel", w - 9);
    frame.put(y + index, x + 11, text, "text", "panel", w - 11);
  }
}

export function renderMonitor(frame, state, { x, w, h, columns }) {
  const top = 4;
  const bottom = h - 5;
  const height = bottom - top + 1;
  const { t, monitor, focus } = state;
  const entries = topology(monitor.snapshot);
  const managers = monitor.snapshot?.managers ?? [];
  const events = monitor.snapshot?.events ?? [];
  const workerEvents = new Map();
  const managerReports = new Map();
  for (const event of events) {
    if (["dispatch", "report"].includes(event.type)) workerEvents.set(event.workerId, event);
    if (event.type === "report") managerReports.set(event.managerId, event);
  }
  const selected =
    entries.find(({ worker }) => worker.id === monitor.workerId) ?? entries[monitor.scroll.index] ?? entries[0];
  const wide = columns >= 96 && height >= 9;
  const usable = w - 1;
  const left = wide ? Math.round((usable * state.splitRatio) / 100) : w;
  const divider = x + left;
  const chats = t(managers.length === 1 ? "1 个对话" : "{0} 个对话", managers.length);
  const totals = sessionTotals(
    t,
    entries.length,
    managers.reduce((sum, manager) => sum + (manager.runningCount ?? 0), 0),
    managers.reduce((sum, manager) => sum + (manager.attentionCount ?? 0), 0),
  );
  const stat = `${chats} · ${totals}`;
  const presence = t(monitor.demo ? "演示回放" : "本地实时");
  const title = `${t("调度星图")} · ${presence}${monitor.paused ? ` · ${t("动画已暂停")}` : ""}`;
  frame.box(x, top, left, height, title, focus.area === "monitor-list");
  if (height < 4) return { page: 1 };
  frame.put(top + 1, x + 2, stat, "muted", "panel", left - 4);
  actionBar(frame, state, { x: x + 2, y: bottom - 1, w: left - 4 });
  const listY = top + 2;
  if (wide) {
    const rightX = divider + 1;
    const right = w - left - 1;
    const eventHeight = Math.min(7, Math.max(3, Math.floor(height / 3)));
    const detailHeight = height - eventHeight;
    const eventY = top + detailHeight;
    frame.box(rightX, top, right, detailHeight, t("会话详情"), focus.area === "monitor-detail");
    frame.box(rightX, eventY, right, eventHeight, t("实时动态"));
    const dividerRole = state.dragging || state.overDivider ? "accent" : "border";
    for (let y = top + 1; y < bottom; y++) frame.put(y, divider, "│", dividerRole, "panel");
    frame.put(Math.floor((top + bottom) / 2), divider, "↔", "accent", state.dragging ? "select" : "panel");
    frame.target(top + 1, divider, 1, ["split"], bottom - 1);
    const page = chart(
      frame,
      state,
      { x: x + 1, y: listY, w: left - 2, h: bottom - listY - 1 },
      entries,
      workerEvents,
      managerReports,
    );
    drawDetails(frame, state, { x: rightX + 2, y: top + 1, w: right - 4, h: detailHeight - 2 }, selected?.worker);
    drawEvents(frame, t, { x: rightX + 2, y: eventY + 1, w: right - 4, h: eventHeight - 2 }, events, entries);
    return { page, split: { x, divider, usable, top: top + 1, bottom: bottom - 1 } };
  }

  const available = bottom - 1 - listY;
  const eventHeight = available >= 8 ? 2 : available >= 5 ? 1 : 0;
  const detailHeight = Math.min(7, Math.max(0, Math.floor((available - eventHeight - 2) * 0.52)));
  const listHeight = Math.max(
    0,
    available - detailHeight - eventHeight - Number(detailHeight > 0) - Number(eventHeight > 0),
  );
  const page = chart(
    frame,
    state,
    { x: x + 1, y: listY, w: w - 2, h: listHeight },
    entries,
    workerEvents,
    managerReports,
  );
  if (detailHeight > 0) {
    const detailY = listY + listHeight;
    frame.put(
      detailY,
      x + 2,
      `─ ${t("会话详情")} `,
      focus.area === "monitor-detail" ? "accent" : "border",
      "panel",
      w - 4,
    );
    drawDetails(frame, state, { x: x + 2, y: detailY + 1, w: w - 4, h: detailHeight }, selected?.worker);
  }
  if (eventHeight > 0) {
    const eventY = bottom - 2 - eventHeight;
    frame.put(eventY, x + 2, `─ ${t("实时动态")} `, "border", "panel", w - 4);
    drawEvents(frame, t, { x: x + 2, y: eventY + 1, w: w - 4, h: eventHeight }, events, entries);
  }
  return { page };
}
