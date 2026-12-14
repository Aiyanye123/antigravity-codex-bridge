import { writeSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { spawn } from "node:child_process";

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
// Wide and fullwidth ranges from Unicode 17 EastAsianWidth.txt. See THIRD_PARTY_LICENSES.txt.
const wideRanges = [
  [0x1100, 0x115f],
  [0x231a, 0x231b],
  [0x2329, 0x232a],
  [0x23e9, 0x23ec],
  [0x23f0, 0x23f0],
  [0x23f3, 0x23f3],
  [0x25fd, 0x25fe],
  [0x2614, 0x2615],
  [0x2630, 0x2637],
  [0x2648, 0x2653],
  [0x267f, 0x267f],
  [0x268a, 0x268f],
  [0x2693, 0x2693],
  [0x26a1, 0x26a1],
  [0x26aa, 0x26ab],
  [0x26bd, 0x26be],
  [0x26c4, 0x26c5],
  [0x26ce, 0x26ce],
  [0x26d4, 0x26d4],
  [0x26ea, 0x26ea],
  [0x26f2, 0x26f3],
  [0x26f5, 0x26f5],
  [0x26fa, 0x26fa],
  [0x26fd, 0x26fd],
  [0x2705, 0x2705],
  [0x270a, 0x270b],
  [0x2728, 0x2728],
  [0x274c, 0x274c],
  [0x274e, 0x274e],
  [0x2753, 0x2755],
  [0x2757, 0x2757],
  [0x2795, 0x2797],
  [0x27b0, 0x27b0],
  [0x27bf, 0x27bf],
  [0x2b1b, 0x2b1c],
  [0x2b50, 0x2b50],
  [0x2b55, 0x2b55],
  [0x2e80, 0x2e99],
  [0x2e9b, 0x2ef3],
  [0x2f00, 0x2fd5],
  [0x2ff0, 0x303e],
  [0x3041, 0x3096],
  [0x3099, 0x30ff],
  [0x3105, 0x312f],
  [0x3131, 0x318e],
  [0x3190, 0x31e5],
  [0x31ef, 0x321e],
  [0x3220, 0x3247],
  [0x3250, 0xa48c],
  [0xa490, 0xa4c6],
  [0xa960, 0xa97c],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe52],
  [0xfe54, 0xfe66],
  [0xfe68, 0xfe6b],
  [0xff01, 0xff60],
  [0xffe0, 0xffe6],
  [0x16fe0, 0x16fe4],
  [0x16ff0, 0x16ff6],
  [0x17000, 0x18cd5],
  [0x18cff, 0x18d1e],
  [0x18d80, 0x18df2],
  [0x1aff0, 0x1aff3],
  [0x1aff5, 0x1affb],
  [0x1affd, 0x1affe],
  [0x1b000, 0x1b122],
  [0x1b132, 0x1b132],
  [0x1b150, 0x1b152],
  [0x1b155, 0x1b155],
  [0x1b164, 0x1b167],
  [0x1b170, 0x1b2fb],
  [0x1d300, 0x1d356],
  [0x1d360, 0x1d376],
  [0x1f004, 0x1f004],
  [0x1f0cf, 0x1f0cf],
  [0x1f18e, 0x1f18e],
  [0x1f191, 0x1f19a],
  [0x1f200, 0x1f202],
  [0x1f210, 0x1f23b],
  [0x1f240, 0x1f248],
  [0x1f250, 0x1f251],
  [0x1f260, 0x1f265],
  [0x1f300, 0x1f320],
  [0x1f32d, 0x1f335],
  [0x1f337, 0x1f37c],
  [0x1f37e, 0x1f393],
  [0x1f3a0, 0x1f3ca],
  [0x1f3cf, 0x1f3d3],
  [0x1f3e0, 0x1f3f0],
  [0x1f3f4, 0x1f3f4],
  [0x1f3f8, 0x1f43e],
  [0x1f440, 0x1f440],
  [0x1f442, 0x1f4fc],
  [0x1f4ff, 0x1f53d],
  [0x1f54b, 0x1f54e],
  [0x1f550, 0x1f567],
  [0x1f57a, 0x1f57a],
  [0x1f595, 0x1f596],
  [0x1f5a4, 0x1f5a4],
  [0x1f5fb, 0x1f64f],
  [0x1f680, 0x1f6c5],
  [0x1f6cc, 0x1f6cc],
  [0x1f6d0, 0x1f6d2],
  [0x1f6d5, 0x1f6d8],
  [0x1f6dc, 0x1f6df],
  [0x1f6eb, 0x1f6ec],
  [0x1f6f4, 0x1f6fc],
  [0x1f7e0, 0x1f7eb],
  [0x1f7f0, 0x1f7f0],
  [0x1f90c, 0x1f93a],
  [0x1f93c, 0x1f945],
  [0x1f947, 0x1f9ff],
  [0x1fa70, 0x1fa7c],
  [0x1fa80, 0x1fa8a],
  [0x1fa8e, 0x1fac6],
  [0x1fac8, 0x1fac8],
  [0x1facd, 0x1fadc],
  [0x1fadf, 0x1faea],
  [0x1faef, 0x1faf8],
  [0x20000, 0x2fffd],
  [0x30000, 0x3fffd],
];

