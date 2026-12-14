import core from "../core.cjs";
import { setTimeout as delay } from "node:timers/promises";
import { finalMessage, outcomePrefixLimit, parseOutcome, redactAttachmentPaths } from "./receipt.mjs";
import { clearExpiredReportFiles } from "./report-files.mjs";
import { clearExpiredDraftSpecs } from "./draft-specs.mjs";
import { clearExpiredAttachments, clearTaskAttachments } from "./attachments.mjs";
import { TurnEvidence, encodeRecoveredEvidence } from "./turn-evidence.mjs";

const { defaultSession, getBinding, markAccepted, recordResult, taskMarker, transaction } = core;

// Both dispatch commands time out within 15 s. Give other processes time to record their result.
export const dispatchLeaseMs = 30_000;
export const waitingForUser = new Set(["waiting_approval", "waiting_user_input"]);
export const ongoing = new Set([
  "dispatching",
  "dispatch_unknown",
  "awaiting_send",
  "queued",
  "running",
  "finishing",
  ...waitingForUser,
]);
const historyFallbacks = new WeakMap();

export function releaseAbandonedWriter(database, task) {
  if (!task.writer_pid) return false;
  try {
    process.kill(task.writer_pid, 0);
    return false;
  } catch (error) {
    if (error.code !== "ESRCH") return false;
  }
  const pending = ongoing.has(task.state);
  database
    .prepare(
      `
    UPDATE tasks SET writer_pid = NULL, approvals_json = NULL, dispatch_deadline = NULL, state = ?, detail = ?
    WHERE id = ? AND writer_pid = ?
  `,
    )
    .run(
      pending ? "dispatch_unknown" : task.state,
      pending
        ? "The original Codex CLI process exited. Checking the original task record. Do not dispatch it again."
        : task.detail,
      task.id,
      task.writer_pid,
    );
  return true;
}

export function assertNoDirectWriter(database, owner, sessionName, threadId = null) {
  const writers = database
    .prepare(
      `
    SELECT id, writer_pid, state, detail FROM tasks
    WHERE writer_pid IS NOT NULL AND ((owner = ? AND session_name = ?) OR thread_id = ?)
  `,
    )
    .all(owner, sessionName, threadId);
  for (const writer of writers) {
    if (!releaseAbandonedWriter(database, writer)) {
      throw new Error(
        "Another process is using this session or Codex chat. Check the original task and use steer or interrupt if needed.",
      );
    }
  }
}

export function clearExpiredReports(database, stateRoot) {
  const nonterminal = [...ongoing];
  database
    .prepare(
      `
    UPDATE tasks SET report = NULL, tool_results_json = NULL
    WHERE (report IS NOT NULL OR tool_results_json IS NOT NULL) AND state NOT IN (${nonterminal.map(() => "?").join(", ")})
      AND julianday(coalesce(updated_at, created_at)) < julianday('now', '-30 days')
  `,
    )
    .run(...nonterminal);
  if (stateRoot) {
    clearExpiredReportFiles(database, stateRoot, ongoing);
    clearExpiredDraftSpecs(database, stateRoot);
  }
  clearExpiredAttachments(database);
}

export function dismissTask(database, owner, id, { preserveWriter = false } = {}) {
  const discardedDraft = transaction(database, () => {
    const task = database
      .prepare(
        "SELECT id, state, detail, session_name, workspace, thread_id, writer_pid FROM tasks WHERE owner = ? AND id = ?",
      )
      .get(owner, id);
    if (!task) throw new Error("This Antigravity conversation has no such bridge task.");
    if (preserveWriter && task.writer_pid !== null) {
      throw new Error("Codex CLI 仍占用此任务，请回到原桥接会话处理。");
    }
    if (task.writer_pid && !releaseAbandonedWriter(database, task)) {
      throw new Error("The CLI task is still running. Use interrupt or wait for it to finish.");
    }
    if (!ongoing.has(task.state)) return;
    const draft = task.state === "awaiting_send" && !task.thread_id && !hasAmbiguousTaskMatch(task);
    const detail = draft
      ? "The local draft was dismissed. Close the prefilled message in the App."
      : "Local tracking stopped. The task may still run in Codex App.";
    database
      .prepare("UPDATE tasks SET state = ?, detail = ?, draft_prompt = NULL WHERE id = ?")
      .run(draft ? "cancelled" : "dismissed", detail, id);
    database
      .prepare(
        "UPDATE bindings SET pending_task_id = NULL WHERE owner = ? AND session_name = ? AND pending_task_id = ?",
      )
      .run(owner, task.session_name, id);
    return draft ? task : null;
  });
  if (discardedDraft) clearTaskAttachments(database, discardedDraft);
}

