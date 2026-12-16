import { basename } from "node:path";
import {
  bridgeActivity,
  bridgeOpenStatus,
  cleanupText,
  cliModelText,
  displayTime,
  tabs,
  taskSession,
  workbenchDetails,
} from "./tui-display.mjs";
import { themes } from "./tui-settings.mjs";
import { createCanvas } from "./tui-frame.mjs";
import { artHeight, drawLogo } from "./tui-art.mjs";
import { imageBrightness } from "./tui-background.mjs";
import manifest from "../package.json" with { type: "json" };
import { clipLine, textWidth, wrapLine } from "./tui-terminal.mjs";
import { renderMonitor } from "./tui-monitor-view.mjs";

export const actions = {
  sessions: [
    ["绑定会话", "chooseThread"],
    ["切换模式", "mode"],
    ["解绑", "unbind"],
    ["归档会话", "archiveSession"],
    ["已归档", "archivedSessions"],
    ["切换模型", "model"],
  ],
  tasks: [
    ["重开草稿", "resume"],
    ["停止跟踪", "dismiss"],
  ],
  threads: [
    ["绑定到桥接会话", "chooseThread"],
    ["复制链接", "copy"],
    ["切换目录", "directory"],
  ],
  models: [
    ["复制模型 ID", "copy"],
    ["复制强度", "effort"],
    ["应用到会话", "applyModel"],
  ],
  worktrees: [
    ["复制路径", "copy"],
    ["清理参考", "cleanup"],
    ["清理失效记录", "pruneWorktrees"],
  ],
};

export const topActions = [
  ["绑定会话", "bind"],
  ["查看会话", "sessions"],
  ["Worktree", "worktrees"],
  ["设置", "settings"],
  ["实时监控", "monitor"],
];
const scopeLabels = { project: "项目配置", global: "全局配置", explicit: "显式配置" };

const taskStates = {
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
  no_report: "无文字报告",
  cancelled: "已取消",
  dismissed: "已停止跟踪",
};

