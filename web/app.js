import { markdown, plainTitle } from "./markdown.mjs";

const $ = id => document.getElementById(id);
const names = { sessions: "会话与时间线", threads: "Codex 会话库", trees: "工作树状态", models: "模型目录" };
const modes = { app: "App", cli: "CLI" };
const phases = {
  dispatching: "派单中", dispatch_unknown: "待确认派单", awaiting_send: "待发送", queued: "已排队",
  running: "运行中", finishing: "收尾中", waiting_approval: "等待确认", waiting_user_input: "等待输入",
  reported: "已回报", no_report: "已结束，未收到报告", failed: "失败", interrupted: "已中断",
  cancelled: "草稿已取消", dismissed: "已停止跟踪", inProgress: "运行中", completed: "已完成", declined: "已拒绝",
};
const outcomes = { completed: "已完成", partial: "部分完成", blocked: "受阻" };
const itemNames = {
  userMessage: "用户已发送", agentMessage: "Codex 回复", reasoning: "推理摘要", commandExecution: "执行命令",
  fileChange: "改动文件", plan: "执行计划", mcpToolCall: "工具调用", dynamicToolCall: "工具调用", webSearch: "网页搜索",
  imageView: "查看图片", imageGeneration: "生成图片", collabAgentToolCall: "协作操作",
  enteredReviewMode: "开始审查", exitedReviewMode: "结束审查", contextCompaction: "整理上下文",
};
const blockerNames = {
  current_workspace: "正在查看的工作区", active_tasks: "仍有任务占用", bindings: "仍有会话绑定",
  unlocated_bindings: "部分绑定的目录待确认", locked: "工作树已锁定", prunable: "Git 标记为可修剪",
  bare: "裸仓库", missing_worktree: "工作树目录缺失", git_unconfirmed: "Git 状态待确认",
  unregistered_worktree: "Git 登记中未找到", tracked_changes: "有未提交的改动", untracked_files: "有未跟踪文件",
  ignored_files: "存在被忽略的文件", unmerged_commits: "有尚未合入的提交", main_worktree: "主工作树",
};
const efforts = { none: "无", minimal: "最少", low: "低", medium: "中", high: "高", xhigh: "很高", max: "最高", ultra: "极高" };
const fileKinds = { add: "新增", update: "修改", delete: "删除" };
const storageKey = "bridge-console-token";
let token;
function consumeToken() {
  const fragment = new URLSearchParams(location.hash.slice(1)).get("token");
  if (location.hash) history.replaceState(null, "", location.pathname + location.search);
  if (fragment) token = fragment;
  try {
    if (fragment) sessionStorage.setItem(storageKey, token);
    else if (!token) token = sessionStorage.getItem(storageKey);
  } catch { /* The fragment still authorizes this page when browser storage is unavailable. */ }
}
consumeToken();
addEventListener("hashchange", consumeToken);

let view = "sessions";
let selected = null;
let generation = 0;
let loading = false;
let writing = false;
let refreshing = false;
let meta = null;
let sessions = [];
let library = null;
let catalog = null;
let trees = null;
let treeRequest = null;
let feed = null;
let evidenceSelection = null;
let diffSelection = null;
let autoRefresh = false;
let detailFailure = "";
let viewFailure = "";
let directory = 0;
let conflict = false;
let evidenceOpen = false;
const compact = matchMedia("(max-width: 899px)");
let sidebarOpen = !compact.matches;
let restoreSidebar = false;
const foldedDirectories = new Set();
const paneLimits = { sidebar: [210, 420, 276], evidence: [300, 720, 338] };
const paneStorage = "bridge-console-pane-widths";
const widths = { sidebar: paneLimits.sidebar[2], evidence: paneLimits.evidence[2] };
const visibleWidths = { ...widths };
let preferredPane = "sidebar";
let directoryMenu = null;
let componentId = 0;
let animateStage = true;

try {
  const saved = JSON.parse(localStorage.getItem(paneStorage));
  for (const name of Object.keys(paneLimits)) {
    if (Number.isFinite(saved?.[name])) widths[name] = clampWidth(name, saved[name]);
  }
  if (Object.hasOwn(paneLimits, saved?.preferredPane)) preferredPane = saved.preferredPane;
} catch { /* The panels can still be resized for this page. */ }

function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.filter(child => child != null && child !== false));
  return node;
}

function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", `#${name}-icon`);
  svg.append(use);
  return svg;
}

function button(label, action, className = "button") {
  const node = el("button", className, label);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}

function line(text, className = "subtle") { return el("p", className, text); }
function badge(text) { return el("span", "badge", text); }
function stateLabel(status) { return phases[status] ?? "状态待确认"; }
function turnLabel(turn) {
  return turn.status === "interrupted" && !turn.terminal ? "中断尚未确认" : stateLabel(turn.status);
}
function shortId(id) { return id?.slice(0, 8) ?? ""; }
function folder(path) { return path?.split(/[/\\]/).filter(Boolean).at(-1) ?? "工作区"; }
function day(value) {
  if (!value) return "";
  const date = new Date(typeof value === "number" ? value * 1000 : value);
  return Number.isNaN(+date) ? "" : new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" }).format(date);
}
function slotKey(record) { return JSON.stringify([record.owner, record.session_name]); }
function samePath(first, second) { return first && second && first.replaceAll("\\", "/") === second.replaceAll("\\", "/"); }

async function api(path, options = {}) {
  if (!token) throw new Error("请从终端打印的链接打开控制台。");
  const headers = { "X-Bridge-Token": token };
  if (options.body) headers["Content-Type"] = "application/json";
  const response = await fetch(`/api/${path}`, { ...options, headers, body: options.body && JSON.stringify(options.body) });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error ?? "请求失败，请刷新。"), { status: response.status });
  return result;
}

function query(path, fields) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) if (value != null) params.set(key, value);
  return `${path}?${params}`;
}

function refreshPage(previous, page, field, key, preserve) {
  if (!preserve || !previous?.paged) return page;
  const refreshed = new Set(page[field].map(row => row[key]));
  return { ...page, paged: true, [field]: [...page[field], ...previous[field].filter(row => !refreshed.has(row[key]))],
    next_cursor: previous.next_cursor };
}

function notify(message, retry = false) {
  $("notice").classList.remove("history-notice");
  $("notice").hidden = !message;
  $("notice").replaceChildren(el("span", "", message), ...(retry ? [button("刷新", () => update(true))] : []));
}