export function listTasks(database, owner, limit, sessionName = defaultSession) {
  return database
    .prepare(
      `
    SELECT id AS task_id, session_name, state, workspace, thread_id, created_at, updated_at,
      detail IS NOT NULL AS has_detail, substr(report, 1, ${outcomePrefixLimit + 1}) AS report_prefix,
      execution_mode, desktop_fallback, approvals_json, substr(coalesce(detail, report, ''), 1, 240) AS detail
    FROM tasks WHERE owner = ? AND (? IS NULL OR session_name = ?) ORDER BY rowid DESC LIMIT ?
  `,
    )
    .all(owner, sessionName, sessionName, limit)
    .map(({ approvals_json, desktop_fallback, has_detail, report_prefix, ...task }) => {
      const result = parseOutcome(task.state, report_prefix);
      return {
        ...task,
        ...(result && { outcome: result.outcome }),
        detail: result && !has_detail ? [...result.summary].slice(0, 240).join("") : task.detail,
        app_fallback: Boolean(desktop_fallback),
        approvals: approvals_json ? JSON.parse(approvals_json) : [],
      };
    });
}

export function latestTasksBySession(database, owner) {
  const rows = database
    .prepare(
      `
    SELECT task.session_name, task.id AS task_id, task.state, task.updated_at, task.execution_mode,
      task.desktop_fallback, coalesce(json_array_length(task.approvals_json), 0) AS pending_approval_count,
      substr(task.detail, 1, 160) AS detail, substr(task.report, 1, ${outcomePrefixLimit + 1}) AS report_prefix
    FROM tasks AS task
    JOIN (SELECT max(rowid) AS rowid FROM tasks WHERE owner = ? GROUP BY session_name) AS latest
      ON latest.rowid = task.rowid
  `,
    )
    .all(owner);
  return new Map(
    rows.map(({ session_name, detail, report_prefix, desktop_fallback, ...task }) => {
      const result = parseOutcome(task.state, report_prefix);
      const reportHead = result?.summary ?? [...(report_prefix ?? "")].slice(0, 320).join("");
      const text =
        detail?.trim() ||
        reportHead
          .trimStart()
          .replace(/^AGY_SUMMARY_BEGIN[ \t]*\r?\n/, "")
          .split(/\r?\n(?:[ \t]*\r?\n|AGY_SUMMARY_END\b)/, 1)[0]
          .trim();
      return [
        session_name,
        {
          ...task,
          ...(result && { outcome: result.outcome }),
          app_fallback: Boolean(desktop_fallback),
          detail: [...text].slice(0, 160).join(""),
        },
      ];
    }),
  );
}

export function worktreeOccupancy(database) {
  return database
    .prepare(
      `
    SELECT 'binding' AS kind, coalesce(binding.workspace, draft.workspace) AS workspace,
      binding.worktree_path, binding.thread_id, binding.owner, binding.session_name, NULL AS task_id, NULL AS state
    FROM bindings AS binding LEFT JOIN tasks AS draft ON draft.id = binding.pending_task_id AND draft.owner = binding.owner
    UNION ALL
    SELECT 'task', workspace, NULL, thread_id, owner, session_name, id, state FROM tasks
    WHERE writer_pid IS NOT NULL OR state IN (${[...ongoing].map(() => "?").join(", ")})
  `,
    )
    .all(...ongoing);
}

export function taskIdsForTurn(database, { owner, thread_id: threadId, turn_id: turnId }) {
  if (!threadId || !turnId) return [];
  return database
    .prepare(
      `
    SELECT id FROM tasks WHERE owner = ? AND thread_id = ? AND turn_id = ? ORDER BY rowid ASC
  `,
    )
    .all(owner, threadId, turnId)
    .map(({ id }) => id);
}

export async function bindingStatus(database, owner, readThread, sessionName = defaultSession) {
  const current = () => getBinding(database, owner, sessionName)?.thread_id ?? null;
  const id = current();
  let directory = null;
  if (id) {
    try {
      directory = (await readThread(id)).directory;
    } catch {
      /* The task receipt is still useful when the bound directory is unavailable. */
    }
  }
  const latest = current();
  return { bound_thread_id: latest, bound_workspace: latest === id ? directory : null };
}

export async function readWithRetry(reader, method, params, taskId, signal) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      const result = await reader.read(method, params);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      signal.throwIfAborted();
      if (attempt === 2 || [-32600, -32601, -32602].includes(error.code)) {
        throw new Error(
          `Task ${taskId} could not read ${method} after ${attempt + 1} attempt(s). ${error.message.slice(-1200)}`,
          { cause: error },
        );
      }
      await delay(250 * 2 ** attempt, undefined, { signal });
    }
  }
}

async function* historyPages(read, method, params) {
  let cursor;
  for (let page = 0; page < 5; page++) {
    const result = await read(method, { ...params, ...(cursor && { cursor }) });
    if (!result) return;
    yield result.data;
    if (!result.nextCursor || result.nextCursor === cursor) return;
    cursor = result.nextCursor;
  }
}