function plain(value) {
  return String(value ?? "")
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .replace(/(^|\n)\s*(?:#{1,6}\s+|>\s+|[*+-]\s+|\d+\.\s+)/gu, "$1")
    .replace(/(\*\*|__|~~|[\x60])([^*\x60\n]+?)\1/gu, "$2")
    .replace(/(?<![\p{L}\p{N}])([*_])([^*_\n]+)\1(?![\p{L}\p{N}])/gu, "$2")
    .replace(/\s+/gu, " ")
    .trim();
}

function rowContent(board, row, t, locale, compact) {
  const chip = row.execution_mode === "cli" ? "[CLI]" : "[App]";
  switch (board) {
    case "sessions": {
      const identity = [row.session_name, row.owner_short].filter(Boolean).join(" · ");
      const title = row.thread_id ? row.name : identity;
      const model = row.thread_id && cliModelText(row, t);
      const subtitle = model ? [model, identity].join("  ·  ") : bridgeActivity(row);
      const chips = [
        [bridgeOpenStatus(row, t), row.antigravity?.status === "active" ? "accent" : "faint"],
        [chip, "muted"],
        [
          "● " + t(row.busy ? "忙" : row.thread_id ? "空闲" : "未绑定"),
          row.busy ? "amber" : row.thread_id ? "green" : "faint",
        ],
      ];
      if (compact && model) chips.splice(1, 0, [model, "muted"]);
      return [title, subtitle, chips];
    }
    case "tasks":
      return [
        row.summary || row.session_name,
        [taskSession(row), displayTime(row.updated_at ?? row.created_at, locale, t)].filter(Boolean).join(" · "),
        [
          [chip, "muted"],
          [
            "● " + t(taskStates[row.state] ?? row.state),
            row.state === "failed" ? "red" : row.state === "reported" ? "green" : "amber",
          ],
        ],
      ];
    case "threads":
      return [row.name || t("未命名会话"), displayTime(row.updated_at, locale, t), [[row.source ?? "", "muted"]]];
    case "models":
      return [
        row.model,
        row.supported_reasoning_efforts.join(" / "),
        row.is_default ? [["● " + t("默认"), "green"]] : [],
      ];
    case "worktrees":
      return [
        row.branch || t("分离 HEAD"),
        row.path,
        [
          [
            row.cleanup_ready ? "● " + t("可清理") : "● " + cleanupText(row, t).split(t("、"))[0],
            row.cleanup_ready ? "green" : "muted",
          ],
        ],
      ];
  }
}

export const settingGroups = [
  ["◈", "外观与主题"],
  ["▧", "背景壁纸"],
  ["✦", "徽标样式"],
  ["⊞", "界面与语言"],
  ["↺", "重置与关于"],
];

function range(scroll, length, capacity) {
  scroll.index = Math.max(0, Math.min(length - 1, scroll.index));
  scroll.offset = Math.min(
    Math.max(0, length - capacity),
    Math.max(0, scroll.index - capacity + 1, Math.min(scroll.offset, scroll.index)),
  );
  return scroll.offset;
}

function capsule(frame, y, x, label, limit, level, hit, base = "panel") {
  const text = clipLine(label, limit - 4);
  const width = textWidth(text) + 4;
  if (limit < 5) return 0;
  const surface = level ? (base === "popup" ? "popupSelect" : "select") : base;
  frame.put(y, x, "‹", level ? "accent" : "border", surface);
  frame.put(y, x + 1, ` ${text} `, level ? "strong" : "text", surface);
  frame.put(y, x + width - 1, "›", level ? "accent" : "border", surface);
  if (hit) frame.target(y, x, width, hit);
  return width;
}

function capsuleRows(entries, w) {
  const rows = [[]];
  let used = 0;
  for (const entry of entries) {
    const size = Math.min(w, textWidth(entry.label) + 4);
    if (used && used + size > w) {
      rows.push([]);
      used = 0;
    }
    rows.at(-1).push({ ...entry, offset: used });
    used += size + 1;
  }
  return rows;
}

function drawCapsuleRows(frame, rows, x, y, w) {
  for (const [row, entries] of rows.entries()) {
    for (const { label, hit, active, offset } of entries) {
      capsule(frame, y + row, x + offset, label, w - offset, active, hit);
    }
  }
}

function capsules(frame, entries, x, y, w, maxRows = 1) {
  drawCapsuleRows(frame, capsuleRows(entries, w).slice(0, maxRows), x, y, w);
}

function header(frame, state, { x, w }) {
  const { t, board, focus, hover } = state;
  const brand = "+ agydex";
  frame.put(1, x, brand, "brand");
  frame.target(1, x, textWidth(brand), ["command", "home"]);
  const mode = state.defaultMode === "cli" ? "[CLI]" : "[App]";
  const info =
    board === "monitor"
      ? t(state.monitor.demo ? "演示回放" : "实时监控")
      : t("已绑定 {0} · 默认 {1}", state.boundCount ?? "…", mode);
  const badges = Math.min(textWidth(info) + 4, w - 11);
  frame.put(1, x + w - badges, "●", "accent");
  frame.put(1, x + w - badges + 2, info, "muted", "base", badges - 2);
  const directory = [basename(state.workspace), state.branch].filter(Boolean).join(" / ");
  const source = state.scope && t(scopeLabels[state.scope]);
  frame.put(1, x + 11, [directory, source].filter(Boolean).join(" · "), "faint", "base", w - badges - 12);
  if (board === "home" && !state.settings.homeButtons) return;
  const current = board === "threads" ? "bind" : board === "theme" ? "settings" : board;
  const narrow = ["↗", "≡", "⌘", "⚙", "◉"];
  const fullWidth = topActions.reduce((width, [label]) => width + textWidth(t(label)) + 5, -1);
  capsules(
    frame,
    topActions.map(([label, target], index) => ({
      label: w >= fullWidth ? t(label) : narrow[index],
      active: current === target || (focus.area === "top" && focus.index === index) || hover === index,
      hit: ["top", index],
    })),
    x,
    2,
    w,
    2,
  );
}

function home(frame, state, { x, w, h }) {
  const { t } = state;
  const available = Math.max(0, h - 15);
  const logo = state.logoFor(w - 4, available);
  const artwork = artHeight(logo, w - 4, available);
  const top = Math.max(4, Math.floor((h - artwork - 9) / 2));
  drawLogo(frame, logo, x + 2, top, w - 4, artwork, state.settings.theme);
  if (artwork) frame.center(top + artwork, t("在终端里管理 Codex 桥接"), "muted", x, w);
  const y = h - 4;
  const barWidth = Math.min(w - 4, Math.max(48, Math.floor(w * 0.74)));
  const barX = x + Math.floor((w - barWidth) / 2);
  const tip = t("Tips: 输入 / 浏览命令，Tab 聚焦顶部入口");
  const tipLength = Math.min(w - 4, textWidth(tip) + 2);
  const tipX = x + Math.floor((w - tipLength) / 2);
  if (y - 2 > top + artwork) {
    frame.center(
      y - 2,
      [state.workspace, state.defaultMode === "cli" ? "[CLI]" : "[App]"].join("  ·  "),
      "muted",
      x + 2,
      w - 4,
    );
    frame.put(y - 1, tipX, "●", "amber");
    frame.put(y - 1, tipX + 2, tip, "faint", "base", tipLength - 2);
  }
  return { x: barX, y, w: barWidth, logoNotice: logo.notice };
}

function renderList(frame, state, { x, y, w, h }, condensed) {
  const { t, board, scroll } = state;
  const stride = condensed || state.settings.density === "compact" ? 1 : 2;
  const capacity = Math.max(1, Math.floor((h + stride - 1) / stride));
  const offset = range(scroll, state.rows.length, capacity);
  if (!state.rows.length) {
    let message = "没有匹配记录";
    if (state.active) message = "正在读取…";
    else if (board === "sessions" && !state.query && !state.showUnbound) {
      message = state.boundCount ? "暂无可显示的桥接绑定" : "暂无已绑定的桥接会话";
    }
    frame.put(y, x + 1, t(message), "muted", "panel", w - 2);
  }
  for (let i = 0; i < capacity; i++) {
    const index = offset + i;
    const row = state.rows[index];
    if (!row) break;
    const line = y + i * stride;
    const selected = index === scroll.index;
    const surface = selected ? "select" : "panel";
    if (selected) frame.selected(line, x, w, state.focus.area === "list" ? "▍" : "›");
    frame.target(line, x, w, ["row", index], Math.min(y + h - 1, line + stride - 1));
    const [title, secondary, chips] = rowContent(board, row, t, state.settings.language, stride === 1);
    const semantic = chips.find(([label]) => label.startsWith("●"));
    frame.put(line, x + 2, "●", semantic?.[1] ?? "accent", surface);
    let right = x + w - 1;
    for (const [label, role] of chips.toReversed()) {
      const value = clipLine(label.replace(/^● /u, ""), Math.floor(w / 3));
      const size = textWidth(value);
      if (!size || right - size < x + 15) continue;
      right -= size;
      frame.put(line, right, value, role, surface);
      right--;
    }
    const labelWidth = Math.max(1, right - x - 3);
    frame.put(line, x + 4, plain(title), selected ? "strong" : "text", surface, labelWidth);
    if (secondary && stride === 2 && line + 1 < y + h) {
      frame.put(line + 1, x + 3, "└ " + plain(secondary), "muted", "panel", w - 5);
    }
  }
  return capacity;
}

function detailPanel(frame, state, { x, y, w, h }) {
  if (h < 1) return;
  const { t, board, detailScroll } = state;
  const row = state.rows[state.scroll.index];
  const details = row
    ? workbenchDetails(board, row, t, state.settings.language, plain)
    : [[t("选中记录查看详情"), "faint"]];
  const lines = details.flatMap(([text, role, wrap]) =>
    (wrap ? wrapLine(text, w) : [text]).map((line) => [line, role]),
  );
  const scrollable = lines.length > h && h >= 2;
  const capacity = scrollable ? h - 1 : h;
  detailScroll.page = capacity;
  detailScroll.max = Math.max(0, lines.length - capacity);
  detailScroll.offset = Math.min(detailScroll.max, detailScroll.offset);
  for (const [index, [line, role]] of lines.slice(detailScroll.offset, detailScroll.offset + capacity).entries()) {
    frame.put(y + index, x, line, role, "panel", w);
  }
  if (scrollable) {
    frame.put(
      y + h - 1,
      x,
      t("↑↓ 滚动信息 {0}/{1}", detailScroll.offset + 1, detailScroll.max + 1),
      state.focus.area === "info" ? "accent" : "faint",
      "panel",
      w,
    );
  }
  frame.target(y, x - 1, w + 2, ["info"], y + h - 1);
}

function workbench(frame, state, { x, w, h, columns }) {
  const { t, board } = state;
  const top = 4;
  const bottom = h - 5;
  const height = bottom - top + 1;
  const wide = columns >= 96;
  const title = t(tabs.find((tab) => tab.id === board).label);
  const usable = w - 1;
  const left = wide ? Math.round((usable * state.splitRatio) / 100) : w;
  const divider = x + left;
  const rightX = divider + 1;
  const right = w - left - 1;
  const info = [
    state.query && t("筛选 {0}", state.query),
    `${state.rows.length ? state.scroll.index + 1 : 0}/${state.rows.length}`,
    state.context,
  ]
    .filter(Boolean)
    .join("  ·  ");
  frame.box(x, top, left, height, title);
  const more = state.nextCursor ? t("还有下一页") + " ›" : "";
  const moreWidth = textWidth(more);
  frame.put(top + 1, x + 2, info, "muted", "panel", left - 5 - moreWidth);
  if (more) {
    const moreX = x + left - 2 - moreWidth;
    frame.put(top + 1, moreX, more, "accent", "panel", moreWidth);
    frame.target(top + 1, moreX, moreWidth, ["command", "next"]);
  }
  const selected = state.rows[state.scroll.index];
  const buttons = actions[board].map(([label, action], index) => ({
    label: t(
      board === "sessions" && action === "chooseThread" && selected?.thread_id
        ? "更换绑定"
        : board === "threads" && action === "chooseThread" && state.binding
          ? "绑定此会话"
          : label,
    ),
    hit: ["action", index],
    active: state.focus.area === "actions" && state.focus.index === index,
  }));
  const buttonWidth = (wide ? right : w) - 4;
  const buttonRows = capsuleRows(buttons, buttonWidth);
  const actionTop = bottom - buttonRows.length;
  const hasHistory = board === "sessions" && state.unboundCount > 0;
  const historyY = wide ? bottom - 1 : actionTop - 1;
  if (hasHistory && historyY > top + 1) {
    const label = state.showUnbound ? t("隐藏未绑定") : t("显示未绑定 ({0})", state.unboundCount);
    const width = frame.put(
      historyY,
      x + 2,
      `› ${label}`,
      state.focus.area === "history" ? "accent" : "muted",
      "panel",
      left - 4,
    );
    frame.target(historyY, x + 2, width, ["history"]);
  }
  if (wide) {
    frame.box(rightX, top, right, height, t("记录概览"), state.focus.area === "info");
    for (let y = top + 1; y < bottom; y++)
      frame.put(y, divider, "│", state.dragging || state.overDivider ? "accent" : "border", "panel");
    const handle = Math.floor((top + bottom) / 2);
    frame.put(handle, divider, "↔", "accent", state.dragging || state.overDivider ? "select" : "panel");
    frame.target(top + 1, divider, 1, ["split"], bottom - 1);
    frame.put(actionTop - 1, rightX + 2, "─".repeat(right - 4), "border", "panel");
    detailPanel(frame, state, { x: rightX + 2, y: top + 1, w: right - 4, h: actionTop - top - 2 });
    drawCapsuleRows(frame, buttonRows, rightX + 2, actionTop, buttonWidth);
    const page = renderList(frame, state, {
      x: x + 1,
      y: top + 3,
      w: left - 2,
      h: Math.max(1, height - 4 - Number(hasHistory)),
    });
    return { page, split: { x, divider, usable, top: top + 1, bottom: bottom - 1 } };
  }
  const detailY = top + 2 + Math.max(1, Math.min(4, Math.floor((actionTop - top - 3) / 3)));
  const listHeight = Math.max(1, Math.min(detailY, actionTop) - top - 2);
  const page =
    actionTop > top + 2 ? renderList(frame, state, { x: x + 1, y: top + 2, w: left - 2, h: listHeight }, true) : 1;
  const detailEnd = actionTop - Number(hasHistory);
  if (detailY + 1 < detailEnd) {
    const marker = state.focus.area === "info" ? "accent" : "border";
    frame.put(detailY, x + 2, "─".repeat(w - 4), marker, "panel");
    detailPanel(frame, state, { x: x + 2, y: detailY + 1, w: w - 4, h: detailEnd - detailY - 1 });
  }
  drawCapsuleRows(frame, buttonRows, x + 2, actionTop, buttonWidth);
  return { page };
}

function previewPanel(frame, state, x, y, w, h) {
  const { t, settings } = state;
  frame.box(x, y, w, h, t("实时预览"));
  const space = w - 6;
  const palette = themes[settings.theme];
  frame.put(y + 1, x + 3, "◆ " + t(palette.label), "accent", "panel", space);
  if (h < 8) return;
  const code = y + (h >= 18 ? 3 : 2);
  const session = code + 4;
  frame.put(code, x + 3, "const", "accent", "panel");
  frame.put(code, x + 9, "bridge = ", "text", "panel", space - 6);
  frame.put(code, x + 18, '"agydex"', "green", "panel", space - 15);
  frame.put(code + 1, x + 3, "− timeout: 30", "red", "panel", space);
  frame.put(code + 2, x + 3, "+ timeout: 60", "green", "panel", space);
  frame.put(session, x + 3, "●", "green", "panel");
  frame.put(session, x + 5, t("本地会话") + "  [CLI]", "text", "panel", space - 2);
  if (session + 1 < y + h - 1)
    capsules(frame, [{ label: t("切换模式"), active: true }, { label: t("解绑") }], x + 3, session + 1, space);
  const logoY = session + (h >= 18 ? 3 : 2);
  if (logoY < y + h - 1) frame.put(logoY, x + 3, t("徽标预览"), "muted", "panel", space);
  const available = y + h - logoY - 2;
  const logo = state.logoFor(space, available);
  drawLogo(frame, logo, x + 3, logoY + 1, space, available, settings.theme, true);
  return logo.notice;
}

function settingsView(frame, state, { x, w, h, columns }) {
  const { t, scroll, category } = state;
  const top = 4;
  const bottom = h - 6;
  const height = bottom - top + 1;
  const sidebar = columns >= 96 ? (columns >= 115 ? 27 : 20) : 0;
  const right = columns >= 70 ? Math.max(27, Math.floor(w * 0.33)) : 0;
  let mainX = x;
  let mainTop = top;
  const mainWidth = w - sidebar - (sidebar ? 1 : 0) - right - (right ? 1 : 0);
  if (sidebar) {
    frame.box(x, top, sidebar, height, t("设置分类"), state.focus.area === "categories");
    for (const [index, [icon, label]] of settingGroups.entries()) {
      const y = top + 2 + index * (height >= 13 ? 2 : 1);
      if (y >= bottom) break;
      const selected = index === category;
      if (selected) frame.selected(y, x + 1, sidebar - 2, ">");
      frame.put(
        y,
        x + 3,
        `${icon} ${t(label)}`,
        selected ? "strong" : "text",
        selected ? "select" : "panel",
        sidebar - 7,
      );
      frame.put(y, x + sidebar - 3, String(state.categoryCounts[index]), "faint", selected ? "select" : "panel", 2);
      frame.target(y, x + 1, sidebar - 2, ["category", index]);
    }
    mainX += sidebar + 1;
  } else {
    const short = ["主题", "壁纸", "徽标", "界面", "关于"];
    capsules(
      frame,
      settingGroups.map(([icon], index) => ({
        label: w >= 60 ? icon + " " + t(short[index]) : icon,
        hit: ["category", index],
        active: index === category,
      })),
      x,
      top,
      w,
      2,
    );
    mainTop += 2;
  }
  const mainHeight = bottom - mainTop + 1;
  frame.box(mainX, mainTop, mainWidth, mainHeight, t(settingGroups[category][1]));
  const logoNotice = right ? previewPanel(frame, state, mainX + mainWidth + 1, mainTop, right, mainHeight) : undefined;
  const inner = mainWidth - 4;
  const stride = mainHeight >= 10 ? 2 : 1;
  const capacity = Math.max(1, Math.floor((mainHeight - 3) / stride));
  const offset = range(scroll, state.rows.length, capacity);
  for (let i = 0; i < capacity; i++) {
    const index = offset + i;
    const item = state.rows[index];
    if (!item) break;
    const y = mainTop + 2 + i * stride;
    const active = index === scroll.index;
    const sx = mainX + 1;
    const surface = active ? "select" : "panel";
    if (active) frame.selected(y, sx, mainWidth - 2, ">");
    frame.target(y, sx, mainWidth - 2, ["row", index]);
    if (item.kind === "theme") {
      frame.put(y, mainX + 3, item.label, active ? "strong" : "text", surface, inner - 8);
      const swatch = themes[item.value];
      for (const [i, shade] of [swatch.accent, swatch.text, swatch.green].entries()) {
        frame.put(y, mainX + mainWidth - 8 + i, "█", ["accent", "text", "green"][i], surface, 1, shade);
      }
      if (item.checked) frame.put(y, mainX + mainWidth - 3, "✓", "green", surface);
    } else if (item.kind === "toggle") {
      const toggle = `[${item.enabled ? "● " : "○ "}${t(item.enabled ? "开启" : "关闭")}]`;
      frame.put(y, mainX + 3, item.label, active ? "strong" : "text", surface, inner - textWidth(toggle) - 3);
      frame.put(y, mainX + mainWidth - 2 - textWidth(toggle), toggle, item.enabled ? "green" : "muted", surface);
    } else if (item.kind === "slider") {
      const positions = 10;
      const brightnessIndex = imageBrightness.indexOf(state.settings.brightness);
      const thumb = Math.round((brightnessIndex * (positions - 1)) / (imageBrightness.length - 1));
      const track = mainX + mainWidth - 18;
      frame.put(y, mainX + 3, item.label, active ? "strong" : "text", surface, inner - 17);
      frame.put(y, track, "[", "muted", surface);
      for (let part = 0; part < positions; part++) {
        const cell = track + 1 + part;
        frame.put(y, cell, part === thumb ? "●" : "━", part <= thumb ? "accent" : "border", surface);
        frame.target(y, cell, 1, [
          "brightness",
          imageBrightness[Math.round((part * (imageBrightness.length - 1)) / (positions - 1))],
        ]);
      }
      frame.put(y, track + positions + 1, `] ${item.value}`, "muted", surface, 6);
    } else if (item.kind === "button") {
      capsule(frame, y, mainX + 3, item.label, inner - 1, active);
    } else {
      frame.put(y, mainX + 3, item.label, active ? "strong" : "text", surface, inner - 4);
      if (item.checked) frame.put(y, mainX + mainWidth - 3, "✓", "green", surface);
    }
    if (stride === 2) {
      const hint =
        item.kind === "theme"
          ? item.hint
          : [item.value && !["toggle", "slider", "logo"].includes(item.kind) ? item.value : "", item.hint]
              .filter(Boolean)
              .join(" · ");
      frame.put(y + 1, mainX + 3, hint, "faint", "panel", inner - 1);
    }
  }
  if (state.themePreview || (state.rows[scroll.index]?.kind === "theme" && state.settings.theme !== state.savedTheme)) {
    capsule(frame, bottom - 1, mainX + 3, t("保存主题"), inner - 1, true, ["save-theme"]);
  }
  if (state.rows[scroll.index]?.kind === "logo" && state.settings.logo !== state.savedLogo) {
    capsule(frame, bottom - 1, mainX + 3, t("保存徽标"), inner - 1, true, ["save-logo"]);
  }
  return { page: capacity, logoNotice };
}

function composerBar(frame, state, { x, y, w }) {
  const input = state.prompt ?? state.input;
  const focused = state.prompt || state.focus.area === "input" || state.modal?.kind === "menu";
  const surface = state.prompt ? "popup" : "panel";
  frame.box(x, y, w, 3, "", Boolean(focused), surface);
  const width = w - 4;
  let text = "› " + state.t("输入 / 查看命令，或点击顶部入口…");
  if (input.text || state.prompt) {
    const prefix = state.prompt ? clipLine(`› ${state.prompt.label}`, Math.max(12, width - 16)) + "  " : "› ";
    const left = wrapLine(input.text.slice(0, input.cursor), Math.max(1, width - textWidth(prefix) - 1)).at(-1);
    text = prefix + left + (focused ? "▏" : "") + input.text.slice(input.cursor);
  }
  frame.put(y + 1, x + 2, text, focused ? "accent" : "muted", surface, width);
  if (!state.modal && !state.prompt) frame.target(y + 1, x + 1, w - 2, ["input"]);
}

function overlay(frame, state, { x, w, h }, composer) {
  const { modal, t } = state;
  if (!modal) return 0;
  frame.targets.length = 0;
  const width = Math.min(w, modal.kind === "help" ? 76 : 66);
  const left = x + Math.floor((w - width) / 2);
  const available = modal.kind === "menu" ? composer.y - 6 : h - 8;
  const capacity = Math.min(Math.max(1, available), Math.max(1, modal.entries.length), 9);
  const size = capacity + 3;
  const top = modal.kind === "menu" ? Math.max(3, composer.y - size) : Math.max(3, Math.floor((h - size) / 2) + 1);
  const surfaceWidth = width - 4;
  frame.box(left, top, width, size, modal.title, true, "popup");
  const offset = range(modal.scroll, modal.entries.length, capacity);
  if (!modal.entries.length)
    frame.put(top + 1, left + 3, t(modal.emptyLabel ?? "没有匹配命令"), "muted", "popup", surfaceWidth - 1);
  for (let i = 0; i < capacity; i++) {
    const index = offset + i;
    const entry = modal.entries[index];
    if (!entry) break;
    const y = top + 1 + i;
    const navigable = ["pick", "menu"].includes(modal.kind);
    const active = index === modal.scroll.index && navigable;
    const surface = active ? "popupSelect" : "popup";
    if (active) frame.selected(y, left + 1, width - 2, "▍", surface);
    const nameWidth = entry.detail && surfaceWidth >= 36 ? Math.min(23, Math.floor(surfaceWidth / 2)) : surfaceWidth;
    frame.put(y, left + 3, entry.label, active ? "accent" : "text", surface, nameWidth - 1);
    if (nameWidth < surfaceWidth)
      frame.put(y, left + 3 + nameWidth, entry.detail, "muted", surface, surfaceWidth - nameWidth - 1);
    if (navigable) frame.target(y, left + 1, width - 2, ["modal", index]);
  }
  if (modal.kind === "snippet") {
    capsule(frame, top + size - 2, left + 2, t("复制配置片段"), surfaceWidth, true, ["snippet-copy"], "popup");
  } else {
    const hint =
      modal.kind === "menu"
        ? "↑↓ 选择   Tab 补全   Enter 打开   Esc 关闭"
        : modal.kind === "help"
          ? "Esc 或 Enter 关闭"
          : (modal.hint ?? (modal.entries.length ? "↑↓ 选择   Enter 确定   Esc 返回" : "Esc 返回"));
    frame.put(top + size - 2, left + 3, t(hint), "faint", "popup", surfaceWidth - 1);
  }
  return capacity;
}

function footer(frame, state, { x, w, h }, { split, logoNotice }) {
  const { t, board, settings } = state;
  const inSettings = board === "settings" || board === "theme";
  const left = inSettings
    ? t(board === "theme" ? "主题实时预览 /THEME" : "设置中心 /SETTINGS")
    : split
      ? t("主列表 {0}% · 详情面板 {1}%", state.splitRatio, 100 - state.splitRatio)
      : [state.workspace, state.branch].filter(Boolean).join(" · ");
  const right = inSettings
    ? `${settings.theme} · ${t(themes[settings.theme].label)}`
    : `agydex v${manifest.version} · ${t("桥接就绪")}`;
  const rightWidth = Math.min(textWidth(right) + 2, Math.floor(w * 0.55));
  frame.put(h, x, left, "faint", "base", w - rightWidth - 2);
  frame.put(h, x + w - rightWidth, inSettings ? "■" : "▸", inSettings ? "accent" : "green");
  frame.put(h, x + w - rightWidth + 2, right, "muted", "base", rightWidth - 2);
  const warning = state.backgroundNotice && t(state.backgroundNotice);
  const logoWarning = logoNotice ?? state.logo.notice;
  const note = (!state.modal && logoWarning && t(logoWarning)) || state.notice || warning;
  const hint = state.prompt
    ? "Enter 确定 · Esc 返回"
    : state.themePreview
      ? "↑↓ 实时预览   Enter 保存   Esc 恢复"
      : "Tab 切换焦点 · /help 帮助 · /quit 或 Ctrl+C 退出";
  frame.put(h - 1, x, note || t(hint), note ? "amber" : "faint", "base", w);
  if (warning && state.notice && board !== "home") frame.put(h - 5, x, warning, "amber", "base", w);
}

export function renderTui(columns, height, state) {
  const frame = createCanvas(columns, height, state.settings, state.image);
  if (columns < 27 || height < 13) {
    frame.put(1, 3, state.t("窗口太小，按 Ctrl+C 退出"), "muted");
    return { ...frame.finish(), targets: [], page: 1 };
  }
  const area = { x: 3, w: columns - 5, h: height, columns };
  header(frame, state, area);
  const atHome = state.board === "home";
  const inSettings = state.board === "settings" || state.board === "theme";
  const layout = atHome
    ? { page: 1 }
    : inSettings
      ? settingsView(frame, state, area)
      : state.board === "monitor"
        ? renderMonitor(frame, state, area)
        : workbench(frame, state, area);
  const composer = atHome ? home(frame, state, area) : { x: area.x, y: height - 4, w: area.w };
  const modalPage = overlay(frame, state, area, composer);
  composerBar(frame, state, composer);
  footer(frame, state, area, { split: layout.split, logoNotice: composer.logoNotice ?? layout.logoNotice });
  return { ...frame.finish(), targets: frame.targets, page: modalPage || layout.page, split: layout.split };
}
