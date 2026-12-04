import { writeSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { spawn } from "node:child_process";

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
// Wide and fullwidth ranges from Unicode 17 EastAsianWidth.txt. See THIRD_PARTY_LICENSES.txt.
const wideRanges = [
  [0x1100, 0x115F], [0x231A, 0x231B], [0x2329, 0x232A], [0x23E9, 0x23EC],
  [0x23F0, 0x23F0], [0x23F3, 0x23F3], [0x25FD, 0x25FE], [0x2614, 0x2615],
  [0x2630, 0x2637], [0x2648, 0x2653], [0x267F, 0x267F], [0x268A, 0x268F],
  [0x2693, 0x2693], [0x26A1, 0x26A1], [0x26AA, 0x26AB], [0x26BD, 0x26BE],
  [0x26C4, 0x26C5], [0x26CE, 0x26CE], [0x26D4, 0x26D4], [0x26EA, 0x26EA],
  [0x26F2, 0x26F3], [0x26F5, 0x26F5], [0x26FA, 0x26FA], [0x26FD, 0x26FD],
  [0x2705, 0x2705], [0x270A, 0x270B], [0x2728, 0x2728], [0x274C, 0x274C],
  [0x274E, 0x274E], [0x2753, 0x2755], [0x2757, 0x2757], [0x2795, 0x2797],
  [0x27B0, 0x27B0], [0x27BF, 0x27BF], [0x2B1B, 0x2B1C], [0x2B50, 0x2B50],
  [0x2B55, 0x2B55], [0x2E80, 0x2E99], [0x2E9B, 0x2EF3], [0x2F00, 0x2FD5],
  [0x2FF0, 0x303E], [0x3041, 0x3096], [0x3099, 0x30FF], [0x3105, 0x312F],
  [0x3131, 0x318E], [0x3190, 0x31E5], [0x31EF, 0x321E], [0x3220, 0x3247],
  [0x3250, 0xA48C], [0xA490, 0xA4C6], [0xA960, 0xA97C], [0xAC00, 0xD7A3],
  [0xF900, 0xFAFF], [0xFE10, 0xFE19], [0xFE30, 0xFE52], [0xFE54, 0xFE66],
  [0xFE68, 0xFE6B], [0xFF01, 0xFF60], [0xFFE0, 0xFFE6], [0x16FE0, 0x16FE4],
  [0x16FF0, 0x16FF6], [0x17000, 0x18CD5], [0x18CFF, 0x18D1E], [0x18D80, 0x18DF2],
  [0x1AFF0, 0x1AFF3], [0x1AFF5, 0x1AFFB], [0x1AFFD, 0x1AFFE], [0x1B000, 0x1B122],
  [0x1B132, 0x1B132], [0x1B150, 0x1B152], [0x1B155, 0x1B155], [0x1B164, 0x1B167],
  [0x1B170, 0x1B2FB], [0x1D300, 0x1D356], [0x1D360, 0x1D376], [0x1F004, 0x1F004],
  [0x1F0CF, 0x1F0CF], [0x1F18E, 0x1F18E], [0x1F191, 0x1F19A], [0x1F200, 0x1F202],
  [0x1F210, 0x1F23B], [0x1F240, 0x1F248], [0x1F250, 0x1F251], [0x1F260, 0x1F265],
  [0x1F300, 0x1F320], [0x1F32D, 0x1F335], [0x1F337, 0x1F37C], [0x1F37E, 0x1F393],
  [0x1F3A0, 0x1F3CA], [0x1F3CF, 0x1F3D3], [0x1F3E0, 0x1F3F0], [0x1F3F4, 0x1F3F4],
  [0x1F3F8, 0x1F43E], [0x1F440, 0x1F440], [0x1F442, 0x1F4FC], [0x1F4FF, 0x1F53D],
  [0x1F54B, 0x1F54E], [0x1F550, 0x1F567], [0x1F57A, 0x1F57A], [0x1F595, 0x1F596],
  [0x1F5A4, 0x1F5A4], [0x1F5FB, 0x1F64F], [0x1F680, 0x1F6C5], [0x1F6CC, 0x1F6CC],
  [0x1F6D0, 0x1F6D2], [0x1F6D5, 0x1F6D8], [0x1F6DC, 0x1F6DF], [0x1F6EB, 0x1F6EC],
  [0x1F6F4, 0x1F6FC], [0x1F7E0, 0x1F7EB], [0x1F7F0, 0x1F7F0], [0x1F90C, 0x1F93A],
  [0x1F93C, 0x1F945], [0x1F947, 0x1F9FF], [0x1FA70, 0x1FA7C], [0x1FA80, 0x1FA8A],
  [0x1FA8E, 0x1FAC6], [0x1FAC8, 0x1FAC8], [0x1FACD, 0x1FADC], [0x1FADF, 0x1FAEA],
  [0x1FAEF, 0x1FAF8], [0x20000, 0x2FFFD], [0x30000, 0x3FFFD],
];

export function cleanLine(value) {
  return String(value ?? "").replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, " ");
}