export function validateFollowUp(database, owner, taskId, newChat, sessionName = defaultSession) {
  if (newChat) throw new Error("A follow-up task cannot start a new chat.");
  const task = database
    .prepare("SELECT thread_id, state, session_name FROM tasks WHERE owner = ? AND id = ?")
    .get(owner, taskId);
  if (!task?.thread_id)
    throw new Error("The original task is missing from this conversation or has no linked Codex chat.");
  if (task.session_name !== sessionName)
    throw new Error(`The original task belongs to session ${sessionName}. Send the follow-up there.`);
  if (task.state === "cancelled" || task.state === "dismissed")
    throw new Error("Tracking stopped for this task, so it cannot be followed up.");
  const binding = getBinding(database, owner, sessionName);
  if (binding?.thread_id !== task.thread_id)
    throw new Error("The original binding changed or was removed. The follow-up was not sent.");
  return task.thread_id;
}

function markedTaskIds(turn) {
  const ids = new Set();
  for (const item of turn.items) {
    if (item.type !== "userMessage") continue;
    for (const input of item.content) {
      const marker = input.type === "text" && taskMarker.exec(input.text);
      if (marker) ids.add(marker[1].toLowerCase());
    }
  }
  return ids;
}

async function findTurn(read, task, itemsView) {
  const pages = historyPages(read, "thread/turns/list", {
    threadId: task.thread_id,
    limit: 20,
    sortDirection: "desc",
    itemsView,
  });
  for await (const turns of pages) {
    const turn = turns.find((item) => (task.turn_id ? item?.id === task.turn_id : markedTaskIds(item).has(task.id)));
    if (turn) return turn;
  }
}

function hasCompletedAt(turn) {
  return Number.isSafeInteger(turn.completedAt) && turn.completedAt > 0;
}

async function readTurnItems(read, threadId, turnId) {
  const items = new Map();
  const cursors = new Set();
  let cursor;
  for (let page = 0; page < 5; page++) {
    const result = await read("thread/items/list", {
      threadId,
      turnId,
      limit: 100,
      sortDirection: "asc",
      ...(cursor && { cursor }),
    });
    if (!Array.isArray(result?.data) || !result.data.length) return null;
    for (const entry of result.data) {
      const item = entry?.item;
      if (
        entry?.turnId !== turnId ||
        entry.outputDeferred ||
        typeof item?.id !== "string" ||
        !item.id ||
        items.has(item.id) ||
        typeof item.type !== "string"
      )
        return null;
      if (item.type === "userMessage" && !Array.isArray(item.content)) return null;
      items.set(item.id, item);
    }
    cursor = result.nextCursor;
    if (cursor == null) return [...items.values()];
    if (typeof cursor !== "string" || !cursor || cursors.has(cursor)) return null;
    cursors.add(cursor);
  }
  return null;
}

async function probeKnownTurn(reader, read, task) {
  const threadId = task.thread_id;
  let fallback = historyFallbacks.get(reader);
  if (!fallback) {
    fallback = { unsupported: false, threads: new Set() };
    historyFallbacks.set(reader, fallback);
  }
  if (fallback.unsupported || fallback.threads.has(threadId)) return null;

  const readLight = async (method, params) => {
    try {
      const result = await read(method, params);
      return Array.isArray(result?.data) ? result : null;
    } catch (error) {
      const { code, message } = error.cause ?? error;
      const unsupported =
        /unknown (?:variant|field|method)|invalid (?:enum|value)|unsupported|not supported|does not support|not implemented/i;
      const invalidRequest = code === -32600 || code === -32602;
      const feature = method === "thread/turns/list" ? /notLoaded|itemsView/i : /thread\/items\/list|turnId/i;
      if (params.cursor && invalidRequest && /\bcursor\b/i.test(message)) return null;
      if (
        typeof code === "number" &&
        /\b(?:storage|store|backend|rollout)\b/i.test(message) &&
        unsupported.test(message)
      ) {
        fallback.threads.add(threadId);
        return null;
      }
      if (code === -32601 || (invalidRequest && feature.test(message) && unsupported.test(message))) {
        fallback.unsupported = true;
        return null;
      }
      if (params.cursor && invalidRequest) return null;
      throw error;
    }
  };

  const turn = await findTurn(readLight, task, "notLoaded");
  if (!turn) return null;
  if (turn.itemsView !== "notLoaded" || !Array.isArray(turn.items) || turn.items.length) {
    fallback.threads.add(threadId);
    return null;
  }
  if (turn.status === "inProgress" || (turn.status === "interrupted" && !hasCompletedAt(turn))) return;
  if (!hasCompletedAt(turn) || !["completed", "failed", "interrupted"].includes(turn.status)) return null;

  const items = await readTurnItems(readLight, threadId, turn.id);
  if (!items) return null;
  const recovered = { ...turn, items };
  // Let full history distinguish a genuinely missing final reply from an incomplete item list.
  if (!markedTaskIds(recovered).has(task.id) || (turn.status === "completed" && !finalMessage(recovered))) return null;
  return recovered;
}

