import { execFile } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { bridgeActivity, bridgeOpenStatus, cleanupText, rowDetails, rowTitle, tabs } from "./tui-display.mjs";
import { cleanLine, copyText, editLine, frameWriter, startTerminal, wrapLine } from "./tui-terminal.mjs";
import {
  clampSplit,
  defaultSettings,
  loadLogo,
  loadSettings,
  logoNames,
  parseRefreshInterval,
  saveSettings,
  settingsPath,
  themes,
  validateBackground,
} from "./tui-settings.mjs";
import { actions, settingGroups, topActions, renderTui } from "./tui-view.mjs";
import { backgroundCache, imageBrightness, localImagePath, terminalBackgroundSnippet } from "./tui-background.mjs";
import { logoCache } from "./tui-logo.mjs";
import { serviceMessage, translate } from "./tui-language.mjs";
import { openMonitorData } from "./tui-monitor-data.mjs";
import { createMonitor } from "./tui-monitor.mjs";

const commands = [
  ["home", "返回首页"],
  ["sessions", "管理桥接会话"],
  ["bind", "选择 Codex 会话并绑定"],
  ["unbind", "选择会话并确认解绑"],
  ["mode", "切换 App 或 CLI"],
  ["threads", "浏览本地 Codex 会话"],
  ["models", "查看模型和推理强度"],
  ["worktrees", "检查工作树与清理阻塞项"],
  ["tasks", "查看任务与草稿"],
  ["theme", "实时预览主题"],
  ["settings", "自定义外观和启动偏好"],
  ["monitor", "查看实时星树监控"],
  ["refresh", "刷新当前面板"],
  ["help", "查看快捷键"],
  ["quit", "退出终端管理器"],
];
const boards = new Set(["home", "settings", ...tabs.map((tab) => tab.id)]);
const liveBoards = new Set(["home", "sessions", "tasks"]);
const taskLimit = 50;
const freshScroll = (index = 0) => ({ index, offset: 0 });
const themeHints = {
  "mist-blue": "钢蓝边框，冰蓝与薄荷绿强调",
  "pink-night": "梅紫深底，樱粉与薄荷绿强调",
  "codex-obsidian": "近黑底色，简洁的冷灰层次",
  transparent: "借用终端底色与透明度",
  "tokyo-night": "靛蓝暗底，明亮的蓝紫强调",
  "claude-warm": "暖炭底色与陶土色强调",
  "clean-light": "明亮底色与沉稳蓝色文字",
  "minimal-ansi": "适用于 16 色兼容终端",
};