export function cleanLine(value) {
  return String(value ?? "").replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, " ");
}

function cellWidth(cluster) {
  const base = cluster.replace(/[\p{Mark}\p{Default_Ignorable_Code_Point}\p{Cc}]/gu, "");
  if (!base) return 0;
  if (
    /\p{Regional_Indicator}|\p{Emoji_Presentation}/u.test(base) ||
    /\u20E3/u.test(cluster) ||
    (/\uFE0F/u.test(cluster) && /\p{Emoji}/u.test(base))
  )
    return 2;
  const code = base.codePointAt(0);
  let low = 0;
  let high = wideRanges.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const [start, end] = wideRanges[mid];
    if (code < start) high = mid - 1;
    else if (code > end) low = mid + 1;
    else return 2;
  }
  return 1;
}

export function textWidth(value) {
  let width = 0;
  for (const { segment } of segmenter.segment(value)) width += cellWidth(segment);
  return width;
}

export function clipLine(value, width) {
  if (width <= 0) return "";
  const text = cleanLine(value);
  let cells = 0;
  let end = 0;
  let ellipsis = 0;
  for (const { segment, index } of segmenter.segment(text)) {
    cells += cellWidth(segment);
    if (cells > width) return text.slice(0, ellipsis) + "…";
    end = index + segment.length;
    if (cells < width) ellipsis = end;
  }
  return text.slice(0, end);
}

export function editLine(line, event) {
  const { text, cursor } = line;
  const clusters = segmenter.segment(text);
  const previous = clusters.containing(cursor - 1);
  const next = clusters.containing(cursor);
  switch (event.key) {
    case "left":
      return { text, cursor: previous?.index ?? 0 };
    case "right":
      return { text, cursor: next ? next.index + next.segment.length : text.length };
    case "backspace":
      if (previous) return { text: text.slice(0, previous.index) + text.slice(cursor), cursor: previous.index };
      break;
    case "delete":
      if (next) return { text: text.slice(0, cursor) + text.slice(next.index + next.segment.length), cursor };
      break;
  }
  if (!event.text) return line;
  const addition = cleanLine(event.text).slice(0, Math.max(0, 1024 - text.length));
  return { text: text.slice(0, cursor) + addition + text.slice(cursor), cursor: cursor + addition.length };
}

export function wrapLine(value, width) {
  const lines = [];
  let line = "";
  let cells = 0;
  for (const { segment } of segmenter.segment(cleanLine(value))) {
    const size = cellWidth(segment);
    if (cells + size > width) {
      lines.push(line);
      line = "";
      cells = 0;
    }
    line += segment;
    cells += size;
  }
  lines.push(line);
  return lines;
}