export const ambiguousTaskMatchDetail =
  "Multiple Codex chats contain the same task marker. Verify the correct chat before binding.";

export function hasAmbiguousTaskMatch(task) {
  return task.detail === ambiguousTaskMatchDetail || task.detail?.includes("无法唯一匹配");
}

async function observeResult(database, reader, read, task) {
  if (!task.thread_id) {
    const pages = historyPages(read, "thread/list", {
      cwd: task.workspace,
      limit: 12,
      modelProviders: [],
      sourceKinds: ["cli", "vscode", "appServer", "unknown"],
    });
    const marker = `[AGY Codex task: ${task.id}]`;
    const matches = new Set();
    for await (const threads of pages) {
      for (const thread of threads) if (thread.preview?.startsWith(marker)) matches.add(thread.id);
      if (matches.size > 1) {
        const detail = ambiguousTaskMatchDetail;
        database
          .prepare(
            "UPDATE tasks SET detail = ? WHERE id = ? AND thread_id IS NULL AND state IN ('awaiting_send','dispatching','dispatch_unknown')",
          )
          .run(detail, task.id);
        return detail;
      }
    }
    if (!matches.size) return;
    task = { ...task, thread_id: matches.values().next().value };
  }
  // null opts into legacy history, undefined means the known turn is still active.
  let turn = task.turn_id ? await probeKnownTurn(reader, read, task) : null;
  if (turn === null) turn = await findTurn(read, task, "full");
  if (!turn) return;

  transaction(database, () => {
    markAccepted(database, task.id, task.thread_id, turn.id);
    // A steered prompt may be visible in history before its own watcher associates the task.
    const unlinked = database.prepare(`
      SELECT id FROM tasks WHERE id = ? AND owner = ? AND thread_id = ? AND turn_id IS NULL
    `);
    for (const id of markedTaskIds(turn)) {
      if (id !== task.id && unlinked.get(id, task.owner, task.thread_id)) {
        markAccepted(database, id, task.thread_id, turn.id);
      }
    }

    let state,
      report = null,
      detail = null;
    if (turn.status === "failed") {
      state = "failed";
      detail = turn.error?.message ?? "The Codex turn failed.";
    } else if (turn.status === "interrupted" && hasCompletedAt(turn)) {
      state = "interrupted";
      detail = "The Codex turn was interrupted.";
    } else if (turn.status === "completed") {
      const answer = finalMessage(turn)?.text;
      if (answer) {
        const imagePaths = [];
        for (const item of turn.items) {
          if (item.type !== "userMessage") continue;
          for (const input of item.content) {
            if (input.type === "localImage" && input.path) imagePaths.push(input.path);
          }
        }
        report = redactAttachmentPaths(answer, imagePaths);
      }
      state = report ? "reported" : "no_report";
      if (!report) detail = "The Codex turn completed without a final text reply in its history.";
    }
    if (!state) return;
    const evidence = new TurnEvidence();
    for (const item of turn.items) evidence.record(item);
    const previous = database.prepare("SELECT tool_results_json FROM tasks WHERE id = ?");
    for (const id of taskIdsForTurn(database, { ...task, turn_id: turn.id })) {
      const toolResultsJson = encodeRecoveredEvidence(evidence, previous.get(id).tool_results_json);
      recordResult(database, id, state, report, detail, toolResultsJson);
    }
  });
}

export async function refreshTask(database, reader, task, activeDispatches, signal) {
  if (task.writer_pid) return;
  const read = signal
    ? (method, params) => readWithRetry(reader, method, params, task.id, signal)
    : (method, params) => reader.read(method, params);
  if (task.state !== "dispatching") {
    await observeResult(database, reader, read, task);
    return;
  }
  if (activeDispatches.has(task.id) || task.dispatch_deadline > Date.now()) return;

  let detail =
    "Delivery is unconfirmed. The original task was not found in visible history. Check the same task later.";
  try {
    const ambiguity = await observeResult(database, reader, read, task);
    if (ambiguity) detail = ambiguity;
  } catch (error) {
    detail = `Delivery is unconfirmed. Could not check history for the original task (${error.message}). Check the same task later.`;
    throw error;
  } finally {
    // A matching turn or late dispatch receipt takes precedence over a missing history entry.
    database
      .prepare("UPDATE tasks SET state = 'dispatch_unknown', detail = ? WHERE id = ? AND state = 'dispatching'")
      .run(detail, task.id);
  }
}
