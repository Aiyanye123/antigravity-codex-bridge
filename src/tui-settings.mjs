import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { cleanLine, textWidth } from "./tui-terminal.mjs";
import { imageBrightness, isImagePath } from "./tui-background.mjs";

function palette(label, bg, panel, select, text, muted, faint, border, accent, green, amber, red, logo) {
  return { label, bg, panel, select, text, muted, faint, border, accent, green, amber, red, logo };
}

export const themes = {
  "mist-blue": palette(
    "雾蓝深空",
    "#0b1018",
    "#101925",
    "#20354b",
    "#e2edf9",
    "#9eb1c9",
    "#7b91ac",
    "#233044",
    "#9bd5ff",
    "#78dfc3",
    "#edbd7b",
    "#f597a4",
    "#a8d9ff",
  ),
  "pink-night": palette(
    "樱粉夜色",
    "#170f1c",
    "#22172a",
    "#3a2643",
    "#f4e9f6",
    "#c8adc9",
    "#ab8daf",
    "#503754",
    "#f5aace",
    "#97dec5",
    "#f4c392",
    "#ff9d9d",
    "#ebc7fa",
  ),
  "codex-obsidian": palette(
    "深空黑",
    "#0b0b0c",
    "#121417",
    "#222a36",
    "#e0e5ee",
    "#a0a9b8",
    "#788291",
    "#353b46",
    "#accbff",
    "#a1d7b6",
    "#efc48f",
    "#f0a2a2",
    "#afb9ce",
  ),
  transparent: palette(
    "跟随终端透明",
    null,
    null,
    "#1c3148",
    "#edf5ff",
    "#adc2dc",
    "#8fa7c2",
    "#627c9a",
    "#9bd5ff",
    "#78dfc3",
    "#edbd7b",
    "#f597a4",
    "#a8d9ff",
  ),
  "tokyo-night": palette(
    "东京夜",
    "#101423",
    "#171c2e",
    "#293251",
    "#d9e2fb",
    "#a6b2d4",
    "#8290b6",
    "#3d4c76",
    "#9faeff",
    "#9adbb5",
    "#edc78a",
    "#ff9dad",
    "#aabaff",
  ),
  "claude-warm": palette(
    "暖炭",
    "#1c1917",
    "#25201d",
    "#3c2b24",
    "#efe4d8",
    "#bfb0a0",
    "#a19285",
    "#594237",
    "#efab87",
    "#a1ce9d",
    "#f3c384",
    "#ffad9e",
    "#ddaf9b",
  ),
  "clean-light": palette(
    "素白",
    "#f7f8fa",
    "#ffffff",
    "#e0ebfd",
    "#202a3a",
    "#4f5d70",
    "#616d7d",
    "#a4b1c3",
    "#2353a0",
    "#236b4b",
    "#80521c",
    "#a33544",
    "#476384",
  ),
  "minimal-ansi": palette("ANSI 兼容", 40, 40, 44, 37, 37, 37, 36, 96, 92, 93, 91, 37),
};

export const logoNames = {
  pixel: "彩色像素",
  braille: "Braille 点阵",
  block: "几何字标",
  minimal: "单行徽标",
  custom: "自定义文件",
  hidden: "隐藏",
};
export const defaultSettings = Object.freeze({
  theme: "mist-blue",
  background: "",
  logo: "pixel",
  logoFile: "",
  startup: "home",
  homeButtons: true,
  density: "comfortable",
  mouse: true,
  language: "zh-CN",
  imageFile: "",
  brightness: 18,
  splitRatio: 55,
  refreshSeconds: 4,
});
export const clampSplit = (value) => Math.max(30, Math.min(70, Math.round(value)));
const hexColor = /^#[a-f0-9]{6}$/i;
const maxRefreshSeconds = Math.floor(2_147_483_647 / 1000);
const validRefreshSeconds = (value) => Number.isInteger(value) && value >= 1 && value <= maxRefreshSeconds;

export function parseRefreshInterval(input) {
  const [, amount, unit = "s"] = /^(\d+)\s*(s|sec|seconds?|m|min|minutes?|秒|分钟)?$/iu.exec(input.trim()) ?? [];
  const minutes = unit === "分钟" || unit.toLowerCase().startsWith("m");
  const seconds = Number(amount) * (minutes ? 60 : 1);
  if (!validRefreshSeconds(seconds)) throw new Error("请输入有效的刷新间隔，例如 30s、2m、30秒 或 2分钟。");
  return seconds;
}

export function settingsPath(home = homedir()) {
  return resolve(process.env.AGY_BRIDGE_TUI_CONFIG || join(home, ".config", "agy-bridge", "tui-settings.json"));
}

