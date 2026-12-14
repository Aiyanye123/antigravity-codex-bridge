import { themes } from "./tui-settings.mjs";
import { clipLine, textWidth } from "./tui-terminal.mjs";

function rgb(hex) {
  return [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));
}

const ansiColors = [
  "#000000",
  "#aa0000",
  "#00aa00",
  "#aa5500",
  "#0000aa",
  "#aa00aa",
  "#00aaaa",
  "#aaaaaa",
  "#555555",
  "#ff5555",
  "#55ff55",
  "#ffff55",
  "#5555ff",
  "#ff55ff",
  "#55ffff",
  "#ffffff",
].map(rgb);

function ansiBackground(hex) {
  const wanted = rgb(hex);
  let closest = 0;
  let minimum = Infinity;
  for (const [index, sample] of ansiColors.entries()) {
    const distance = sample.reduce((sum, value, channel) => sum + (value - wanted[channel]) ** 2, 0);
    if (distance < minimum) {
      closest = index;
      minimum = distance;
    }
  }
  return closest < 8 ? 40 + closest : 100 + closest - 8;
}

function color(value, background = false) {
  if (typeof value === "number") return String(value);
  if (!value) return background ? "49" : "39";
  return (background ? "48;2;" : "38;2;") + rgb(value).join(";");
}

function pixelColor(pixel) {
  return `${pixel >> 16};${(pixel >> 8) & 255};${pixel & 255}`;
}

function imageColumn(image, width, x) {
  return Math.floor((x * image.width) / (width + 1));
}

function imageRow(image, height, y) {
  return Math.floor((y * image.height) / (height * 2)) * image.width;
}

const wallpaperCache = new WeakMap();

function wallpaper(image, width, height) {
  const cached = wallpaperCache.get(image);
  if (cached?.width === width && cached.height === height) return cached.rows;
  const imageColumns = Array.from({ length: width + 1 }, (_, column) => imageColumn(image, width, column));
  const rows = Array.from({ length: height }, (_, row) => {
    const top = imageRow(image, height, row * 2);
    const bottom = imageRow(image, height, row * 2 + 1);
    const last = image.colors[bottom + imageColumns[width]];
    let bytes = `\x1b[0;48;2;${pixelColor(last)}m\x1b[2K`;
    let start = 0;
    while (start < width) {
      const upper = image.colors[top + imageColumns[start]];
      const lower = image.colors[bottom + imageColumns[start]];
      let end = start + 1;
      while (
        end < width &&
        image.colors[top + imageColumns[end]] === upper &&
        image.colors[bottom + imageColumns[end]] === lower
      )
        end++;
      bytes += `\x1b[38;2;${pixelColor(upper)};48;2;${pixelColor(lower)}m${"▀".repeat(end - start)}`;
      start = end;
    }
    return bytes;
  });
  wallpaperCache.set(image, { width, height, rows });
  return rows;
}

export function createCanvas(columns, height, settings, image) {
  const width = Math.max(0, columns - 1);
  const palette = themes[image && settings.theme === "clean-light" ? "mist-blue" : settings.theme];
  const ansi = settings.theme === "minimal-ansi";
  const override = settings.background && (ansi ? ansiBackground(settings.background) : settings.background);
  const base = palette.bg && (override || palette.bg);
  const panel = palette.panel && (image ? palette.panel : override || palette.panel);
  const popup = settings.theme === "transparent" ? themes["mist-blue"] : palette;
  const backgrounds = { base, panel, select: palette.select, popup: popup.panel, popupSelect: popup.select };
  const spans = Array.from({ length: height }, () => []);
  const erase = `\x1b[0;${color(base, true)}m\x1b[2K`;
  const flat = erase + (base ? " ".repeat(width) : "");
  const targets = [];

  function put(y, x, value, role = "text", surface = "base", limit = width - x + 1, shade, backShade) {
    if (y < 1 || y > height || x < 1 || x > width) return 0;
    const line = clipLine(value, Math.min(limit, width - x + 1));
    if (!line) return 0;
    const floating = surface === "popup" || surface === "popupSelect";
    const bold = ["brand", "strong"].includes(role) ? ";1" : "";
    const colors = floating ? popup : palette;
    const ink = !ansi && shade ? shade : (colors[role] ?? colors.accent);
    const paper = !ansi && backShade ? backShade : backgrounds[surface];
    spans[y - 1].push(`\x1b[${x}G\x1b[0;${color(ink)};${color(paper, true)}${bold}m${line}`);
    return textWidth(line);
  }

  function target(y, start, length, hit, bottom = y) {
    if (length > 0) targets.push({ y, bottom, start, end: start + length - 1, hit });
  }

  function center(y, value, role, x, space, surface, shade) {
    const text = clipLine(value, space);
    put(y, x + Math.floor((space - textWidth(text)) / 2), text, role, surface, space, shade);
  }

  function halfBlock(y, x, upper, lower, surface) {
    if ((!upper && !lower) || y < 1 || y > height || x < 1 || x > width) return;
    let paper = upper ? lower : undefined;
    if (image && surface === "base" && (!upper || !lower)) {
      const row = imageRow(image, height, (y - 1) * 2 + (upper ? 1 : 0));
      const pixel = image.colors[row + imageColumn(image, width, x - 1)];
      paper = "#" + pixel.toString(16).padStart(6, "0");
    }
    put(y, x, upper ? "▀" : "▄", "logo", surface, 1, upper ?? lower, paper);
  }

  function box(x, y, w, h, title = "", active = false, surface = "panel") {
    if (w < 4 || h < 2) return;
    const border = active ? "accent" : "border";
    put(y, x, "╭" + "─".repeat(w - 2) + "╮", border, surface);
    for (let i = 1; i < h - 1; i++) {
      put(y + i, x, "│" + " ".repeat(w - 2) + "│", surface === "popup" ? "muted" : "border", surface);
    }
    put(y + h - 1, x, "╰" + "─".repeat(w - 2) + "╯", border, surface);
    if (title) put(y, x + 2, ` ${title} `, "accent", surface, w - 4);
  }

  function selected(y, x, w, mark = "▍", surface = "select") {
    put(y, x, " ".repeat(w), "text", surface);
    put(y, x, mark, "accent", surface);
  }

  function finish() {
    const paper = image ? wallpaper(image, width, height) : null;
    return {
      columns,
      surface: `${settings.theme}|${settings.background}`,
      image,
      rows: spans.map((row, index) => (paper ? paper[index] : flat) + row.join("")),
    };
  }
  return { put, target, center, halfBlock, box, selected, finish, targets };
}