export function parseTuiCommand(text) {
  const [command, value, ...rest] = text.trim().replace(/^\//u, "").split(/\s+/u);
  if (!commands.some(([name]) => name === command)) throw new Error("找不到这条命令。按 / 查看可用命令。");
  const acceptsValue =
    command === "bind" ||
    (command === "mode" && ["app", "cli"].includes(value)) ||
    (command === "monitor" && value === "demo");
  if (rest.length || (value && !acceptsValue)) {
    throw new Error(command === "mode" ? "请输入 mode、mode app 或 mode cli。" : "命令参数无效。");
  }
  return { command, value };
}

export async function runTui(
  service,
  config,
  {
    input = process.stdin,
    output = process.stdout,
    lifecycle = process,
    clipboard = copyText,
    settingsFile = settingsPath(),
    sampleBackground,
    sampleLogo,
    pollInterval,
    startupView,
    monitorDemo = false,
    connect,
    getMonitorConfig = () => config,
    openMonitor = openMonitorData,
    monitorPollInterval,
    animationInterval,
    monitorClock,
  } = {},
) {
  const initial = loadSettings(settingsFile);
  let saved = initial.settings;
  let appearance = saved;
  let logo = loadLogo(saved, config.workspace);
  let renderedLogo = logo;
  let background = {};
  let view = startupView ?? saved.startup;
  let scroll = freshScroll();
  let category = 0;
  let themePreview;
  const detailScroll = { offset: 0, max: 0, page: 1 };
  let splitRatio = saved.splitRatio;
  let drag;
  let lastDividerTap;
  let hover = -1;
  let overDivider = false;
  let branch = "";
  let branchWorkspace;
  let composer = { text: "", cursor: 0 };
  let focus = { area: "input", index: 0 };
  let rows = [];
  let showUnbound = false;
  let query = "";
  let directory = config.workspace;
  let provider;
  let nextCursor;
  let loadedMoreThreads = false;
  let boundCount;
  let bindingTarget;
  let prompt;
  let modal;
  const t = (message, ...values) => translate(appearance.language, message, ...values);
  let notice = t(initial.notice);
  let copyFallback;
  let active;
  let needsLoad = false;
  let exited = false;
  let pollTimer;
  let refreshing;
  let monitorWarning;
  let frame;
  let dirty = true;
  let finish;
  const finished = new Promise((resolve) => {
    finish = resolve;
  });
  let backgrounds = backgroundCache(config.workspace, draw, sampleBackground);
  const logos = logoCache(draw, sampleLogo);
  const present = frameWriter(output);

  const board = () => (themePreview ? "theme" : view);
  const settingsActive = () => Boolean(themePreview) || view === "settings";
  const settingsScroll = () => themePreview?.scroll ?? scroll;
  const currentCategory = () => (themePreview ? 0 : category);
  const monitor = createMonitor({
    async open() {
      const next = await getMonitorConfig();
      if (view !== "monitor" || monitor.state.demo || exited) return null;
      useConfig(next);
      return openMonitor(next);
    },
    translate: t,
    pollInterval: monitorPollInterval,
    animationInterval,
    clock: monitorClock,
    redraw() {
      if (board() === "monitor") draw(false, true);
    },
    onError(message) {
      monitorWarning = message;
    },
  });

  function useConfig(next) {
    if (next.workspace !== config.workspace) {
      backgrounds.close();
      backgrounds = backgroundCache(next.workspace, draw, sampleBackground);
      background = {};
      logo = renderedLogo = loadLogo(appearance, next.workspace);
      branch = "";
      directory = next.workspace;
    }
    config = next;
  }

  function readBranch() {
    const cwd = config.workspace;
    if (branchWorkspace === cwd) return;
    branchWorkspace = cwd;
    execFile(
      "git",
      ["--no-optional-locks", "symbolic-ref", "--quiet", "--short", "HEAD"],
      {
        cwd,
        windowsHide: true,
        timeout: 1800,
        maxBuffer: 4096,
      },
      (error, name) => {
        if (!error && name.trim() && config.workspace === cwd) {
          branch = cleanLine(name.trim());
          if (board() !== "monitor") draw();
        }
      },
    );
  }

  function startPolling() {
    const interval = pollInterval ?? saved.refreshSeconds * 1000;
    if (!pollTimer && interval > 0 && service?.poll) pollTimer = setInterval(poll, interval).unref();
  }

  async function management() {
    if (!service) {
      const connected = await connect();
      service = connected.service;
      if (!exited) useConfig(connected.config);
    }
    if (!exited && view !== "monitor") {
      readBranch();
      startPolling();
    }
    return service;
  }
  function hasTop() {
    return board() !== "home" || appearance.homeButtons;
  }

  function settingRows(group = currentCategory()) {
    const item = (key, label, value, hint, kind = "choice") => ({
      key,
      label: t(label),
      value: t(value),
      hint: t(hint),
      kind,
    });
    if (group === 0) {
      const themesList = Object.entries(themes).map(([value, config]) => ({
        kind: "theme",
        label: t(config.label),
        value,
        hint: t(themeHints[value]),
        checked: value === saved.theme,
      }));
      if (!themePreview)
        themesList.push(
          item(
            "background",
            "背景底色",
            appearance.background || "使用主题默认",
            "输入 #RRGGBB。透明主题使用终端背景，ANSI 兼容主题使用最接近的 16 色。",
            "button",
          ),
        );
      return themesList;
    }
    if (group === 1)
      return [
        item(
          "imageFile",
          "背景图片路径",
          appearance.imageFile || "选择本地 PNG、JPG 或 BMP",
          "本地 PNG、JPG 或 BMP，支持工作区相对路径。",
          "button",
        ),
        item("brightness", "图片亮度", `${appearance.brightness}%`, "较低的亮度让文字更清楚。", "slider"),
        item("clearImage", "清除背景图片", "", "恢复纯色或终端背景。", "button"),
        item("terminalImage", "高清终端背景配置", "", "切换为透明主题并复制 Windows Terminal 配置片段。", "button"),
      ];
    if (group === 2)
      return [
        ...Object.entries(logoNames).map(([value, label]) => ({
          kind: "logo",
          label: t(label),
          value,
          hint: value === "custom" ? t("支持文本和图片，推荐透明底 PNG。") : value,
          checked: value === saved.logo,
        })),
        item(
          "logoFile",
          "自定义徽标",
          appearance.logoFile || "选择 .txt 或本地图片",
          "支持 UTF-8 .txt、PNG、JPG、JPEG 或 BMP。图片推荐透明底 PNG，文本上限 8 KiB、8 行。",
          "button",
        ),
      ];
    if (group === 3)
      return [
        item(
          "language",
          "语言 / Language",
          appearance.language === "en" ? "English" : "简体中文",
          "立即切换整个终端界面的语言。",
        ),
        item("startup", "启动视图", appearance.startup === "home" ? "首页" : "会话", "决定下次启动时打开的视图。"),
        {
          ...item("homeButtons", "首页快捷按钮", "", "首页保留 / 命令入口。", "toggle"),
          enabled: appearance.homeButtons,
        },
        item("density", "列表密度", appearance.density === "comfortable" ? "舒展" : "紧凑", "调整业务列表的行间距。"),
        {
          ...item("mouse", "终端鼠标", "", "切换鼠标点击和滚轮上报。键盘始终可用。", "toggle"),
          enabled: appearance.mouse,
        },
        item(
          "refreshSeconds",
          "自动刷新间隔",
          appearance.refreshSeconds % 60 === 0
            ? t("{0} 分钟", appearance.refreshSeconds / 60)
            : t("{0} 秒", appearance.refreshSeconds),
          "设置会话、绑定候选和任务的刷新频率，例如 30 秒或 2 分钟。",
          "button",
        ),
      ];
    return [
      item("reset", "恢复默认设置", "", "立即保存默认外观和操作偏好。", "button"),
      item(null, "agydex", "", "零新增依赖的本地 Codex 桥接工作台。"),
    ];
  }

  function visibleRows() {
    if (settingsActive()) return settingRows();
    if (view === "monitor") return [];
    const records =
      view === "sessions" ? rows.filter((row) => !hiddenByArchive(row) && (showUnbound || row.thread_id)) : rows;
    if (!query || view === "home") return records;
    const term = query.toLowerCase();
    return records.filter((row) =>
      [rowTitle(view, row, t, appearance.language), ...rowDetails(view, row, t, appearance.language)]
        .join(" ")
        .toLowerCase()
        .includes(term),
    );
  }

  function restoreSelection(previous) {
    const current = visibleRows();
    const index = previous
      ? current.findIndex((row) => {
          if (view === "sessions") return sameBridgeSession(row, previous);
          if (view === "threads") return row.thread_id === previous.thread_id;
          return row.id === previous.id;
        })
      : -1;
    scroll.index = index >= 0 ? index : Math.min(scroll.index, Math.max(0, current.length - 1));
    if (index < 0) detailScroll.offset = 0;
  }

  function sameBridgeSession(row, other) {
    return row.owner === other.owner && row.session_name === other.session_name;
  }

  function unboundCount() {
    return view === "sessions" ? rows.filter((row) => !row.thread_id && !hiddenByArchive(row)).length : 0;
  }

  function archiveKey(row) {
    return JSON.stringify([config.stateDb, row.owner, row.session_name]);
  }

  function isArchived(row) {
    return saved.archivedBridgeSessions?.includes(archiveKey(row)) ?? false;
  }

  function hiddenByArchive(row) {
    return !row.busy && row.antigravity?.status === "idle" && isArchived(row);
  }

  function menuEntries(value) {
    const filter = value.trim().toLowerCase().split(/\s/u, 1)[0];
    return commands
      .map(([name, label]) => ({ value: name, label: "/" + name, detail: t(label) }))
      .filter(({ value, detail }) => value.includes(filter) || detail.toLowerCase().includes(filter));
  }

  function draw(force = false, reuseAssets = false) {
    if (exited) return;
    const columns = output.columns ?? 80;
    const height = output.rows ?? 24;
    if (!reuseAssets) background = backgrounds.read(appearance, columns, height);
    frame = renderTui(columns, height, {
      board: board(),
      rows: visibleRows(),
      scroll: settingsScroll(),
      category: currentCategory(),
      categoryCounts: [Object.keys(themes).length + (themePreview ? 0 : 1), 4, Object.keys(logoNames).length + 1, 6, 2],
      context:
        view === "threads"
          ? directory
          : view === "models" && provider
            ? t("提供方 {0}", provider)
            : view === "worktrees"
              ? t("工作树检查与失效记录")
              : "",
      workspace: config.workspace,
      scope: config.scope,
      defaultMode: config.defaultMode,
      settings: appearance,
      logo,
      boundCount,
      logoFor(width, rows) {
        if (!reuseAssets) renderedLogo = logos.read(logo, appearance.theme, width, rows);
        return renderedLogo;
      },
      query,
      nextCursor,
      showUnbound,
      unboundCount: unboundCount(),
      active,
      modal,
      prompt,
      focus,
      input: composer,
      t,
      notice: notice || (view === "monitor" && monitorWarning ? t("无法读取实时监控。 {0}", monitorWarning) : ""),
      monitor: monitor.state,
      branch,
      splitRatio,
      dragging: Boolean(drag),
      hover,
      overDivider,
      detailScroll,
      binding: bindingTarget,
      themePreview: Boolean(themePreview),
      savedTheme: saved.theme,
      savedLogo: saved.logo,
      image: background.image,
      backgroundNotice: background.notice,
    });
    present(frame, force === true);
    dirty = false;
  }

  function operate(job) {
    if (active) throw new Error("正在处理上一项操作，请稍后再试。");
    active = Promise.resolve()
      .then(job)
      .catch((error) => {
        if (exited) return;
        notice =
          error.errcode === 5 || error.errcode === 6
            ? t("桥接数据库正在处理其他请求，请刷新后重试。")
            : t("操作未完成。 {0}", serviceMessage(t, error.message));
      })
      .finally(() => {
        active = undefined;
        if (exited) return;
        if (needsLoad) queueLoad();
        draw();
      });
  }

  async function load({ append = false } = {}) {
    const board = view;
    const targetScroll = scroll;
    if (board === "settings" || board === "monitor") return;
    await management();
    if (exited || scroll !== targetScroll) return;
    if (board === "threads" || board === "models") {
      const cursor = append ? nextCursor : undefined;
      const result = await service[board]({ directory, cursor });
      if (scroll !== targetScroll) return;
      const key = board === "threads" ? "thread_id" : "id";
      const loaded = new Set(append ? rows.map((row) => row[key]) : []);
      const page = result[board]
        .filter((row) => !loaded.has(row[key]))
        .map((row) => (board === "threads" ? { ...row, workspace: directory } : row));
      rows = [...(append ? rows : []), ...page];
      nextCursor = result.next_cursor !== cursor ? result.next_cursor : null;
      if (board === "threads") loadedMoreThreads = append;
      if (board === "models") provider = result.configured.model_provider;
    } else if (board === "home" || board === "sessions") {
      const sessions = await service.sessions({
        includeDetails: board === "sessions",
        includeAntigravity: board === "sessions",
      });
      boundCount = sessions.filter((row) => row.thread_id).length;
      if (scroll === targetScroll && board === "sessions") rows = sessions;
    } else {
      const result =
        board === "tasks"
          ? await service.tasks(taskLimit, { includeDetails: true })
          : await service.worktrees({ includeDetails: true });
      if (scroll !== targetScroll) return;
      rows = board === "tasks" ? result : result.worktrees;
    }
  }

  function poll() {
    if (exited || active || refreshing || prompt || drag || themePreview || composer.text) return;
    if (modal && !modal.reload) return;
    if (!modal && !liveBoards.has(view) && (view !== "threads" || loadedMoreThreads)) return;

    const currentScroll = scroll;
    const currentModal = modal;
    const currentComposer = composer;
    const stillCurrent = () =>
      !exited &&
      !active &&
      !prompt &&
      !drag &&
      !themePreview &&
      scroll === currentScroll &&
      modal === currentModal &&
      composer === currentComposer;
    refreshing = refresh(stillCurrent, currentModal)
      .catch((error) => {
        if (!stillCurrent()) return;
        if ([5, 6].includes(error.errcode & 255)) return;
        const warning = t("本地状态刷新失败。 {0}", serviceMessage(t, error.message));
        if (notice !== warning) {
          notice = warning;
          draw(false, true);
        }
      })
      .finally(() => {
        refreshing = undefined;
      });
  }

  async function refresh(stillCurrent, currentModal) {
    if (currentModal) {
      const entries = await currentModal.reload();
      if (!stillCurrent() || isDeepStrictEqual(entries, currentModal.entries)) return;
      const selected = currentModal.entries[currentModal.scroll.index]?.value;
      const index = selected ? entries.findIndex((entry) => sameBridgeSession(entry.value, selected)) : -1;
      currentModal.entries = entries;
      if (index >= 0) currentModal.scroll.index = index;
    } else if (view === "threads") {
      const previousRows = rows;
      const result = await service.threads({ directory, refreshScope: false });
      if (!stillCurrent() || rows !== previousRows) return;
      const page = result.threads.map((row) => ({ ...row, workspace: directory }));
      if (isDeepStrictEqual(page, rows) && result.next_cursor === nextCursor) return;
      const previous = visibleRows()[scroll.index];
      rows = page;
      nextCursor = result.next_cursor;
      restoreSelection(previous);
    } else {
      if (view === "sessions") await service.refreshAntigravity?.();
      if (!stillCurrent()) return;
      const snapshot = service.poll(view, rows, taskLimit);
      if (!snapshot) return;
      const changed = snapshot.rows && !isDeepStrictEqual(snapshot.rows, rows);
      if (!changed && snapshot.boundCount === boundCount) return;
      boundCount = snapshot.boundCount;
      if (changed) {
        const previous = visibleRows()[scroll.index];
        rows = snapshot.rows;
        restoreSelection(previous);
        if (focus.area === "history" && !unboundCount()) focus = { area: "list", index: 0 };
      }
    }
    draw(false, true);
  }

  function queueLoad() {
    needsLoad = false;
    if (view === "settings" || view === "monitor") return;
    if (active) needsLoad = true;
    else operate(load);
  }

  function navigate(board, keepBinding = false, demo = false) {
    if (themePreview) closeTheme();
    if (!keepBinding) bindingTarget = undefined;
    if (view === board) {
      if (board === "monitor" && demo) monitor.enter(true);
      return;
    }
    if (view === "monitor") monitor.leave();
    if (drag) splitRatio = saved.splitRatio;
    drag = undefined;
    lastDividerTap = undefined;
    applied(saved);
    view = board;
    showUnbound = false;
    scroll = freshScroll();
    rows = [];
    query = "";
    composer = { text: "", cursor: 0 };
    focus = { area: "input", index: 0 };
    detailScroll.offset = 0;
    if (board === "settings") {
      category = 0;
      scroll = freshScroll(Object.keys(themes).indexOf(saved.theme));
    }
    nextCursor = undefined;
    loadedMoreThreads = false;
    notice = bindingTarget ? t("为 {0} 选择 Codex 会话，再按 Enter 或点击绑定。", bindingTarget.session_name) : "";
    if (board === "monitor") monitor.enter(demo);
    else queueLoad();
  }

  function ask(label, submit, { initial = "", change, cancel } = {}) {
    prompt = { label: t(label), text: initial, cursor: initial.length, submit, change, cancel };
  }

  function confirm(label, job, hint, preview = []) {
    const width = Math.max(1, Math.min(66, (output.columns ?? 80) - 5) - 5);
    const info = preview.flatMap((line) => wrapLine(line, width)).map((label) => ({ label, readOnly: true }));
    choose(
      [...info, { value: false, label: t("取消") }, { value: true, label: t("确认") }],
      label,
      (value) => {
        if (value) operate(job);
        else notice = t("已取消。");
      },
      { hint },
    );
  }

  function applied(settings) {
    const logoChanged = appearance.logo !== settings.logo || appearance.logoFile !== settings.logoFile;
    appearance = settings;
    if (logoChanged) logo = loadLogo(appearance, config.workspace);
  }

  function persist(fields) {
    const { archivedBridgeSessions } = loadSettings(settingsFile).settings;
    const updated = { ...saved, archivedBridgeSessions, ...fields };
    const intervalChanged = updated.refreshSeconds !== saved.refreshSeconds;
    saveSettings(settingsFile, updated);
    saved = updated;
    if (intervalChanged && pollInterval === undefined) {
      clearInterval(pollTimer);
      pollTimer = undefined;
      startPolling();
    }
    if (fields.splitRatio !== undefined) splitRatio = updated.splitRatio;
    applied(saved);
    terminal.setMouse(saved.mouse);
    notice = t("设置已保存。");
  }

  function choose(entries, title, submit, { index = 0, hover, cancel, hint, anchor, reload, emptyLabel } = {}) {
    if (!entries.length && !emptyLabel) throw new Error("没有可选记录。");
    modal = {
      kind: "pick",
      title: t(title),
      entries,
      scroll: freshScroll(index),
      submit,
      hover,
      cancel,
      hint,
      anchor,
      reload,
      emptyLabel,
    };
  }

  function editChoices(key, title, entries, live = false) {
    const choices = entries.map(([value, label]) => ({ value, label: t(label) }));
    choose(choices, title, (value) => persist({ [key]: value }), {
      index: Math.max(
        0,
        choices.findIndex((item) => item.value === saved[key]),
      ),
      hover: live ? (value) => applied({ ...saved, [key]: value }) : undefined,
      cancel: live ? () => applied(saved) : undefined,
      hint: live ? "↑↓ 实时预览   Enter 保存   Esc 恢复" : undefined,
      anchor: key === "logo" ? "bottom" : undefined,
    });
  }

  function editSetting(key) {
    switch (key) {
      case "language":
        return editChoices(
          key,
          "语言 / Language",
          [
            ["zh-CN", "简体中文"],
            ["en", "English"],
          ],
          true,
        );
      case "imageFile":
        return ask("背景图片路径", (value) => persist({ imageFile: value.trim() }), { initial: saved.imageFile });
      case "clearImage":
        return persist({ imageFile: "" });
      case "terminalImage":
        return terminalImage();
      case "background":
        return ask(
          "背景色 #RRGGBB（留空恢复）",
          (value) => {
            try {
              persist({ background: validateBackground(value) });
            } catch (error) {
              applied(saved);
              throw error;
            }
          },
          {
            initial: saved.background,
            change: (value) => {
              if (!value.trim() || /^#[a-f0-9]{6}$/iu.test(value.trim()))
                applied({ ...saved, background: validateBackground(value) });
            },
            cancel: () => applied(saved),
          },
        );
      case "logoFile":
        return ask("徽标路径（.txt 或图片）", (value) => persist({ logo: "custom", logoFile: value.trim() }), {
          initial: saved.logoFile,
          change: (value) => applied({ ...saved, logo: "custom", logoFile: value.trim() }),
          cancel: () => applied(saved),
        });
      case "startup":
        return editChoices(
          key,
          "启动视图",
          [
            ["home", "首页"],
            ["sessions", "会话"],
          ],
          true,
        );
      case "density":
        return editChoices(
          key,
          "列表密度",
          [
            ["comfortable", "舒展"],
            ["compact", "紧凑"],
          ],
          true,
        );
      case "refreshSeconds":
        return ask(
          "自动刷新间隔（例如 30s 或 2m）",
          (value) => persist({ refreshSeconds: parseRefreshInterval(value) }),
          { initial: `${saved.refreshSeconds}s` },
        );
      case "homeButtons":
      case "mouse":
        return persist({ [key]: !saved[key] });
      case "reset":
        return persist(defaultSettings);
    }
  }

  function openTheme() {
    if (!themePreview) themePreview = { scroll: freshScroll(Object.keys(themes).indexOf(saved.theme)), focus };
    focus = { area: "list", index: 0 };
  }

  function closeTheme() {
    if (!themePreview) return;
    focus = themePreview.focus;
    themePreview = undefined;
    applied(saved);
  }

  function selectCategory(index) {
    if (themePreview) {
      if (index === 0) return;
      navigate("settings");
    }
    applied(saved);
    category = Math.max(0, Math.min(settingGroups.length - 1, index));
    scroll = freshScroll(
      category === 0
        ? Object.keys(themes).indexOf(saved.theme)
        : category === 2
          ? Object.keys(logoNames).indexOf(saved.logo)
          : 0,
    );
    notice = "";
  }

  function saveSettingRow(row) {
    if (!row) return;
    if (row.kind === "theme") {
      persist({ theme: row.value });
      closeTheme();
    } else if (row.kind === "logo") {
      persist({ logo: row.value });
    } else if (row.key) editSetting(row.key);
  }

  function brightnessStep(delta) {
    const current = imageBrightness.indexOf(saved.brightness);
    const value = imageBrightness[Math.max(0, Math.min(imageBrightness.length - 1, current + delta))];
    if (value !== saved.brightness) persist({ brightness: value });
  }

  function saveSplit() {
    if (saved.splitRatio === splitRatio) return;
    const updated = { ...saved, splitRatio };
    saveSettings(settingsFile, updated);
    saved = updated;
    appearance = { ...appearance, splitRatio };
    notice = t("分隔线位置已保存。");
  }

  function terminalImage() {
    const show = (input) =>
      operate(async () => {
        const file = await localImagePath(config.workspace, input);
        const snippet = terminalBackgroundSnippet(file, saved.brightness);
        persist({ theme: "transparent", imageFile: file });
        notice = t("已切换为透明主题。请将片段中的字段合并到 Windows Terminal 配置文件的对应配置中。");
        modal = {
          kind: "snippet",
          title: t("高清终端背景配置"),
          scroll: freshScroll(),
          snippet,
          entries: snippet.split("\n").map((label) => ({ label })),
        };
      });
    const askPath = () => ask("背景图片路径", show, { initial: saved.imageFile });
    if (!saved.imageFile) return askPath();
    return choose(
      [
        { value: saved.imageFile, label: t("使用当前图片") },
        { value: "", label: t("输入另一张图片") },
      ],
      "高清终端背景配置",
      (path) => (path ? show(path) : askPath()),
    );
  }

  function showHelp() {
    const lines = [
      "输入 / 打开命令菜单，继续输入即可筛选",
      "Tab 在输入栏、顶部按钮、列表、动作栏间切换",
      "↑↓ / ←→ 移动光标，Enter 确认，Esc 返回",
      "聚焦记录概览后，用方向键、翻页键或鼠标滚轮查看全部信息",
      "在业务列表输入文本即可筛选，Esc 清空",
      "PageUp / PageDown 翻页，Backspace / Delete 编辑",
      "/theme 预览主题，/settings 调整偏好",
      "拖动分隔线可调整栏宽，双击复位",
      "输入 /quit 或按 Ctrl+C 退出",
    ];
    modal = {
      kind: "help",
      title: t("快捷键"),
      entries: lines.map((label) => ({ label: t(label) })),
      scroll: freshScroll(),
    };
  }

  async function change(slot, name, value) {
    const result = await service.changeBinding(slot, name, value);
    bindingTarget = undefined;
    if (view === "threads" && name === "bind" && !slot.thread_id) navigate("sessions");
    else if (view === "sessions" || view === "home") await load();
    notice = serviceMessage(t, result.message);
    if (result.note) notice += " " + serviceMessage(t, result.note);
  }

  function pasteBinding(slot) {
    ask("Codex 会话链接或 UUID", (value) => operate(() => change(slot, "bind", value)));
  }

  function chooseSource(slot) {
    choose(
      [
        { value: "browse", label: t("浏览 Codex 会话") },
        { value: "paste", label: t("粘贴链接或 UUID") },
      ],
      t(slot.thread_id ? "更换绑定 · {0}" : "绑定 {0}", slot.session_name),
      (source) => {
        if (source === "paste") pasteBinding(slot);
        else {
          bindingTarget = slot;
          navigate("threads", true);
          notice = t("为 {0} 选择 Codex 会话，再按 Enter 或点击绑定。", slot.session_name);
        }
      },
    );
  }

  function chooseSessions(
    test,
    title,
    submit,
    { focused, includeNew = false, noMatches = "当前工作区没有符合条件的会话。" } = {},
  ) {
    if (focused && test(focused)) {
      submit(focused);
      return;
    }
    const origin = scroll;
    operate(async () => {
      const connected = await management();
      const loadEntries = async (refreshScope) => {
        const sessions = await connected.sessions({ includeAntigravity: true, includeNew, refreshScope });
        return sessions.filter(test).map((slot) => ({
          value: slot,
          label: slot.thread_id
            ? `[${t("已绑定")}] ${rowTitle("sessions", slot, t, appearance.language)}`
            : [slot.session_name, slot.owner_short, bridgeOpenStatus(slot, t), bridgeActivity(slot)]
                .filter(Boolean)
                .join("  ·  "),
        }));
      };
      const entries = await loadEntries(true);
      if (exited || scroll !== origin || modal || prompt) return;
      if (!entries.length && !includeNew) throw new Error(noMatches);
      choose(
        entries,
        title,
        submit,
        includeNew
          ? {
              reload: () => loadEntries(false),
              emptyLabel: "等待可绑定的 agydex 会话…",
            }
          : undefined,
      );
    });
  }

  const canSetModel = (slot) => slot.thread_id && !slot.busy && !hiddenByArchive(slot);

  function chooseModelEffort(slot, model) {
    const entries = [
      { value: null, label: t("默认强度") },
      ...model.supported_reasoning_efforts.map((value) => ({ value, label: value })),
    ];
    const index = slot.cli_model === model.model ? entries.findIndex((entry) => entry.value === slot.cli_effort) : 0;
    choose(
      entries,
      t("推理强度 · {0}", model.model),
      (effort) => operate(() => change(slot, "model", { model: model.model, effort })),
      { index: Math.max(0, index) },
    );
  }

  function chooseSessionModel(slot, cursor) {
    const origin = scroll;
    return operate(async () => {
      const { models, next_cursor: next } = await service.sessionModels(slot, { cursor });
      if (exited || scroll !== origin || modal || prompt) return;
      const entries = [
        { value: null, label: t("跟随 Codex 默认") },
        ...models.map((model) => ({ value: model, label: model.model })),
      ];
      if (next && next !== cursor) entries.push({ value: next, label: t("下一页模型") });
      const index = slot.cli_model ? entries.findIndex((entry) => entry.value?.model === slot.cli_model) : 0;
      choose(
        entries,
        t("CLI 模型 · {0}", slot.session_name),
        (selected) => {
          if (typeof selected === "string") return chooseSessionModel(slot, selected);
          if (!selected) return operate(() => change(slot, "model", {}));
          return chooseModelEffort(slot, selected);
        },
        { index: Math.max(0, index) },
      );
    });
  }

  function bindNew(threadId) {
    return chooseSessions(
      (slot) => !slot.busy && !slot.thread_id && !hiddenByArchive(slot),
      "选择未绑定的桥接会话",
      (slot) => operate(() => change(slot, "bind", threadId)),
      { includeNew: true },
    );
  }

  function setSessionArchived(slot, archived) {
    const stored = loadSettings(settingsFile);
    if (stored.notice) throw new Error(stored.notice);
    const keys = new Set(stored.settings.archivedBridgeSessions);
    const key = archiveKey(slot);
    if (archived) keys.add(key);
    else keys.delete(key);
    persist({ archivedBridgeSessions: [...keys] });
    restoreSelection(slot);
    notice = t(archived ? "桥接会话已归档。" : "桥接会话已恢复。");
  }

  function copy(value) {
    operate(async () => {
      if (await clipboard(value)) notice = t("已复制。");
      else {
        notice = t("剪贴板不可用。可按住 Shift 选取详情区文本，或退出后复制。");
        copyFallback = cleanLine(value);
      }
    });
  }

  function requireRow(row, ...allowed) {
    if (!allowed.includes(view) || !row) throw new Error("请先在相应板块选中一条记录。");
  }

  function runAction(index) {
    return command(actions[view][index][1], undefined, true);
  }

  function command(name, value, fromAction = false) {
    const row = visibleRows()[scroll.index];
    notice = "";
    if (fromAction && (name === "mode" || name === "unbind")) {
      requireRow(row, "sessions");
      if (!row.thread_id) throw new Error("这个会话还没有绑定。");
      if (row.busy) throw new Error(row.busy_reasons.map((reason) => t(reason)).join(t("。")));
    }
    if (boards.has(name)) return navigate(name);
    switch (name) {
      case "quit":
        return terminal.stop();
      case "refresh":
        return view === "monitor" ? monitor.action(2) : queueLoad();
      case "help":
        return showHelp();
      case "theme":
        return openTheme();
      case "monitor":
        return navigate("monitor", false, value === "demo");
      case "editSetting":
        return saveSettingRow(visibleRows()[settingsScroll().index]);
      case "showUnbound":
        showUnbound = !showUnbound;
        return restoreSelection(row);
      case "bind":
        if (value) return bindNew(value);
        return navigate("threads");
      case "chooseThread":
        requireRow(row, "sessions", "threads");
        if (view === "sessions") {
          if (row.busy) throw new Error(row.busy_reasons.map((reason) => t(reason)).join(t("。")));
          return chooseSource(row);
        }
        if (bindingTarget) return operate(() => change(bindingTarget, "bind", row.thread_id));
        return bindNew(row.thread_id);
      case "unbind":
        return chooseSessions(
          (slot) => slot.thread_id && !slot.busy && !hiddenByArchive(slot),
          "选择要解绑的会话",
          (slot) => confirm(t("解绑 {0}（{1}）？", slot.session_name, slot.owner_short), () => change(slot, "unbind")),
          { focused: view === "sessions" ? row : undefined },
        );
      case "mode":
        return chooseSessions(
          (slot) => slot.thread_id && !slot.busy && !hiddenByArchive(slot),
          "选择要切换模式的会话",
          (slot) => {
            if (value) return operate(() => change(slot, "mode", value));
            choose(
              [
                { value: "app", label: t("App  桌面队列") },
                { value: "cli", label: t("CLI  独立终端轮次") },
              ],
              t("执行模式 · {0}", slot.session_name),
              (mode) => operate(() => change(slot, "mode", mode)),
              { index: slot.execution_mode === "cli" ? 1 : 0 },
            );
          },
          { focused: view === "sessions" ? row : undefined },
        );
      case "model":
        requireRow(row, "sessions");
        return chooseSessionModel(row);
      case "archiveSession":
        requireRow(row, "sessions");
        if (row.antigravity?.status === "active") throw new Error("Antigravity 对话仍打开，无法归档。");
        if (row.antigravity?.status !== "idle") throw new Error("无法确认 Antigravity 对话已关闭，无法归档。");
        if (row.busy) throw new Error("桥接会话仍有任务、草稿或占用，无法归档。");
        return confirm(
          t("归档 {0}（{1}）？", row.session_name, row.owner_short),
          async () => {
            await service.checkSessionArchive(row);
            setSessionArchived(row, true);
          },
          "归档后可从「已归档」恢复。",
        );
      case "archivedSessions":
        return chooseSessions(isArchived, "选择要恢复的桥接会话", (slot) => setSessionArchived(slot, false));
      case "resume":
        requireRow(row, "tasks");
        return operate(async () => {
          const result = await service.resume(row.id);
          notice = serviceMessage(t, result.message);
          if (view === "tasks") await load();
        });
      case "dismiss":
        requireRow(row, "tasks");
        return confirm(
          t("停止跟踪 {0}？", row.id.slice(0, 8)),
          async () => {
            const result = await service.dismiss(row.id);
            notice = serviceMessage(t, result.message);
            if (view === "tasks") await load();
          },
          "已派出的任务可能仍在 Codex 中运行。",
        );
      case "copy":
        requireRow(row, "threads", "models", "worktrees");
        return copy({ threads: row.thread_url, models: row.id, worktrees: row.path }[view]);
      case "effort":
        requireRow(row, "models");
        return choose(
          row.supported_reasoning_efforts.map((value) => ({ value, label: value })),
          "选择要复制的推理强度",
          (effort) => copy(`${row.model} / ${effort}`),
        );
      case "applyModel":
        requireRow(row, "models");
        return chooseSessions(
          canSetModel,
          "选择空闲会话",
          (slot) => {
            const origin = scroll;
            return operate(async () => {
              const model = await service.sessionModel(slot, row.model);
              if (!exited && scroll === origin && !modal && !prompt) chooseModelEffort(slot, model);
            });
          },
          { noMatches: "没有空闲的已绑定会话，请等会话空闲后再试。" },
        );
      case "cleanup":
        requireRow(row, "worktrees");
        modal = {
          kind: "help",
          title: t("清理参考"),
          scroll: freshScroll(),
          entries: [row.path, ...cleanupText(row, t).split(t("、")), t("此处只读。请在 Git 中自行确认后清理。")].map(
            (label) => ({ label }),
          ),
        };
        return;
      case "pruneWorktrees": {
        const origin = scroll;
        return operate(async () => {
          const plan = await service.worktreePrunePlan();
          if (exited || scroll !== origin || modal || prompt) return;
          if (!plan.records.length) {
            notice = t("没有可清理的失效工作树记录。");
            return;
          }
          const preview = [
            t("仅清除 Git 失效登记。现有目录和分支会保留。"),
            ...plan.records.flatMap((record) => [record.branch || t("分离 HEAD"), record.path]),
          ];
          confirm(
            "确认清理失效记录",
            async () => {
              const removed = await service.pruneWorktrees(plan);
              if (view === "worktrees") await load();
              notice = t("已清理 {0} 条失效工作树记录。", removed.length);
            },
            undefined,
            preview,
          );
        });
      }
      case "next":
        if (!nextCursor) throw new Error("已经是最后一页。");
        return operate(() => load({ append: true }));
      case "directory": {
        const origin = scroll;
        return operate(async () => {
          const paths = await service.threadDirectories();
          if (scroll !== origin || modal || prompt) return;
          choose(
            paths.map((path) => ({ value: path, label: path })),
            "选择 Codex 会话所在目录",
            (path) => {
              directory = path;
              nextCursor = undefined;
              loadedMoreThreads = false;
              rows = [];
              scroll = freshScroll();
              detailScroll.offset = 0;
              queueLoad();
            },
          );
        });
      }
    }
  }

  function setComposer(value) {
    const previous = composer.text;
    composer = value;
    if (composer.text === previous && modal?.kind === "menu") return;
    if (composer.text !== previous) notice = "";
    if (value.text.startsWith("/")) {
      modal = { kind: "menu", title: t("斜杠命令"), entries: menuEntries(value.text.slice(1)), scroll: freshScroll() };
      return;
    }
    if (modal?.kind === "menu") modal = undefined;
    if (view !== "home" && view !== "settings" && view !== "monitor" && query !== value.text.trim()) {
      query = value.text.trim();
      scroll.index = scroll.offset = 0;
      detailScroll.offset = 0;
    }
  }

  function moveModal(index) {
    const scroll = modal.scroll;
    scroll.index = Math.max(0, Math.min(modal.entries.length - 1, index));
    modal.hover?.(modal.entries[scroll.index]?.value);
  }

  function acceptModal(clicked = false) {
    const current = modal;
    if (current.kind === "snippet") return copy(current.snippet);
    const selected = current.entries[current.scroll.index];
    if (current.kind === "pick" && (!selected || selected.readOnly)) return;
    modal = undefined;
    if (current.kind === "menu") {
      const text = composer.text.slice(1).trim();
      const parsed =
        !clicked && /\s/u.test(text)
          ? parseTuiCommand(text)
          : selected
            ? { command: selected.value }
            : parseTuiCommand(text);
      if (parsed.command === "quit" && !clicked && text !== "quit") {
        setComposer({ text: "/quit", cursor: 5 });
        return;
      }
      composer = { text: "", cursor: 0 };
      command(parsed.command, parsed.value);
    } else if (current.kind === "pick" && selected) {
      try {
        current.submit(selected.value);
      } catch (error) {
        current.cancel?.();
        throw error;
      }
    }
  }

  function select(index) {
    const list = visibleRows();
    const selection = settingsScroll();
    const next = Math.max(0, Math.min(list.length - 1, index));
    if (selection.index !== next) detailScroll.offset = 0;
    selection.index = next;
    if (settingsActive()) {
      const item = list[selection.index];
      if (item?.kind === "theme") applied({ ...saved, theme: item.value });
      else if (item?.kind === "logo") applied({ ...saved, logo: item.value });
      else applied(saved);
    }
    notice = "";
  }

  function scrollDetails(distance, scroll = detailScroll) {
    scroll.offset = Math.max(0, Math.min(scroll.max, scroll.offset + distance));
  }

  function mouse(event) {
    if (event.release) {
      if (!drag) return false;
      if (!drag.moved) lastDividerTap = { x: drag.start, time: performance.now() };
      else lastDividerTap = undefined;
      drag = undefined;
      saveSplit();
      return;
    }
    if (drag && event.button === 32) {
      if (!frame?.split) return false;
      const { x, usable } = frame.split;
      if (event.x !== drag.start) drag.moved = true;
      const ratio = clampSplit((100 * (event.x - x)) / usable);
      if (ratio === splitRatio) return false;
      splitRatio = ratio;
      return;
    }
    const target = frame?.targets.findLast(
      (item) => event.y >= item.y && event.y <= item.bottom && event.x >= item.start && event.x <= item.end,
    );
    if (event.button === 35 || event.button === 32) {
      const next = target?.hit[0] === "top" ? target.hit[1] : -1;
      const divider = target?.hit[0] === "split";
      if (next === hover && divider === overDivider) return false;
      hover = next;
      overDivider = divider;
      return;
    }
    if (event.button === 64 || event.button === 65) {
      const delta = event.button === 64 ? -3 : 3;
      if (modal) moveModal(modal.scroll.index + delta);
      else if (!prompt && board() === "monitor") {
        if (target?.hit[0] === "monitor-detail") {
          focus = { area: "monitor-detail", index: 0 };
          scrollDetails(delta, monitor.state.detailScroll);
        } else {
          focus = { area: "monitor-list", index: 0 };
          monitor.choose(monitor.state.scroll.index + delta);
        }
      } else if (!prompt && board() !== "home") {
        if (target?.hit[0] === "category") {
          focus = { area: "categories", index: 0 };
          selectCategory(currentCategory() + Math.sign(delta));
        } else if (target?.hit[0] === "info") {
          focus = { area: "info", index: 0 };
          scrollDetails(delta);
        } else {
          focus = { area: "list", index: 0 };
          select(settingsScroll().index + delta);
        }
      }
      return;
    }
    if (!target || prompt) return false;
    const [kind, value] = target.hit;
    if (kind === "modal") {
      moveModal(value);
      acceptModal(true);
    } else if (kind === "snippet-copy") {
      acceptModal(true);
    } else if (!modal && kind === "split") {
      if (
        lastDividerTap &&
        Math.abs(event.x - lastDividerTap.x) <= 1 &&
        performance.now() - lastDividerTap.time <= 420
      ) {
        lastDividerTap = undefined;
        splitRatio = defaultSettings.splitRatio;
        saveSplit();
      } else {
        drag = { start: event.x, moved: false };
      }
    } else if (!modal && kind === "category") {
      focus = { area: "categories", index: 0 };
      selectCategory(value);
    } else if (!modal && kind === "info") {
      focus = { area: "info", index: 0 };
    } else if (!modal && kind === "brightness") {
      focus = { area: "list", index: 0 };
      select(visibleRows().findIndex((row) => row.kind === "slider"));
      persist({ brightness: value });
    } else if (!modal && (kind === "save-theme" || kind === "save-logo")) {
      saveSettingRow(visibleRows()[settingsScroll().index]);
    } else if (!modal && kind === "row") {
      focus = { area: "list", index: 0 };
      select(value);
      if (settingsActive()) {
        const item = visibleRows()[value];
        if (item && !["theme", "logo", "slider"].includes(item.kind)) saveSettingRow(item);
      }
    } else if (!modal && kind === "top") {
      focus = { area: "top", index: value };
      command(topActions[value][1]);
    } else if (!modal && kind === "monitor-row") {
      focus = { area: "monitor-list", index: 0 };
      monitor.select(value);
    } else if (!modal && kind === "monitor-detail") {
      focus = { area: "monitor-detail", index: 0 };
    } else if (!modal && kind === "monitor-action") {
      focus = { area: "monitor-actions", index: value };
      monitor.action(value);
    } else if (!modal && kind === "action") {
      focus = { area: "actions", index: value };
      runAction(value);
    } else if (!modal && kind === "history") {
      focus = { area: "history", index: 0 };
      command("showUnbound");
    } else if (!modal && kind === "input") focus = { area: "input", index: 0 };
    else if (!modal && kind === "command") command(value);
  }

  function cycleFocus(step) {
    const hasInfo = frame?.targets.some((target) => target.hit[0] === "info");
    const areas = ["input", ...(hasTop() ? ["top"] : [])];
    if (settingsActive()) areas.push("categories", "list");
    else if (view === "monitor") areas.push("monitor-list", "monitor-detail", "monitor-actions");
    else if (view !== "home")
      areas.push("list", ...(hasInfo ? ["info"] : []), "actions", ...(unboundCount() ? ["history"] : []));
    const index = areas.indexOf(focus.area);
    focus = { area: areas[(index + step + areas.length) % areas.length], index: 0 };
  }

  function handleModal(event) {
    const { key } = event;
    if (key === "escape") {
      const current = modal;
      modal = undefined;
      current.cancel?.();
      if (current.kind === "menu") setComposer({ text: "", cursor: 0 });
      return;
    }
    if (key === "enter") return acceptModal();
    if (modal.kind === "menu" && key === "tab") {
      const selection = modal.entries[modal.scroll.index];
      if (selection) setComposer({ text: "/" + selection.value, cursor: selection.value.length + 1 });
      return;
    }
    if (key === "up" || key === "down") {
      const step = key === "up" ? -1 : 1;
      const index = modal.scroll.index + step;
      const count = modal.entries.length;
      if (modal.kind === "menu" && count > 0) return moveModal((index + count) % count);
      return moveModal(index);
    }
    if (key === "pageup" || key === "pagedown")
      return moveModal(modal.scroll.index + (key === "pageup" ? -frame.page : frame.page));
    if (modal.kind === "menu") setComposer(editLine(composer, event));
    else if (event.text) composer = editLine(composer, event);
  }

  function handle(event) {
    const { key, text } = event;
    if (event.type === "mouse") return mouse(event);
    if (prompt) {
      if (key === "escape" || key === "enter") {
        const current = prompt;
        prompt = undefined;
        if (key === "escape") current.cancel?.();
        else current.submit(current.text);
      } else {
        const previous = prompt.text;
        Object.assign(prompt, editLine(prompt, event));
        if (prompt.text !== previous) prompt.change?.(prompt.text);
      }
      return;
    }
    if (modal) return handleModal(event);
    if (text || key === "backspace" || key === "delete") {
      focus = { area: "input", index: 0 };
      return setComposer(editLine(composer, event));
    }
    if (key === "escape") {
      if (composer.text || query) {
        focus = { area: "input", index: 0 };
        return setComposer({ text: "", cursor: 0 });
      }
      if (themePreview) return closeTheme();
      if (view === "settings" && (saved.theme !== appearance.theme || saved.logo !== appearance.logo))
        return applied(saved);
      return navigate("home");
    }
    if (key === "tab" || key === "backtab") return cycleFocus(key === "tab" ? 1 : -1);
    if (key === "enter") {
      if (focus.area === "top") return command(topActions[focus.index][1]);
      if (focus.area === "actions") return runAction(focus.index);
      if (focus.area === "monitor-actions" && board() === "monitor") return monitor.action(focus.index);
      if (focus.area === "history" && unboundCount()) return command("showUnbound");
      if (focus.area === "list") {
        if (settingsActive()) return command("editSetting");
        if (view === "threads") return command("chooseThread");
      }
      if (composer.text.startsWith("/")) {
        modal = {
          kind: "menu",
          title: t("斜杠命令"),
          entries: menuEntries(composer.text.slice(1)),
          scroll: freshScroll(),
        };
        return acceptModal();
      }
      if (view === "home" || view === "settings" || view === "monitor") notice = t("输入 / 打开命令菜单");
      return;
    }
    if (key === "left" || key === "right") {
      const step = key === "left" ? -1 : 1;
      const items = focus.area === "top" ? topActions : focus.area === "actions" ? actions[view] : undefined;
      if (items) focus.index = (focus.index + step + items.length) % items.length;
      else if (focus.area === "monitor-actions" && board() === "monitor") focus.index = (focus.index + step + 3) % 3;
      else if (focus.area === "categories") selectCategory(currentCategory() + step);
      else if (settingsActive() && focus.area === "list" && visibleRows()[settingsScroll().index]?.kind === "slider") {
        brightnessStep(step);
      } else if (focus.area === "input") setComposer(editLine(composer, event));
      return;
    }
    if (["up", "down", "pageup", "pagedown"].includes(key)) {
      if (board() === "monitor") {
        const picked = focus.area === "monitor-detail";
        const distance = key.startsWith("page") ? (picked ? monitor.state.detailScroll.page : frame.page) : 1;
        const delta = key.endsWith("up") ? -distance : distance;
        if (picked) return scrollDetails(delta, monitor.state.detailScroll);
        focus = { area: "monitor-list", index: 0 };
        return monitor.choose(monitor.state.scroll.index + delta);
      }
      if (board() === "home") {
        if (hasTop()) focus = { area: "top", index: 0 };
        return;
      }
      if (focus.area === "categories" && settingsActive())
        return selectCategory(currentCategory() + (key.endsWith("up") ? -1 : 1));
      if (focus.area === "info" && !settingsActive()) {
        const distance = key.startsWith("page") ? detailScroll.page : 1;
        return scrollDetails(key.endsWith("up") ? -distance : distance);
      }
      focus = { area: "list", index: 0 };
      if (key === "pagedown" && nextCursor && scroll.index >= visibleRows().length - 1) return command("next");
      const distance = key.startsWith("page") ? frame.page : 1;
      select(settingsScroll().index + (key.endsWith("up") ? -distance : distance));
    }
  }

  const terminal = startTerminal({
    input,
    output,
    lifecycle,
    onResize() {
      if ((output.columns ?? 80) < 96 && drag) {
        splitRatio = saved.splitRatio;
        drag = undefined;
      }
      draw(true);
    },
    mouse: saved.mouse,
    onStop() {
      exited = true;
      clearInterval(pollTimer);
      monitor.leave();
      backgrounds.close();
      logos.close();
      finish();
    },
    onInput(event) {
      try {
        if (handle(event) !== false) dirty = true;
      } catch (error) {
        notice = serviceMessage(t, error.message);
        dirty = true;
      }
    },
    onBatch() {
      if (dirty) draw();
    },
  });
  try {
    if (view === "monitor") monitor.enter(monitorDemo);
    else {
      queueLoad();
      readBranch();
      startPolling();
    }
    draw();
    await finished;
    const pending = [active, refreshing].filter(Boolean);
    if (pending.length) {
      await service?.stopReading();
      await Promise.all(pending);
    }
  } finally {
    terminal.stop();
  }
  if (copyFallback) output.write(copyFallback + "\n");
}