const keys = new Map([
  ["\x03", "quit"],
  ["\x1b", "escape"],
  ["\r", "enter"],
  ["\n", "enter"],
  ["\t", "tab"],
  ["\x7f", "backspace"],
  ["\b", "backspace"],
  ["\x1b[A", "up"],
  ["\x1b[B", "down"],
  ["\x1b[C", "right"],
  ["\x1b[D", "left"],
  ["\x1bOA", "up"],
  ["\x1bOB", "down"],
  ["\x1bOC", "right"],
  ["\x1bOD", "left"],
  ["\x1b[Z", "backtab"],
  ["\x1b[5~", "pageup"],
  ["\x1b[6~", "pagedown"],
  ["\x1b[3~", "delete"],
]);
const pasteStart = "\x1b[200~";
const pasteEnd = "\x1b[201~";

export function inputDecoder() {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let pasting = false;

  function feed(chunk, flush = false) {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    const events = [];
    while (buffer.length) {
      if (pasting) {
        const end = buffer.indexOf(pasteEnd);
        if (end < 0) {
          if (buffer.length > 16_384) buffer = buffer.slice(-pasteEnd.length);
          break;
        }
        events.push({ type: "paste", text: cleanLine(buffer.slice(0, end)) });
        buffer = buffer.slice(end + pasteEnd.length);
        pasting = false;
        continue;
      }
      let token = String.fromCodePoint(buffer.codePointAt(0));
      if (token === "\x1b") {
        // Older terminals may honor mouse tracking but send non-SGR reports.
        if (buffer.startsWith("\x1b[M")) {
          const coordinates = [...buffer.slice(3, 9)].slice(0, 3);
          if (coordinates.length < 3) break;
          buffer = buffer.slice(3 + coordinates.join("").length);
          continue;
        }
        const afterEscape = buffer.slice(1);
        const sequence = /^(?:\[[0-?]*[ -/]*[@-~]|O.)/u.exec(afterEscape);
        if (sequence) token += sequence[0];
        else if (/^(?:\[[0-?]*[ -/]*|O)?$/u.test(afterEscape)) {
          if (!flush) break;
          if (buffer.length > 1) {
            buffer = "";
            break;
          }
        }
      }
      buffer = buffer.slice(token.length);
      if (token === pasteStart) {
        pasting = true;
        continue;
      }
      const mouse = token.startsWith("\x1b[<") ? /^(\d+);(\d+);(\d+)([Mm])$/.exec(token.slice(3)) : null;
      if (mouse) {
        const button = Number(mouse[1]) & ~28;
        if (mouse[4] === "m" ? button === 0 : [0, 32, 35, 64, 65].includes(button)) {
          events.push({
            type: "mouse",
            button,
            x: Number(mouse[2]),
            y: Number(mouse[3]),
            ...(mouse[4] === "m" && { release: true }),
          });
        }
      } else if (keys.has(token)) {
        events.push({ type: "key", key: keys.get(token) });
      } else if (!/[\p{Cc}]/u.test(token)) {
        events.push({ type: "text", text: token });
      }
    }
    return events;
  }
  return { feed, awaitingEscape: () => buffer === "\x1b" && !pasting };
}

const enterScreen = "\x1b[?1049h\x1b[?25l\x1b[?2004h";
const mouseOn = "\x1b[?1006h\x1b[?1003h";
const mouseOff = "\x1b[?1003l\x1b[?1006l";
const leaveScreen = "\x1b[?2026l\x1b[0m\x1b[?2004l" + mouseOff + "\x1b[?25h\x1b[?1049l";

export function frameWriter(output) {
  let previous;
  return (frame, force = false) => {
    const full =
      force ||
      !previous ||
      frame.columns !== previous.columns ||
      frame.rows.length !== previous.rows.length ||
      frame.surface !== previous.surface ||
      frame.image !== previous.image;
    const changes = [];
    for (const [index, line] of frame.rows.entries()) {
      if (full || line !== previous.rows[index]) changes.push(`\x1b[${index + 1};1H${line}`);
    }
    previous = frame;
    if (changes.length) output.write("\x1b[?2026h" + changes.join("") + "\x1b[0m\x1b[?2026l");
  };
}

export function startTerminal({ input, output, lifecycle, onInput, onBatch, onResize, onStop, mouse = true }) {
  if (!input.isTTY || !output.isTTY || typeof input.setRawMode !== "function") {
    throw new Error("交互界面需要终端。请直接在终端打开，或运行 agydex --help 查看子命令。");
  }
  const decoder = inputDecoder();
  const originalRaw = Boolean(input.isRaw);
  const wasPaused = input.isPaused();
  let timer;
  let closed = false;
  let resized = false;
  let reporting = false;
  const restore = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    input.off("data", read);
    input.off("end", stop);
    output.off("resize", resize);
    lifecycle.off("SIGWINCH", resize);
    lifecycle.off("SIGINT", stop);
    lifecycle.off("SIGTERM", stop);
    lifecycle.off("uncaughtExceptionMonitor", restore);
    lifecycle.off("exit", restore);
    try {
      input.setRawMode(originalRaw);
    } finally {
      if (wasPaused || !input.listenerCount("data")) input.pause();
      if (Number.isInteger(output.fd)) {
        try {
          writeSync(output.fd, leaveScreen);
        } catch {
          output.write(leaveScreen);
        }
      } else {
        output.write(leaveScreen);
      }
    }
  };
  function stop() {
    try {
      restore();
    } finally {
      onStop();
    }
  }
  function resize() {
    if (resized) return;
    resized = true;
    queueMicrotask(() => {
      resized = false;
      if (!closed) onResize();
    });
  }
  function dispatch(events) {
    for (const event of events) {
      if (closed) break;
      if (event.key === "quit") stop();
      else if (event.type !== "mouse" || reporting) onInput(event);
    }
    if (!closed && events.length) onBatch?.();
  }
  function read(chunk) {
    clearTimeout(timer);
    if (chunk.includes(typeof chunk === "string" ? "\x03" : 3)) {
      stop();
      return;
    }
    dispatch(decoder.feed(chunk));
    if (!closed && decoder.awaitingEscape()) {
      timer = setTimeout(() => dispatch(decoder.feed("", true)), 40);
    }
  }
  lifecycle.on("SIGINT", stop);
  lifecycle.on("SIGTERM", stop);
  lifecycle.on("SIGWINCH", resize);
  lifecycle.on("uncaughtExceptionMonitor", restore);
  lifecycle.on("exit", restore);
  function setMouse(enabled) {
    if (closed || reporting === enabled) return;
    reporting = enabled;
    output.write(enabled ? mouseOn : mouseOff);
  }
  try {
    input.setRawMode(true);
    output.write(enterScreen);
    setMouse(mouse);
    output.on("resize", resize);
    input.on("end", stop);
    input.on("data", read);
    input.resume();
    return { stop, setMouse };
  } catch (error) {
    restore();
    throw error;
  }
}

export async function copyText(value) {
  const commands = {
    win32: [
      [
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$ErrorActionPreference = 'Stop'; Set-Clipboard -Value $env:AGY_BRIDGE_CLIPBOARD",
        ],
      ],
      ["clip.exe", []],
    ],
    darwin: [["pbcopy", []]],
    linux: [
      ["wl-copy", []],
      ["xclip", ["-selection", "clipboard"]],
      ["xsel", ["--clipboard", "--input"]],
    ],
  };
  for (const [name, args] of commands[process.platform] ?? []) {
    const windows = process.platform === "win32";
    const powerShell = name === "powershell.exe";
    const ok = await new Promise((resolve) => {
      const child = spawn(name, args, {
        stdio: ["pipe", "ignore", "ignore"],
        windowsHide: true,
        env: powerShell ? { ...process.env, AGY_BRIDGE_CLIPBOARD: value } : process.env,
      });
      const timer = setTimeout(() => {
        child.kill();
        resolve(false);
      }, 2000);
      const finish = (success) => {
        clearTimeout(timer);
        resolve(success);
      };
      child.once("error", () => finish(false));
      child.once("exit", (code) => finish(code === 0));
      child.stdin.on("error", () => {});
      if (powerShell) child.stdin.end();
      else if (windows) child.stdin.end(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(value, "utf16le")]));
      else child.stdin.end(value, "utf8");
    });
    if (ok) return true;
  }
  return false;
}