export function loadSettings(file) {
  let stored;
  try {
    stored = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/u, ""));
  } catch (error) {
    return {
      settings: { ...defaultSettings },
      notice: error.code === "ENOENT" ? "" : "设置文件无法读取，已使用默认设置。",
    };
  }
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
    return { settings: { ...defaultSettings }, notice: "设置文件格式无效，已使用默认设置。" };
  }
  return {
    settings: {
      theme:
        typeof stored.theme === "string" && Object.hasOwn(themes, stored.theme) ? stored.theme : defaultSettings.theme,
      background: typeof stored.background === "string" && hexColor.test(stored.background) ? stored.background : "",
      logo:
        typeof stored.logo === "string" && Object.hasOwn(logoNames, stored.logo) ? stored.logo : defaultSettings.logo,
      logoFile: typeof stored.logoFile === "string" ? stored.logoFile : "",
      startup: stored.startup === "sessions" ? "sessions" : "home",
      homeButtons: typeof stored.homeButtons === "boolean" ? stored.homeButtons : defaultSettings.homeButtons,
      density: stored.density === "compact" ? "compact" : "comfortable",
      mouse: typeof stored.mouse === "boolean" ? stored.mouse : defaultSettings.mouse,
      language: stored.language === "en" ? "en" : "zh-CN",
      imageFile: typeof stored.imageFile === "string" ? stored.imageFile : "",
      brightness: imageBrightness.includes(stored.brightness) ? stored.brightness : defaultSettings.brightness,
      splitRatio: Number.isFinite(stored.splitRatio) ? clampSplit(stored.splitRatio) : defaultSettings.splitRatio,
      refreshSeconds: validRefreshSeconds(stored.refreshSeconds)
        ? stored.refreshSeconds
        : defaultSettings.refreshSeconds,
      ...(Array.isArray(stored.archivedBridgeSessions) && {
        archivedBridgeSessions: stored.archivedBridgeSessions.filter((key) => typeof key === "string"),
      }),
    },
    notice: "",
  };
}

export function saveSettings(file, settings) {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(settings, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  renameSync(temporary, file);
}

export function validateBackground(value) {
  const color = value.trim();
  if (color && !hexColor.test(color)) throw new Error("请输入 #RRGGBB，例如 #142035。留空恢复主题默认底色。");
  return color.toLowerCase();
}

const mini = ">_ AGY Bridge";
const caption = "    AGY × CODEX    ";
const block = [
  "▛" + "▀".repeat(textWidth(caption)) + "▜",
  "▌" + caption + "▐",
  "▙" + "▄".repeat(textWidth(caption)) + "▟",
];

// Draw an original two-tower bridge in Braille cells, using a 2×4 dot grid per cell.
function bridgeLogo() {
  const dots = [
    [0, 3],
    [1, 4],
    [2, 5],
    [6, 7],
  ];
  const pixels = Array.from({ length: 20 }, () => Array(72).fill(false));
  const point = (x, y) => {
    pixels[y][x] = true;
  };
  for (let x = 1; x < 71; x++) {
    const middle = Math.min(x, 71 - x);
    const cable = middle < 13 ? 10 - Math.round((7 * middle) / 13) : 9 - Math.round(6 * ((35 - middle) / 22) ** 2);
    point(x, cable);
    point(x, 13);
    if (middle > 2 && middle < 33 && x % 4 === 1) {
      for (let y = cable + 1; y < 13; y++) point(x, y);
    }
  }
  for (const x of [13, 58]) {
    for (let y = 1; y < 19; y++) {
      point(x - 1, y);
      point(x, y);
    }
    for (let dx = -4; dx <= 3; dx++) {
      point(x + dx, 2);
      point(x + dx, 18);
    }
  }
  return Array.from({ length: 5 }, (_, row) => {
    let line = "";
    for (let x = 0; x < 72; x += 2) {
      let pattern = 0;
      for (let y = 0; y < 4; y++) {
        if (pixels[row * 4 + y][x]) pattern |= 1 << dots[y][0];
        if (pixels[row * 4 + y][x + 1]) pattern |= 1 << dots[y][1];
      }
      line += String.fromCharCode(0x2800 + pattern);
    }
    return line;
  });
}
const braille = bridgeLogo();

function customLogo(file) {
  if (!file || extname(file).toLowerCase() !== ".txt") throw new Error("请选择 UTF-8 .txt 文件。");
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 8192) throw new Error("徽标须为不超过 8 KiB 的文本文件。");
    const bytes = Buffer.alloc(8193);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > 8192) throw new Error("徽标须为不超过 8 KiB 的文本文件。");
    const contents = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
    const lines = contents
      .trimEnd()
      .split(/\r\n?|\n/u)
      .map(cleanLine);
    if (lines.length > 8 || lines.some((line) => textWidth(line) > 100) || !lines.some((line) => line.trim())) {
      throw new Error("徽标须包含 1 至 8 行，每行最多 100 列。");
    }
    return lines;
  } finally {
    closeSync(fd);
  }
}

export function loadLogo(settings, workspace) {
  switch (settings.logo) {
    case "hidden":
      return { lines: [] };
    case "pixel":
      return { lines: [mini], pixel: true };
    case "minimal":
      return { lines: [mini] };
    case "block":
      return { lines: block };
    case "custom": {
      if (!settings.logoFile) return { lines: braille };
      const file = resolve(workspace, settings.logoFile);
      if (isImagePath(file)) return { lines: braille, imageFile: file };
      try {
        return { lines: customLogo(file) };
      } catch {
        return {
          lines: braille,
          notice: "无法加载自定义徽标。请使用 UTF-8 .txt、PNG、JPG、JPEG 或 BMP。已显示点阵徽标。",
        };
      }
    }
    default:
      return { lines: braille };
  }
}

export function fitLogo(logo, width, height) {
  if (!logo.lines.length || height < 1 || textWidth(mini) > width) return [];
  if (logo.lines.length > height || logo.lines.some((line) => textWidth(line) > width)) return [mini];
  return logo.lines;
}