function historyNotice(message) {
  notify(message);
  $("notice").classList.toggle("history-notice", Boolean(message));
}

function clampWidth(name, value, room = Infinity) {
  const [minimum, maximum] = paneLimits[name];
  return Math.max(minimum, Math.min(maximum, room, Math.round(value)));
}

function layoutPanes() {
  const shell = $("shell");
  const available = compact.matches ? Infinity : shell.clientWidth - document.querySelector(".rail").offsetWidth - 280;
  let room = available;
  const open = { sidebar: sidebarOpen, evidence: evidenceOpen };
  const other = preferredPane === "sidebar" ? "evidence" : "sidebar";
  for (const name of [preferredPane, other]) {
    const companion = name === "sidebar" ? "evidence" : "sidebar";
    const reserve = name === preferredPane && open[other] ? paneLimits[other][0] : 0;
    const width = clampWidth(name, widths[name], room - reserve);
    visibleWidths[name] = width;
    if (open[name]) room -= width;
    shell.style.setProperty(`--${name}-width`, `${width}px`);
    const splitter = $(`${name}-splitter`);
    splitter.setAttribute("aria-valuemin", paneLimits[name][0]);
    const maximum = available - (open[companion] ? paneLimits[companion][0] : 0);
    splitter.setAttribute("aria-valuemax", clampWidth(name, paneLimits[name][1], maximum));
    splitter.setAttribute("aria-valuenow", width);
  }
}

function setPaneWidth(name, value, persist = false) {
  widths[name] = clampWidth(name, value);
  preferredPane = name;
  layoutPanes();
  if (persist) {
    try { localStorage.setItem(paneStorage, JSON.stringify({ ...widths, preferredPane })); }
    catch { /* The resized widths remain in effect for this page. */ }
  }
}

function wireSplitter(name, direction) {
  const handle = $(`${name}-splitter`);
  let drag = null;
  let frame = 0;
  const move = () => {
    frame = 0;
    if (drag) setPaneWidth(name, drag.width + (drag.latest - drag.start) * direction);
  };
  handle.addEventListener("pointerdown", event => {
    if (event.button !== 0 || drag) return;
    drag = { pointer: event.pointerId, start: event.clientX, latest: event.clientX, width: visibleWidths[name] };
    handle.setPointerCapture(event.pointerId);
    $("shell").classList.add("is-resizing");
    handle.classList.add("is-dragging");
    event.preventDefault();
  });
  handle.addEventListener("pointermove", event => {
    if (event.pointerId !== drag?.pointer) return;
    drag.latest = event.clientX;
    if (!frame) frame = requestAnimationFrame(move);
  });
  const finish = event => {
    if (event.pointerId !== drag?.pointer) return;
    if (event.type === "pointerup") drag.latest = event.clientX;
    cancelAnimationFrame(frame);
    if (drag.latest !== drag.start) setPaneWidth(name, drag.width + (drag.latest - drag.start) * direction, true);
    drag = null;
    frame = 0;
    $("shell").classList.remove("is-resizing");
    handle.classList.remove("is-dragging");
  };
  for (const event of ["pointerup", "pointercancel", "lostpointercapture"]) handle.addEventListener(event, finish);
  handle.addEventListener("dblclick", () => setPaneWidth(name, paneLimits[name][2], true));
  handle.addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End", "Enter"].includes(event.key)) return;
    event.preventDefault();
    const [minimum, maximum, reset] = paneLimits[name];
    const steps = { ArrowLeft: -12, ArrowRight: 12 };
    const value = { Home: minimum, End: maximum, Enter: reset }[event.key] ??
      visibleWidths[name] + steps[event.key] * direction;
    setPaneWidth(name, value, true);
  });
}

function toggleSidebar(value) {
  if (value && evidenceOpen && compact.matches) {
    restoreSidebar = false;
    toggleEvidence(false);
  }
  sidebarOpen = value;
  $("shell").classList.toggle("sidebar-collapsed", !value);
  $("sidebar").inert = !value;
  $("sidebar-toggle").setAttribute("aria-expanded", value);
  if (!value && directoryMenu && $("sidebar").contains(directoryMenu.element)) directoryMenu.close();
  layoutPanes();
}

function toggleEvidence(value) {
  evidenceOpen = value;
  $("shell").classList.toggle("evidence-open", value);
  $("evidence").inert = !value;
  $("evidence-toggle").setAttribute("aria-expanded", value);
  $("changes").setAttribute("aria-expanded", value);
  if (!value) {
    if (restoreSidebar) toggleSidebar(true);
    restoreSidebar = false;
    layoutPanes();
    return;
  }
  if (sidebarOpen && compact.matches) {
    restoreSidebar = true;
    toggleSidebar(false);
  }
  layoutPanes();
  renderEvidence();
  void loadTrees(false).then(renderEvidence).catch(renderEvidence);
}

function statusDot(status) {
  let style = "";
  if (["awaiting_send", "dispatch_unknown", "queued", "waiting_approval", "waiting_user_input"].includes(status)) style = "pending";
  if (["running", "dispatching", "finishing", "inProgress"].includes(status)) style = "busy";
  if (["failed", "interrupted"].includes(status)) style = "failed";
  return el("span", `status-dot ${style}`);
}

function activeSession() {
  if (selected?.type === "session") return sessions.find(record => slotKey(record) === selected.id);
}

function sessionTitle(session) {
  return plainTitle(session.thread_title) || plainTitle(session.latest_task?.summary) || folder(session.workspace);
}

function activeThread() {
  return selected?.type === "thread" && library?.threads.find(thread => thread.thread_id === selected.id);
}

function activeTree() {
  return selected?.type === "tree" && trees?.worktrees.find(tree => tree.path === selected.id);
}

function pageHeading(title, subtitle) {
  return el("header", "page-heading", el("h2", "", title), subtitle && line(subtitle));
}

function empty(message, symbol = "sessions") { return el("div", "empty", icon(symbol), line(message)); }

function showStage(content) {
  if (animateStage && !loading) {
    content.classList.add("view-enter");
    animateStage = false;
  }
  $("stage").replaceChildren(content);
}

function recordButton(title, subtitle, state, selection, current = selected) {
  const node = button(el("span", "row-body", el("span", "row-title", title),
    subtitle && el("span", "row-sub", statusDot(state), el("span", "", subtitle))), () => select(selection), "list-row");
  node.title = [title, subtitle].filter(Boolean).join("\n");
  if (current?.type === selection.type && current.id === selection.id) node.setAttribute("aria-current", "true");
  return node;
}

