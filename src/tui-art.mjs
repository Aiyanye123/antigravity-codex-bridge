import { fitLogo } from "./tui-settings.mjs";

// Original painted bridge. Adjacent source rows share one terminal cell.
const bridge = [
  ".......i...............i.......",
  "......ibi.............ibi......",
  ".....ibmbi...........ibmbi.....",
  "......bmb.............bmb......",
  ".....bbmbb...........bbmbb.....",
  "...i..bmb.i.........i.bmb..i...",
  "..i..bbmbb..ii...ii..bbmbb..i..",
  ".i...b.mb....iiiii....bm.b...i.",
  "i....b.mb...m..i..m...bm.b....i",
  "bbbbbbmbbbbbbbbbbbbbbbbbmbbbbbb",
  "iiiiiiiiiiiiiiiiiiiiiiiiiiiiiii",
  "...b..mb...............bm..b...",
  "....bbmb......m.m......bmbb....",
  "......bb...mm.....mm...bb......",
];
const colors = { i: "#a9e5ff", b: "#538be8", m: "#78e8cd" };

const glyphs = {
  A: ["01110", "11011", "11011", "11111", "11011", "11011", "11011"],
  G: ["01111", "11000", "11000", "11011", "11011", "11011", "01111"],
  Y: ["11011", "11011", "01110", "00100", "00100", "00100", "00100"],
  D: ["11110", "11011", "11011", "11011", "11011", "11011", "11110"],
  E: ["11111", "11000", "11000", "11110", "11000", "11000", "11111"],
  X: ["11011", "11011", "01110", "00100", "01110", "11011", "11011"],
};
const wordmark = Array.from({ length: 7 }, (_, y) =>
  Object.values(glyphs)
    .map((rows) => rows[y].replaceAll("1", "█").replaceAll("0", " "))
    .join(" "),
);
const gradient = ["#c5f2ff", "#b3e5ff", "#a3d9ff", "#92ccff", "#80beff", "#71adf5", "#639ced"];
const lightGradient = ["#16477b", "#205890", "#28629d", "#2d6ba7", "#3275b0", "#347cb6", "#3a85be"];
const wordWidth = wordmark[0].length;

function drawWordmark(frame, x, y, theme) {
  const shades = theme === "clean-light" ? lightGradient : gradient;
  for (const [row, line] of wordmark.entries()) frame.put(y + row, x, line, "brand", "base", wordWidth, shades[row]);
}

function imageLayout(raster, width, available, preview) {
  const rows = Math.ceil(raster.height / 2);
  if (preview) return { height: rows, rows };
  if (width >= raster.width + 5 + wordWidth && available >= wordmark.length) {
    return { height: Math.max(rows, wordmark.length), rows, word: "beside" };
  }
  if (width >= wordWidth && available >= rows + 1 + wordmark.length) {
    return { height: rows + 1 + wordmark.length, rows, word: "below" };
  }
  if (width >= 6 && available > rows) return { height: rows + 1, rows, word: "small" };
  return { height: rows, rows };
}

function paintImage(frame, raster, x, y, rows, surface) {
  const { width, height, pixels } = raster;
  const rowBytes = width * 4;
  const half = (offset) => (pixels[offset + 3] >= 128 ? "#" + pixels.toString("hex", offset, offset + 3) : undefined);
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < width; col++) {
      const top = row * 2 * rowBytes + col * 4;
      const upper = half(top);
      const lower = row * 2 + 1 < height ? half(top + rowBytes) : undefined;
      frame.halfBlock(y + row, x + col, upper, lower, surface);
    }
  }
}

export function artHeight(logo, width, available, preview = false) {
  if (logo.raster) return imageLayout(logo.raster, width, available, preview).height;
  if (logo.pixel && width >= (preview ? 31 : 71) && available >= 7) return 7;
  return fitLogo(logo, width, available).length;
}

export function drawLogo(frame, logo, x, y, width, available, theme, preview = false) {
  if (logo.raster) {
    const raster = logo.raster;
    const { height, rows, word } = imageLayout(raster, width, available, preview);
    const center = (size) => x + Math.floor((width - size) / 2);
    if (word === "beside") {
      const left = center(raster.width + 5 + wordWidth);
      paintImage(frame, raster, left, y + Math.floor((height - rows) / 2), rows, "base");
      drawWordmark(frame, left + raster.width + 5, y + Math.floor((height - wordmark.length) / 2), theme);
    } else {
      paintImage(frame, raster, center(raster.width), y, rows, preview ? "panel" : "base");
      if (word === "below") drawWordmark(frame, center(wordWidth), y + rows + 1, theme);
      if (word === "small") frame.center(y + rows, "AGYDEX", "brand", x, width, "base");
    }
    return;
  }
  const full = width >= (preview ? 31 : 71) && available >= 7;
  if (logo.pixel && (full || (preview && width >= 12 && available >= 3))) {
    const mascotWidth = full ? 31 : Math.min(19, width);
    const mascotRows = full ? 7 : 3;
    const span = preview ? mascotWidth : mascotWidth + wordWidth + 5;
    const left = x + Math.floor((width - span) / 2);
    for (let row = 0; row < mascotRows; row++) {
      for (let column = 0; column < mascotWidth; column++) {
        const source = Math.round((column * 30) / (mascotWidth - 1));
        const top = Math.round(((row * 13) / (mascotRows * 2 - 1)) * 2);
        const bottom = Math.round(((row * 2 + 1) * 13) / (mascotRows * 2 - 1));
        const upper = colors[bridge[top][source]];
        const lower = colors[bridge[bottom][source]];
        if (upper)
          frame.put(
            y + row,
            left + column,
            lower === upper ? "█" : "▀",
            "logo",
            preview ? "panel" : "base",
            1,
            upper,
            theme !== "transparent" && lower && lower !== upper ? lower : undefined,
          );
        else if (lower) frame.put(y + row, left + column, "▄", "logo", preview ? "panel" : "base", 1, lower);
      }
    }
    if (!preview) drawWordmark(frame, left + mascotWidth + 5, y, theme);
    return;
  }
  if (
    preview &&
    logo.lines.length > 1 &&
    available >= 2 &&
    logo.lines.every((line) => /^[\u2800-\u28ff]+$/u.test(line))
  ) {
    const rows = Math.min(logo.lines.length, available);
    const columns = Math.min(logo.lines[0].length, width);
    for (let row = 0; row < rows; row++) {
      const source = logo.lines[Math.round((row * (logo.lines.length - 1)) / (rows - 1))];
      const reduced = Array.from(
        { length: columns },
        (_, col) => source[Math.floor((col * source.length) / columns)],
      ).join("");
      frame.center(y + row, reduced, "logo", x, width, "panel");
    }
    return;
  }
  const lines = fitLogo(logo, width, available);
  for (const [index, line] of lines.entries())
    frame.center(y + index, line, "logo", x, width, preview ? "panel" : "base");
}
