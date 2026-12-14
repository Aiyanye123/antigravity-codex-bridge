const summaryLimit = 1200;
const recentReplyLimit = 1200;
const summaryStart = "AGY_SUMMARY_BEGIN";
const summaryEnd = "AGY_SUMMARY_END";

const priorReceiptInstruction = `\n\nBridge result summary: begin your final reply with a short ${summaryStart} / ${summaryEnd} block (markers on separate lines). List actual results, verification evidence, and anything unfinished or requiring the user. Put details after the block.`;
export const receiptInstruction = priorReceiptInstruction + "\nBlock line 1: Outcome: completed|partial|blocked (one).";
const receiptTails = [
  receiptInstruction,
  priorReceiptInstruction,
  priorReceiptInstruction.replace("Bridge result summary", "Bridge receipt"),
];
export const outcomePrefixLimit = 2048;

export function excerpt(text, limit) {
  if (text.length <= limit) return text;
  const head = Math.floor((limit - 3) * 0.65);
  return `${text.slice(0, head)}\n…\n${text.slice(-(limit - 3 - head))}`;
}

export function redactAttachmentPaths(text, imagePaths) {
  for (const file of imagePaths) {
    text = text.replaceAll(file, "[image path]").replaceAll(JSON.stringify(file).slice(1, -1), "[image path]");
  }
  return text;
}

const summaryPattern = /^AGY_SUMMARY_BEGIN[ \t]*\r?\n([\s\S]*?)^AGY_SUMMARY_END[ \t]*\r?$/m;

function summaryBlock(text) {
  return summaryPattern.exec(text)?.[1].trim();
}

export function parseOutcome(state, report) {
  if (state !== "reported" || !report) return null;
  // SQLite substr counts code points. Keep one extra point to detect a clipped closing line.
  const points = [...report.slice(0, (outcomePrefixLimit + 1) * 2)];
  let prefix = points.slice(0, outcomePrefixLimit).join("");
  if (points.length > outcomePrefixLimit) prefix = prefix.slice(0, prefix.lastIndexOf("\n") + 1);
  const block = summaryPattern.exec(prefix);
  if (!block || /^AGY_SUMMARY_BEGIN[ \t]*\r?$/m.test(block[1])) return null;
  const header = /^Outcome: (completed|partial|blocked)\r?\n/.exec(block[1]);
  return header ? { outcome: header[1], summary: block[1].slice(header[0].length).trim() } : null;
}

export function reportFields(report, mode, outcomeSummary) {
  if (!report || mode === "none") return { has_report: Boolean(report) };
  if (mode === "full") return { has_report: true, report, report_kind: "full", report_truncated: false };
  const summary = outcomeSummary ?? (summaryBlock(report) || undefined);
  const source = summary ?? report;
  return {
    has_report: true,
    report: excerpt(source, summaryLimit),
    report_kind: summary !== undefined ? "summary" : source.length > summaryLimit ? "excerpt" : "full",
    report_truncated: source.length > summaryLimit,
  };
}

export function finalMessage(turn) {
  const messages = turn.items.filter((item) => item.type === "agentMessage" && item.text?.trim());
  return messages.findLast((item) => item.phase === "final_answer") ?? messages.findLast((item) => item.phase == null);
}

export async function recentReplies(reader, threadId, limit, signal) {
  const replies = [];
  let cursor;
  for (let page = 0; page < 2; page++) {
    signal.throwIfAborted();
    const response = await reader.read("thread/turns/list", {
      threadId,
      limit: 8,
      sortDirection: "desc",
      itemsView: "summary",
      ...(cursor && { cursor }),
    });
    for (const turn of response.data) {
      if (turn.status !== "completed") continue;
      const answer = finalMessage(turn)?.text.trim();
      if (!answer) continue;
      const user =
        turn.items
          .find((item) => item.type === "userMessage")
          ?.content?.filter((item) => item.type === "text")
          .map((item) => item.text)
          .join("\n") ?? "";
      let cleanUser = user
        .replaceAll("\r\n", "\n")
        .replace(/^\[AGY Codex task: [a-f0-9-]+\]\n/i, "")
        .trimEnd();
      const tail = receiptTails.find((tail) => cleanUser.endsWith(tail));
      if (tail) cleanUser = cleanUser.slice(0, -tail.length);
      const budgeted = parseOutcome("reported", answer)?.summary ?? (summaryBlock(answer) || answer);
      replies.push({
        turn_id: turn.id,
        user: excerpt(cleanUser.trim(), 240),
        reply: excerpt(budgeted, recentReplyLimit),
        reply_truncated: budgeted.length > recentReplyLimit,
        reply_is_summary: budgeted !== answer,
      });
      if (replies.length >= limit) return replies;
    }
    if (!response.nextCursor || response.nextCursor === cursor) break;
    cursor = response.nextCursor;
  }
  return replies;
}