function matches(...values) {
  const term = $("filter").value.trim().toLocaleLowerCase();
  return !term || values.some(value => String(value ?? "").toLocaleLowerCase().includes(term));
}

function more(label, load) {
  const node = button(label, async () => {
    node.disabled = true;
    try { await load(); }
    catch (error) { notify(error.message, true); }
    finally { node.disabled = false; }
  }, "button more");
  return node;
}

function renderSidebar() {
  $("sidebar-title").textContent = names[view];
  const panel = $("sidebar-list");
  const options = $("sidebar-options");
  if (directoryMenu && options.contains(directoryMenu.element)) directoryMenu.close();
  options.replaceChildren();
  const oldScroll = panel.scrollTop;
  if (view === "sessions") {
    const groups = new Map();
    for (const session of sessions) {
      const directory = session.worktree?.path || session.workspace || meta?.workspace || "";
      if (!groups.has(directory)) groups.set(directory, []);
      groups.get(directory).push(session);
    }
    const projects = [];
    for (const [path, slots] of groups) {
      const rows = slots.filter(session => matches(sessionTitle(session), session.session_name, session.workspace, path));
      if (!rows.length) continue;
      const children = el("div", "directory-children");
      for (const session of rows) {
        const repeated = slots.filter(row => row.session_name === session.session_name).length > 1;
        const subtitle = [session.session_name, modes[session.snapshot.execution_mode] || (session.snapshot.pending_task_id ? "待发送" : "未绑定"),
          repeated && session.owner_short.slice(0, 6)].filter(Boolean).join(" · ");
        const state = session.busy_reasons.length ? session.latest_task?.state ?? "running" :
          session.latest_task?.state === "failed" ? "failed" : null;
        children.append(recordButton(sessionTitle(session), subtitle, state, { type: "session", id: slotKey(session) }));
      }
      const group = disclosure("directory", [icon("folder"), el("span", "", folder(path))], children, {
        open: Boolean($("filter").value || !foldedDirectories.has(path)),
        onToggle(open) {
          if ($("filter").value) return;
          if (open) foldedDirectories.delete(path);
          else foldedDirectories.add(path);
        },
      });
      group.firstElementChild.title = path;
      projects.push(group);
    }
    panel.replaceChildren(...(projects.length ? projects : [line("暂无符合条件的会话", "blank")]));
  } else if (view === "threads") {
    options.append(button(el("span", "sidebar-action-label", icon("link"), "通过链接打开会话"), openHistoryLink, "sidebar-action"));
    if (library?.directories.length) options.append(directoryPicker("library-directory", library.directories, directory, async value => {
      directory = value;
      selected = null;
      library = null;
      await update(true);
    }));
    const rows = library?.threads.filter(thread => matches(thread.name, thread.thread_id)) ?? [];
    panel.replaceChildren(...rows.map(thread => recordButton(thread.name || `会话 ${shortId(thread.thread_id)}`, day(thread.updated_at),
      null, { type: "thread", id: thread.thread_id })));
    if (library?.next_cursor) panel.append(more("更多会话", async () => {
      const marker = generation;
      const page = await api(query("threads", { directory, cursor: library.next_cursor }));
      if (marker !== generation) return;
      library = { ...page, paged: true, threads: [...library.threads, ...page.threads] };
      renderSidebar();
    }));
    if (!panel.childNodes.length) panel.append(line("暂无符合条件的会话", "blank"));
  } else if (view === "trees") {
    const rows = trees?.worktrees.filter(tree => matches(tree.branch, tree.path)) ?? [];
    panel.replaceChildren(...rows.map(tree => recordButton(tree.branch || folder(tree.path), tree.path,
      tree.active_task_count ? "running" : null, { type: "tree", id: tree.path })));
    if (!rows.length) panel.append(line("暂无符合条件的工作树", "blank"));
  } else {
    const rows = catalog?.models.filter(model => matches(model.display_name, model.model)) ?? [];
    panel.replaceChildren(...rows.map(model => recordButton(model.display_name || model.model,
      model.is_default ? "默认模型" : model.model, null, { type: "model", id: model.id })));
    if (!rows.length) panel.append(line("暂无符合条件的模型", "blank"));
  }
  panel.scrollTop = oldScroll;
}