function cellWidth(cluster) {
  const base = cluster.replace(/[\p{Mark}\p{Default_Ignorable_Code_Point}\p{Cc}]/gu, "");
  if (!base) return 0;
  if (/\p{Regional_Indicator}|\p{Emoji_Presentation}/u.test(base) ||
      /\u20E3/u.test(cluster) || (/\uFE0F/u.test(cluster) && /\p{Emoji}/u.test(base))) return 2;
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
    case "left": return { text, cursor: previous?.index ?? 0 };
    case "right": return { text, cursor: next ? next.index + next.segment.length : text.length };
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
  ["\x03", "quit"], ["\x1b", "escape"], ["\r", "enter"], ["\n", "enter"], ["\t", "tab"],
  ["\x7f", "backspace"], ["\b", "backspace"], ["\x1b[A", "up"], ["\x1b[B", "down"],
  ["\x1b[C", "right"], ["\x1b[D", "left"], ["\x1bOA", "up"], ["\x1bOB", "down"],
  ["\x1bOC", "right"], ["\x1bOD", "left"], ["\x1b[Z", "backtab"],
  ["\x1b[5~", "pageup"], ["\x1b[6~", "pagedown"],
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
        const sequence = /^(?:\x1b\[[0-?]*[ -/]*[@-~]|\x1bO.)/u.exec(buffer);
        if (sequence) token = sequence[0];
        else if (/^\x1b(?:\[[0-?]*[ -/]*|O)?$/u.test(buffer)) {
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
      const mouse = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(token);
      if (mouse) {
        const button = Number(mouse[1]) & ~28;
        if (mouse[4] === "m" ? button === 0 : [0, 32, 35, 64, 65].includes(button)) {
          events.push({ type: "mouse", button, x: Number(mouse[2]), y: Number(mouse[3]),
            ...(mouse[4] === "m" && { release: true }) });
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
    const full = force || !previous || frame.columns !== previous.columns || frame.rows.length !== previous.rows.length ||
      frame.surface !== previous.surface || frame.image !== previous.image;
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
        try { writeSync(output.fd, leaveScreen); }
        catch { output.write(leaveScreen); }
      } else {
        output.write(leaveScreen);
      }
    }
  };
  function stop() {
    try { restore(); }
    finally { onStop(); }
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
    win32: [["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference = 'Stop'; Set-Clipboard -Value $env:AGY_BRIDGE_CLIPBOARD"]], ["clip.exe", []]],
    darwin: [["pbcopy", []]],
    linux: [["wl-copy", []], ["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]]],
  };
  for (const [name, args] of commands[process.platform] ?? []) {
    const windows = process.platform === "win32";
    const powerShell = name === "powershell.exe";
    const ok = await new Promise(resolve => {
      const child = spawn(name, args, { stdio: ["pipe", "ignore", "ignore"], windowsHide: true,
        env: powerShell ? { ...process.env, AGY_BRIDGE_CLIPBOARD: value } : process.env });
      const timer = setTimeout(() => {
        child.kill();
        resolve(false);
      }, 2000);
      const finish = success => {
        clearTimeout(timer);
        resolve(success);
      };
      child.once("error", () => finish(false));
      child.once("exit", code => finish(code === 0));
      child.stdin.on("error", () => {});
      if (powerShell) child.stdin.end();
      else if (windows) child.stdin.end(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(value, "utf16le")]));
      else child.stdin.end(value, "utf8");
    });
    if (ok) return true;
  }
  return false;
}
