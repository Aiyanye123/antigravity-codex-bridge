const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const bullet = /^ {0,3}([-+*]|\d{1,9}[.)])\s+(.*)$/;
const quote = /^ {0,3}>\s?(.*)$/;
const rule = /^ {0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;

function inline(element, text) {
  const tokens = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\n]+)\*|\[([^\]\n]+)\]\(([^\s)]+)\)/g;
  let position = 0;
  for (const match of text.matchAll(tokens)) {
    element.append(document.createTextNode(text.slice(position, match.index)));
    const [, code, strong, bold, emphasis, label, destination] = match;
    if (label) {
      let url;
      try { url = new URL(destination); } catch { /* Keep unsupported link targets as text. */ }
      if (url && ["https:", "http:"].includes(url.protocol)) {
        const link = document.createElement("a");
        link.href = url.href;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = label;
        element.append(link);
      } else element.append(document.createTextNode(label));
    } else {
      const node = document.createElement(code ? "code" : emphasis ? "em" : "strong");
      node.textContent = code ?? strong ?? bold ?? emphasis;
      element.append(node);
    }
    position = match.index + match[0].length;
  }
  element.append(document.createTextNode(text.slice(position)));
  return element;
}

function renderBlocks(parent, lines, depth = 0) {
  const block = line => !line.trim() || fence.test(line) || heading.test(line) || rule.test(line) ||
    (depth < 8 && (bullet.test(line) || quote.test(line)));
  let index = 0;
  while (index < lines.length) {
    const line = lines[index++];
    if (!line.trim()) continue;
    const marker = fence.exec(line);
    const title = heading.exec(line);
    const item = depth < 8 && bullet.exec(line);
    const cited = depth < 8 && quote.exec(line);
    if (marker) {
      const code = document.createElement("code");
      const pre = document.createElement("pre");
      pre.dataset.language = marker[2].trim().split(/\s+/, 1)[0] || "code";
      const body = [];
      const closing = new RegExp(`^ {0,3}${marker[1][0]}{${marker[1].length},}\\s*$`);
      while (index < lines.length && !closing.test(lines[index])) body.push(lines[index++]);
      if (index < lines.length) index++;
      code.textContent = body.join("\n");
      pre.append(code);
      parent.append(pre);
    } else if (title) parent.append(inline(document.createElement(`h${Math.max(2, title[1].length)}`), title[2]));
    else if (rule.test(line)) parent.append(document.createElement("hr"));
    else if (cited) {
      const citation = document.createElement("blockquote");
      const body = [cited[1]];
      while (index < lines.length && quote.test(lines[index])) body.push(quote.exec(lines[index++])[1]);
      renderBlocks(citation, body, depth + 1);
      parent.append(citation);
    } else if (item) {
      const ordered = /^\d/.test(item[1]);
      const list = document.createElement(ordered ? "ol" : "ul");
      if (ordered) list.start = parseInt(item[1], 10);
      let next = item;
      while (next && /^\d/.test(next[1]) === ordered && !rule.test(lines[index - 1])) {
        const entry = document.createElement("li");
        const body = [next[2]];
        while (index < lines.length && /^ {2,}\S/.test(lines[index])) body.push(lines[index++].replace(/^ {2,4}/, ""));
        if (body.length === 1) inline(entry, body[0]);
        else renderBlocks(entry, body, depth + 1);
        list.append(entry);
        next = bullet.exec(lines[index] ?? "");
        if (!next || /^\d/.test(next[1]) !== ordered || rule.test(lines[index])) break;
        index++;
      }
      parent.append(list);
    } else {
      const body = [line];
      while (index < lines.length && !block(lines[index])) body.push(lines[index++]);
      parent.append(inline(document.createElement("p"), body.join("\n")));
    }
  }
}

export function markdown(text) {
  const node = document.createElement("div");
  node.className = "markdown";
  renderBlocks(node, String(text ?? "").replace(/\r\n?/g, "\n").split("\n"));
  return node;
}

export function plainTitle(text) {
  const clean = String(text ?? "").split(/\r?\n/).map(line => line
    .replace(/^\s*(?:#{1,6}|>|[-+*]|\d+[.)])\s+/, "")
    .replace(/!?\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^[*_~`\s]+|[*_~`\s]+$/g, "").replace(/\*\*|__|`/g, "").trim())
    .find(line => /[\p{L}\p{N}]/u.test(line) && !/^(?:AGY_SUMMARY_|Outcome:)/i.test(line));
  return clean?.match(/^.+?(?:[。！？!?]|\.(?=\s|$))/u)?.[0] ?? clean ?? "";
}