function directoryPicker(id, directories, current, change) {
  const menu = el("div", "directory-menu");
  menu.id = `${id}-menu`;
  menu.setAttribute("popover", "manual");
  menu.setAttribute("role", "listbox");
  menu.setAttribute("aria-label", "工作目录");
  const label = el("span", "directory-picker-label", folder(directories[current]));
  const trigger = button(el("span", "directory-picker-content", icon("folder"), label, icon("down")),
    () => menu.matches(":popover-open") ? close(true) : open(current), "directory-picker-trigger");
  trigger.id = id;
  trigger.title = directories[current] ?? "";
  trigger.setAttribute("aria-label", `工作目录，${folder(directories[current])}`);
  trigger.setAttribute("aria-haspopup", "listbox");
  trigger.setAttribute("aria-controls", menu.id);
  trigger.setAttribute("aria-expanded", "false");
  const element = el("div", "directory-picker", trigger, menu);
  const options = directories.map((path, index) => {
    const choice = button(el("span", "directory-option-content",
      el("span", "directory-option-copy", el("span", "directory-option-label", folder(path)), el("span", "directory-option-path", path)),
      icon("check")), async () => {
      close(true);
      if (current === index) return;
      current = index;
      label.textContent = folder(path);
      trigger.title = path;
      trigger.setAttribute("aria-label", `工作目录，${folder(path)}`);
      options.forEach((option, position) => option.setAttribute("aria-selected", position === current));
      await change(index);
      if (document.activeElement === document.body) $(id)?.focus({ preventScroll: true });
    }, "directory-option");
    choice.setAttribute("role", "option");
    choice.setAttribute("aria-selected", index === current);
    choice.tabIndex = -1;
    choice.title = path;
    return choice;
  });
  menu.append(...options);

  function position() {
    const rect = trigger.getBoundingClientRect();
    const viewport = document.documentElement;
    const width = Math.min(Math.max(rect.width, 294), viewport.clientWidth - 24);
    const below = viewport.clientHeight - rect.bottom - 16;
    const above = rect.top - 16;
    const opensAbove = below < 240 && above > below;
    menu.style.setProperty("--menu-width", `${width}px`);
    menu.style.setProperty("--menu-left", `${Math.max(12, Math.min(rect.left, viewport.clientWidth - width - 12))}px`);
    menu.style.setProperty("--menu-offset", `${opensAbove ? viewport.clientHeight - rect.top + 6 : rect.bottom + 6}px`);
    menu.style.setProperty("--menu-height", `${Math.min(340, opensAbove ? above : below)}px`);
    menu.classList.toggle("opens-above", opensAbove);
  }
  function close(restoreFocus = false) {
    if (menu.matches(":popover-open")) menu.hidePopover();
    trigger.setAttribute("aria-expanded", "false");
    if (directoryMenu?.element === element) directoryMenu = null;
    if (restoreFocus) trigger.focus({ preventScroll: true });
  }
  function open(index) {
    directoryMenu?.close();
    position();
    menu.showPopover();
    trigger.setAttribute("aria-expanded", "true");
    directoryMenu = { element, close, position };
    options[index]?.focus();
  }
  element.addEventListener("keydown", event => {
    const expanded = menu.matches(":popover-open");
    if (event.key === "Escape" && expanded) {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (["Enter", " "].includes(event.key) && expanded && options.includes(document.activeElement)) {
      event.preventDefault();
      document.activeElement.click();
    } else if (event.key === "Tab" && expanded) close(true);
    else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const step = event.key === "ArrowUp" ? -1 : 1;
      const index = options.indexOf(document.activeElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? options.length - 1 :
        index < 0 ? current : (index + step + options.length) % options.length;
      if (expanded) options[next]?.focus();
      else open(next);
    }
  });
  return element;
}

function disclosure(className, label, content, { open = false, onToggle } = {}) {
  const region = el("div", "disclosure-content", el("div", "disclosure-inner", content));
  region.id = `disclosure-${++componentId}`;
  region.inert = !open;
  const trigger = button(el("span", "disclosure-label", ...label, icon("chevron")), () => {
    open = !open;
    row.classList.toggle("is-open", open);
    trigger.setAttribute("aria-expanded", open);
    region.inert = !open;
    onToggle?.(open);
  }, "disclosure-trigger");
  trigger.setAttribute("aria-expanded", open);
  trigger.setAttribute("aria-controls", region.id);
  const row = el("div", `disclosure ${className}${open ? " is-open" : ""}`, trigger, region);
  return row;
}

function commandDisclosure(command) {
  const status = command.exit_code == null ? stateLabel(command.status) : `退出码 ${command.exit_code}`;
  const exit = el("span", `exit-status${command.exit_code > 0 || command.status === "failed" ? " failed" : ""}`, status);
  return disclosure("command-disclosure", [el("code", "command-name", command.command || "命令"), exit],
    command.output ? el("pre", "", command.output) : line("无保留输出。"));
}

function promptText(text) {
  return String(text ?? "").replace(/^[ \t]*\[AGY Codex task: [a-f0-9-]{36}\][ \t]*(?:\r?\n|$)/ig, "")
    .replace(/\n+Bridge (?:result summary|receipt): begin your final reply with a short AGY_SUMMARY_BEGIN[\s\S]*$/i, "").trim();
}

function replyText(text) {
  return String(text ?? "").replace(/^AGY_SUMMARY_BEGIN[ \t]*\r?\n[\s\S]*?^AGY_SUMMARY_END[ \t]*\r?$/m, "").trim();
}

function renderMarkdown(text) {
  const documentContent = markdown(text);
  for (const pre of documentContent.querySelectorAll("pre[data-language]")) {
    const status = el("span", "copy-status");
    status.setAttribute("role", "status");
    let timer;
    const copy = button(icon("copy"), async () => {
      clearTimeout(timer);
      try {
        await navigator.clipboard.writeText(pre.querySelector("code").textContent);
        copy.replaceChildren(icon("check"));
        copy.classList.add("is-copied");
        status.textContent = "已复制";
      } catch {
        status.textContent = "复制失败";
      }
      timer = setTimeout(() => {
        copy.replaceChildren(icon("copy"));
        copy.classList.remove("is-copied");
        status.textContent = "";
      }, 1600);
    }, "icon-button code-copy");
    copy.title = "复制代码";
    copy.setAttribute("aria-label", copy.title);
    const head = el("div", "code-head", el("span", "code-language", icon("code"), el("span", "", pre.dataset.language)),
      el("span", "code-actions", status, copy));
    const block = el("div", "code-block", head);
    pre.replaceWith(block);
    block.append(pre);
  }
  return documentContent;
}

function renderPrompt(prompt, exchange) {
  const text = promptText(prompt.text);
  const lines = text.split(/\r?\n/);
  const clipped = text.length > 220 || lines.length > 5;
  const preview = [...lines.slice(0, 5).join("\n")].slice(0, 200).join("");
  const author = exchange.linked_count ? "Antigravity" : "用户";
  const provenance = prompt.source === "draft" ? "草稿" : "已发送";
  const meta = [author, provenance, day(prompt.time), exchange.linked_count > 1 && `关联 ${exchange.linked_count} 项派单`].filter(Boolean);
  const paragraph = el("div", clipped ? "prompt-text prompt-preview" : "prompt-text", clipped ? preview + "…" : text);
  const body = el("div", "prompt-body", paragraph,
    prompt.attachments ? line(`${prompt.attachments} 张图片`) : null, prompt.warning ? line(prompt.warning) : null);
  if (clipped) {
    let expanded = false;
    const toggle = button("展开全文", () => {
      expanded = !expanded;
      paragraph.textContent = expanded ? text : preview + "…";
      paragraph.classList.toggle("prompt-preview", !expanded);
      toggle.textContent = expanded ? "收起全文" : "展开全文";
      toggle.setAttribute("aria-expanded", String(expanded));
    }, "soft-button");
    toggle.setAttribute("aria-expanded", "false");
    body.append(toggle);
  }
  return el("section", "prompt", line(meta.join(" · "), "message-meta"), body);
}

function renderReply(reply, exchange) {
  const provenance = reply.source === "bridge" ? "桥接保存的回复" : "Codex 回复";
  const summary = reply.summary?.trim();
  const full = replyText(reply.full) || summary || reply.full;
  const response = el("div", "reply-content", renderMarkdown(full));
  const header = el("div", "reply-head", line(provenance, "message-meta"));
  if (summary && summary !== full) {
    let showingSummary = false;
    const toggle = button("查看摘要", () => {
      showingSummary = !showingSummary;
      response.replaceChildren(renderMarkdown(showingSummary ? summary : full));
      toggle.textContent = showingSummary ? "查看完整回复" : "查看摘要";
      toggle.setAttribute("aria-pressed", String(showingSummary));
    }, "soft-button");
    toggle.setAttribute("aria-pressed", "false");
    header.append(toggle);
  }
  if (exchange.turn && !exchange.turn.terminal) header.append(line(turnLabel(exchange.turn)));
  return el("section", "reply", header, response);
}

function renderProcess(exchange) {
  const { evidence, tools, target } = exchange;
  const counts = [evidence.command_count && `执行了 ${evidence.command_count} 条命令`,
    evidence.files.length && `修改了 ${evidence.files.length} 个文件`, tools.length && `${tools.length} 项工具操作`].filter(Boolean);
  if (!counts.length) return null;
  const body = el("div", "process-body");
  if (evidence.commands.length) body.append(el("section", "flat-section", el("h3", "section-title", "命令摘要"),
    ...evidence.commands.map(commandDisclosure)));
  if (evidence.files.length) body.append(el("section", "flat-section", el("h3", "section-title", "文件改动"), fileList(evidence.files, target, exchange)));
  if (tools.length) body.append(listSection("工具操作", tools.map(item => item.text || itemNames[item.type] || "Codex 工具")));
  if (evidence.truncated) body.append(line("部分过程记录已截断。"));
  return disclosure("process", [icon("terminal"), el("span", "", counts.join(" · "))], body, {
    onToggle(open) {
      if (!open) return;
      if (evidenceSelection?.id !== exchange.id) diffSelection = null;
      evidenceSelection = exchange;
      renderChanges();
      renderEvidence();
    },
  });
}

function renderExchange(exchange) {
  const row = el("article", "exchange");
  row.dataset.exchange = exchange.id;
  for (const prompt of exchange.prompts) row.append(renderPrompt(prompt, exchange));
  if (!exchange.prompts.length && exchange.linked_count) {
    row.append(line(["Antigravity 派单", day(exchange.time), stateLabel(exchange.task_state)].filter(Boolean).join(" · "),
      "message-meta unavailable-prompt"));
  }
  const process = renderProcess(exchange);
  if (process) row.append(process);
  if (exchange.reply) row.append(renderReply(exchange.reply, exchange));
  else if (exchange.turn || exchange.task_state) row.append(line(exchange.turn ? turnLabel(exchange.turn) : stateLabel(exchange.task_state)));
  return row;
}

function conversationUrl(selection, cursor = null) {
  if (selection.type === "session") {
    const session = activeSession();
    if (!session) return null;
    if (session.latest_task || !session.snapshot.thread_id) return query("sessions/conversation", {
      owner: session.owner, session_name: session.session_name, before: cursor,
    });
    return query(`threads/${session.snapshot.thread_id}/turns`, { view: "conversation", cursor });
  }
  return query(`threads/${selection.id}/turns`, { view: "conversation", cursor });
}

function orderedExchanges(exchanges) {
  const timestamp = value => typeof value === "number" ? value * 1000 : Date.parse(value) || 0;
  return [...exchanges].reverse().sort((first, second) => timestamp(first.time) - timestamp(second.time));
}

function renderConversation() {
  if (loading && !feed) return empty("正在读取对话…");
  if (!feed?.conversations.length) {
    const message = selected ? "这段会话暂无可显示的对话。" : "从左侧选择会话开始查看。";
    return empty(message, view === "threads" ? "library" : "sessions");
  }
  const stream = el("div", "conversation", ...orderedExchanges(feed.conversations).map(renderExchange));
  const content = el("div", "reading", stream);
  if (feed.next_cursor !== null) {
    const load = more("加载更早的对话", async () => {
      const stamp = generation;
      const page = await api(conversationUrl(selected, feed.next_cursor));
      if (stamp !== generation || !stream.isConnected) return;
      const seen = new Set(feed.conversations.map(row => row.id));
      const older = page.conversations.filter(row => !seen.has(row.id));
      feed.conversations.push(...older);
      feed.next_cursor = page.next_cursor;
      feed.paged = true;
      const top = $("stage").scrollTop;
      const height = stream.getBoundingClientRect().height;
      const present = new Map([...stream.children].map(row => [row.dataset.exchange, row]));
      stream.append(...orderedExchanges(feed.conversations).map(row => present.get(row.id) ?? renderExchange(row)));
      $("stage").scrollTop = top + stream.getBoundingClientRect().height - height;
      if (page.error) historyNotice(page.error);
      if (feed.next_cursor === null) load.remove();
    });
    content.prepend(el("div", "history-page", load));
  }
  return content;
}

function listSection(title, rows) {
  return el("section", "flat-section", el("h3", "section-title", title),
    rows.length ? el("ul", "", ...rows.map(row => el("li", "", row))) : line("暂无记录。"));
}

function treeFacts(tree) {
  return el("div", "",
    listSection("工作树概况", [
      tree.branch || "游离提交", tree.path,
      tree.ahead_commits == null ? "领先提交数待确认" : `领先原始基点 ${tree.ahead_commits} 个提交`,
      tree.dirty_count == null ? "改动状态待确认" : `${tree.dirty_count} 个未提交的文件`,
      `${tree.binding_count} 个绑定 · ${tree.active_task_count} 项任务占用`,
    ]),
    listSection("清理状态", tree.cleanup_blockers.length ? tree.cleanup_blockers.map(entry => blockerNames[entry] ?? "状态待确认") :
      [tree.cleanup_ready ? "具备清理条件" : "清理条件待确认"]),
    tree.occupants?.length ? listSection("占用会话", tree.occupants.map(entry =>
      [entry.session_name, entry.owner_short, entry.kind === "task" ? "任务占用" : "已绑定"].join(" · "))) : null,
    listSection("未提交的文件", tree.dirty_files.map(file => [file.from_path, file.path].filter(Boolean).join(" → "))),
    tree.dirty_files_truncated && line("还有更多未提交的文件。"),
    listSection("已提交的文件", tree.committed_files),
    tree.committed_files_truncated && line("还有更多已提交的文件。"));
}

function renderModels() {
  if (!catalog) return empty(viewFailure || (loading ? "正在读取模型目录…" : "模型目录暂不可用。"), "models");
  const configured = catalog.configured;
  const content = el("div", "content", pageHeading("模型目录",
    [configured.model_provider && `提供方 ${configured.model_provider}`, configured.model && `当前模型 ${configured.model}`,
      configured.reasoning_effort && `当前推理强度 ${efforts[configured.reasoning_effort] ?? configured.reasoning_effort}`].filter(Boolean).join(" · ")));
  const rows = catalog.models.filter(model => matches(model.display_name, model.model) && (!selected || selected.id === model.id));
  for (const model of rows) {
    content.append(el("article", "model-row",
      el("h3", "section-title", model.display_name || model.model, model.is_default && badge("默认")),
      line(model.model),
      line(`默认推理强度 ${efforts[model.default_reasoning_effort] ?? model.default_reasoning_effort ?? "待配置"}`),
      el("div", "model-variants", ...model.supported_reasoning_efforts.map(option => badge(efforts[option.reasoning_effort] ?? option.reasoning_effort)))));
  }
  if (!rows.length) content.append(line("暂无符合条件的模型。"));
  if (selected) content.append(button("显示全部模型", () => select(null)));
  if (catalog.next_cursor) content.append(more("更多模型", async () => {
    const marker = generation;
    const page = await api(query("models", { cursor: catalog.next_cursor }));
    if (marker !== generation) return;
    catalog = { ...page, paged: true, models: [...catalog.models, ...page.models] };
    renderSidebar();
    renderMain();
  }));
  return content;
}

function renderMain() {
  const session = activeSession();
  const thread = activeThread();
  const tree = activeTree();
  const title = session ? sessionTitle(session) : feed?.title || thread?.name || tree?.branch || names[view];
  $("view-title").textContent = title;
  $("view-title").title = title;
  const mode = modes[session?.snapshot.execution_mode];
  $("view-mode").hidden = !mode;
  $("view-mode").textContent = mode ?? "";
  $("view-status").hidden = !session;
  if (session) {
    const state = session.busy_reasons.length ? session.latest_task?.state ?? "running" : null;
    const status = $("view-status");
    status.title = state ? stateLabel(state) : "空闲";
    status.setAttribute("aria-label", status.title);
    status.replaceChildren(statusDot(state));
  }
  if (view === "models") showStage(renderModels());
  else if (view === "trees") showStage(tree ? el("div", "content", pageHeading(tree.branch || folder(tree.path)), treeFacts(tree)) :
    empty(viewFailure || (loading ? "正在读取工作树…" : trees?.worktrees_note ? "无法列出仓库工作树。" : "选择工作树以查看改动和占用情况。"), "trees"));
  else {
    showStage(renderConversation());
    if (!conflict && !viewFailure) historyNotice(detailFailure || feed?.error || session?.history_error || "");
  }
  renderControls();
  renderChanges();
  renderEvidence();
}

function renderControls() {
  const session = view === "sessions" && activeSession();
  const area = $("controls");
  area.hidden = !session;
  if (!session) return;
  const { snapshot, busy_reasons: reasons } = session;
  const disabled = Boolean(reasons.length || writing || conflict);
  const segment = $("mode-switch");
  segment.dataset.active = snapshot.thread_id ? snapshot.execution_mode ?? "" : "";
  for (const option of segment.querySelectorAll("button")) {
    const mode = option.dataset.mode;
    option.disabled = disabled || !snapshot.thread_id || snapshot.execution_mode === mode;
    option.setAttribute("aria-pressed", snapshot.execution_mode === mode);
  }
  const bind = $("bind-session");
  bind.textContent = snapshot.thread_id ? "更换绑定" : "绑定会话";
  bind.disabled = disabled;
  $("unbind-session").disabled = disabled || !snapshot.thread_id;
  const directory = el("span", "control-folder", icon("folder"), el("span", "", folder(session.workspace)));
  directory.title = session.workspace || "";
  const branch = session.worktree?.branch ? el("span", "control-branch", icon("trees"), el("span", "", session.worktree.branch)) : null;
  const jump = snapshot.thread_id ? button(el("span", "", session.thread_title || `Codex 会话 ${shortId(snapshot.thread_id)}`),
    () => openView("threads", { type: "thread", id: snapshot.thread_id }), "control-thread") : line("尚未绑定 Codex 会话");
  if (snapshot.thread_id) jump.title = "查看完整 Codex 历史";
  $("control-context").replaceChildren(...[directory, branch, jump].filter(Boolean));
  $("control-state").replaceChildren(statusDot(reasons.length ? "running" : null),
    el("span", "", reasons.length ? reasons.join(" ") : "会话空闲，可调整绑定"));
}

function fileList(files, target, exchange = null) {
  return el("ul", "", ...files.map(file => {
    const label = [fileKinds[file.kind], file.path, file.move_path && `→ ${file.move_path}`].filter(Boolean).join(" ");
    return el("li", "", target ? button(label, () => showDiff(target, file.path, exchange), "link-button") : label,
      file.move_path && target ? button("查看目标路径", () => showDiff(target, file.move_path, exchange), "link-button") : null);
  }));
}

function currentChanges() {
  const exchange = evidenceSelection ?? feed?.conversations[0];
  if (exchange?.evidence.files.length) {
    const paths = new Set(exchange.evidence.files.map(file => file.path));
    return { count: paths.size, target: exchange.target, file: paths.values().next().value, exchange };
  }
  const tree = activeTree();
  if (!tree) return null;
  const file = tree.dirty_files[0]?.path ?? tree.committed_files[0];
  return file ? { count: tree.dirty_count || tree.committed_files.length, target: { worktree: tree.path }, file } : null;
}

function renderChanges() {
  const changes = currentChanges();
  $("changes").hidden = !changes;
  if (changes) {
    $("changes-count").textContent = `${changes.count} 个文件`;
    $("changes").title = `查看改动（${changes.count} 个文件）`;
    $("changes").setAttribute("aria-label", $("changes").title);
  }
}

function renderEvidence() {
  if (!evidenceOpen) return;
  const session = activeSession();
  const body = $("evidence-body");
  const rows = [];
  if (diffSelection) {
    const heading = el("div", "diff-title", el("div", "diff-file", icon("file"),
      el("h3", "section-title", diffSelection.file || "Git 差异")),
    button("返回证据", () => { diffSelection = null; renderEvidence(); }, "soft-button"));
    body.replaceChildren(heading, diffSelection.content);
    return;
  }
  const exchange = evidenceSelection ?? feed?.conversations[0];
  if (exchange) {
    const { evidence, target } = exchange;
    rows.push(el("section", "flat-section", el("h3", "section-title", "改动文件"),
      evidence.files.length ? fileList(evidence.files, target, exchange) : line("暂无保留的文件改动记录。"),
      button("查看 Git 摘要", () => showDiff(target, null, exchange), "link-button")));
    rows.push(el("section", "flat-section", el("h3", "section-title", "命令摘要"),
      ...(evidence.commands.length ? evidence.commands.map(commandDisclosure) : [line("暂无记录。")])));
    rows.push(listSection("模型改派", evidence.reroutes.map(entry =>
      el("span", "", [entry.from_model, entry.to_model].filter(Boolean).join(" → "),
        entry.reason && line(entry.reason)))));
    if (evidence.truncated) rows.push(line("部分历史证据已截断。"));
  }
  const tree = activeTree() ?? trees?.worktrees.find(item =>
    samePath(item.path, session?.worktree?.path ?? session?.workspace ?? feed?.directory));
  if (tree) rows.push(treeFacts(tree));
  body.replaceChildren(...(rows.length ? rows : [line("选择任务或工作树查看证据。")]));
}

function dialog(title, ...nodes) {
  $("dialog-title").textContent = title;
  $("dialog-body").replaceChildren(...nodes);
  if (!$("dialog").open) $("dialog").showModal();
}

function diffBlock(patch) {
  return el("pre", "diff-code", ...patch.split("\n").map(line => {
    const kind = line.startsWith("+") && !line.startsWith("+++") ? "added" :
      line.startsWith("-") && !line.startsWith("---") ? "removed" : line.startsWith("@@") ? "hunk" : "";
    return el("span", kind, line + "\n");
  }));
}

async function showDiff(target, file = null, exchange = null) {
  const controls = el("div", "diff-content", line("正在读取 Git 差异…"));
  evidenceSelection = exchange ?? evidenceSelection;
  diffSelection = { file, content: controls };
  toggleEvidence(true);
  try {
    const result = await api(query("diff", { ...target, file }));
    const basis = { worktree_base: "与工作树原始基点比较", head: "与当前提交比较", untracked: "尚未被 Git 跟踪的新文件" };
    controls.replaceChildren(line(basis[result.basis] ?? ""),
      result.status.length ? listSection("Git 状态", result.status.map(entry => `${entry.status}  ${entry.path}`)) : line("没有登记的未提交改动。"),
      result.summary ? el("pre", "diff-summary", result.summary) : line("没有可显示的 Git 差异摘要。"),
      result.patch ? diffBlock(result.patch) : file ? line("当前没有可显示的补丁。") : "");
  } catch (error) { controls.replaceChildren(line(error.message, "error-text")); }
}

function confirmUnbind(session) {
  dialog("解除绑定", line(`解除 ${session.session_name} 与当前 Codex 会话的绑定？`),
    el("div", "dialog-actions", button("取消", () => $("dialog").close()),
      button("解绑", () => mutate(session, "DELETE"), "button danger")));
}

function openHistoryLink() {
  const input = el("input");
  input.required = true;
  input.placeholder = "codex://threads/… 或 UUID";
  const feedback = line("", "error-text");
  const open = button("查看历史", () => {}, "button primary");
  open.type = "submit";
  const form = el("form", "dialog-form", el("label", "", "Codex 会话链接或 UUID", input), feedback, open);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const match = /^(?:codex:\/\/threads\/)?([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/?$/i.exec(input.value.trim());
    if (!match) {
      feedback.textContent = "请输入完整的 Codex 会话链接或 UUID。";
      return;
    }
    $("dialog").close();
    await select({ type: "thread", id: match[1].toLowerCase() });
  });
  dialog("打开 Codex 会话", form);
}

function openBinding(session) {
  const input = el("input");
  input.required = true;
  input.placeholder = "codex://threads/… 或 UUID";
  const choices = el("div", "picker-list", line("正在读取已有会话…", "blank"));
  const location = el("div");
  const errorText = line("", "error-text");
  const save = button("保存绑定", () => {}, "button primary");
  save.type = "submit";
  const form = el("form", "dialog-form", el("label", "", "Codex 会话链接或 UUID", input), location, choices, errorText,
    el("div", "dialog-actions", button("取消", () => $("dialog").close()), save));
  form.addEventListener("submit", async event => {
    event.preventDefault();
    save.disabled = true;
    try { await mutate(session, "PUT", { thread_id: input.value.trim() }, errorText); }
    finally { save.disabled = false; }
  });
  dialog("选择绑定会话", form);
  let choiceRequest = 0;
  async function load(selection = 0, cursor = null) {
    const marker = ++choiceRequest;
    try {
      const page = await api(query("threads", { directory: selection, cursor }));
      if (marker !== choiceRequest) return;
      if (cursor === null) {
        location.replaceChildren(directoryPicker("binding-directory", page.directories, page.directory, value => load(value)));
        choices.replaceChildren();
      } else choices.querySelector(".more")?.remove();
      for (const chat of page.threads) {
        choices.append(button(chat.name || `会话 ${shortId(chat.thread_id)}`, () => {
          input.value = chat.thread_url;
          input.focus();
        }, "list-row"));
      }
      if (page.next_cursor) choices.append(more("更多会话", () => load(selection, page.next_cursor)));
      if (!choices.children.length) choices.append(line("此目录没有可选会话。", "blank"));
    } catch (error) {
      if (marker === choiceRequest) choices.replaceChildren(line(error.message, "blank"));
    }
  }
  void load();
}

async function mutate(session, method, fields = {}, errorText = null) {
  if (writing || conflict) return;
  writing = true;
  renderControls();
  try {
    await api(method === "PATCH" ? "bindings/mode" : "bindings", { method, body: {
      owner: session.owner, session_name: session.session_name, snapshot: session.snapshot, ...fields,
    } });
    if ($("dialog").open) $("dialog").close();
    await update(true);
  } catch (error) {
    if (error.status === 409) {
      conflict = true;
      if ($("dialog").open) $("dialog").close();
      notify(error.message, true);
    } else if (errorText) errorText.textContent = error.message;
    else {
      if ($("dialog").open) $("dialog").close();
      notify(error.message, true);
    }
  } finally {
    writing = false;
    renderControls();
  }
}

function loadTrees(force) {
  if (treeRequest) return treeRequest;
  if (!force && trees) return Promise.resolve(trees);
  treeRequest = api("worktrees").then(result => { trees = result; return result; }).finally(() => { treeRequest = null; });
  return treeRequest;
}

async function loadSelection(marker, preservePages = false) {
  if (!selected || !["session", "thread"].includes(selected.type)) return;
  const endpoint = conversationUrl(selected);
  if (!endpoint) return;
  const result = await api(endpoint);
  if (marker !== generation) return;
  feed = refreshPage(feed, result, "conversations", "id", preservePages && feed?.endpoint === endpoint);
  feed.endpoint = endpoint;
  if (evidenceSelection) evidenceSelection = feed.conversations.find(row => row.id === evidenceSelection.id) ?? null;
}

function resetConversation() {
  feed = evidenceSelection = diffSelection = null;
  detailFailure = "";
  animateStage = true;
}

async function select(selection) {
  selected = selection;
  const marker = ++generation;
  resetConversation();
  loading = true;
  $("stage").scrollTop = 0;
  if (compact.matches) toggleSidebar(false);
  renderSidebar();
  renderMain();
  try { await loadSelection(marker); }
  catch (error) { if (marker === generation) detailFailure = error.message; }
  if (marker !== generation) return;
  loading = false;
  renderMain();
}

async function openView(next, selection = null) {
  view = next;
  selected = selection;
  resetConversation();
  viewFailure = detailFailure = "";
  $("filter").value = "";
  for (const item of document.querySelectorAll("[data-view]")) item.setAttribute("aria-pressed", item.dataset.view === view);
  $("stage").scrollTop = 0;
  toggleSidebar(true);
  await update(true);
}

async function update(manual = false) {
  if (!manual && (refreshing || loading || writing || conflict || $("dialog").open || document.hidden)) return;
  const marker = ++generation;
  refreshing = true;
  viewFailure = detailFailure = "";
  if (manual) {
    loading = true;
    if (!conflict) notify("");
    renderSidebar();
    renderMain();
  }
  const previous = JSON.stringify([sessions, library, trees, catalog, selected, feed, detailFailure]);
  try {
    if (view === "sessions") {
      const bindings = await api("sessions");
      if (marker !== generation) return;
      sessions = bindings.sessions;
      conflict = false;
      if (selected && !activeSession()) {
        selected = null;
        resetConversation();
      }
      if (!selected && sessions.length) selected = { type: "session", id: slotKey(sessions[0]) };
    } else if (view === "threads") {
      const page = await api(query("threads", { directory }));
      if (marker !== generation) return;
      library = refreshPage(library, page, "threads", "thread_id", !manual);
    } else if (view === "trees") {
      await loadTrees(true);
      if (marker !== generation) return;
      if (!selected && trees.worktrees.length) selected = { type: "tree", id: trees.worktrees[0].path };
    } else {
      const page = await api("models");
      if (marker !== generation) return;
      catalog = refreshPage(catalog, page, "models", "id", !manual);
    }
    try { await loadSelection(marker, !manual); }
    catch (error) { if (marker === generation) detailFailure = error.message; }
    if (marker === generation && evidenceOpen && view !== "trees") {
      await loadTrees(true).catch(() => null);
    }
    if (marker === generation && !conflict) notify("");
  } catch (error) {
    if (marker !== generation) return;
    viewFailure = error.message;
    notify(error.message, true);
  } finally {
    refreshing = false;
    if (marker === generation) {
      loading = false;
      const now = JSON.stringify([sessions, library, trees, catalog, selected, feed, detailFailure]);
      if (manual || now !== previous || viewFailure) {
        renderSidebar();
        renderMain();
      }
    }
  }
}

$("sidebar-toggle").addEventListener("click", () => toggleSidebar(!sidebarOpen));
$("evidence-toggle").addEventListener("click", () => toggleEvidence(!evidenceOpen));
$("evidence-close").addEventListener("click", () => toggleEvidence(false));
$("dialog-close").addEventListener("click", () => $("dialog").close());
$("dialog").addEventListener("close", () => {
  if (directoryMenu && $("dialog").contains(directoryMenu.element)) directoryMenu.close();
});
$("changes").addEventListener("click", () => {
  const changes = currentChanges();
  if (changes) void showDiff(changes.target, changes.file, changes.exchange);
});
$("bind-session").addEventListener("click", () => openBinding(activeSession()));
$("unbind-session").addEventListener("click", () => confirmUnbind(activeSession()));
$("mode-switch").addEventListener("click", event => {
  if (event.target.dataset.mode) void mutate(activeSession(), "PATCH", { execution_mode: event.target.dataset.mode });
});
document.addEventListener("pointerdown", event => {
  if (directoryMenu && !directoryMenu.element.contains(event.target)) directoryMenu.close();
});
document.addEventListener("scroll", event => {
  if (directoryMenu && event.target instanceof Node && !directoryMenu.element.contains(event.target)) directoryMenu.position();
}, true);
window.addEventListener("resize", () => {
  layoutPanes();
  directoryMenu?.position();
});
compact.addEventListener("change", () => {
  if (compact.matches && sidebarOpen && evidenceOpen) toggleEvidence(true);
  if (!compact.matches && restoreSidebar) {
    restoreSidebar = false;
    toggleSidebar(true);
  }
  layoutPanes();
});
wireSplitter("sidebar", 1);
wireSplitter("evidence", -1);
$("refresh").addEventListener("click", () => update(true));
$("auto").addEventListener("click", () => {
  autoRefresh = !autoRefresh;
  const label = autoRefresh ? "关闭自动刷新" : "开启自动刷新";
  $("auto").setAttribute("aria-pressed", String(autoRefresh));
  $("auto").setAttribute("aria-label", label);
  $("auto").title = label;
});
$("search-toggle").addEventListener("click", () => {
  $("filter").hidden = !$("filter").hidden;
  $("search-toggle").setAttribute("aria-expanded", !$("filter").hidden);
  if (!$("filter").hidden) $("filter").focus();
  else { $("filter").value = ""; renderSidebar(); if (view === "models") renderMain(); }
});
$("filter").addEventListener("input", () => { renderSidebar(); if (view === "models") renderMain(); });
for (const item of document.querySelectorAll("[data-view]")) item.addEventListener("click", () => openView(item.dataset.view));
toggleSidebar(sidebarOpen);
try { meta = await api("meta"); }
catch (error) { viewFailure = error.message; showStage(empty(error.message)); }
if (meta) {
  await update(true);
  setInterval(() => { if (autoRefresh) void update(); }, 20000);
}
