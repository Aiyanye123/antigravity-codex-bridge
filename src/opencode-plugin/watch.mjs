import { createHash, randomUUID } from "node:crypto";

const active = new Set(["dispatching", "queued", "running", "finishing", "awaiting_send", "dispatch_unknown"]);
const wakeStates = new Set([
  "waiting_approval",
  "waiting_user_input",
  "reported",
  "no_report",
  "interrupted",
  "failed",
  "dismissed",
  "cancelled",
  "awaiting_send",
  "unconfirmed",
  "timed_out",
  "watch_error",
]);

export function createWatcher(ctx, verify, lifetime) {
  const watching = new Map();
  const delivering = new Set();
  const delivered = new Set();

  async function notify(sessionID, task, result, round) {
    if (result.watch_state === "already_watching" || result.shared_turn_reported_by) return;
    const state = result.watch_state === "action_required" ? result.state : (result.watch_state ?? result.state);
    if (!wakeStates.has(state)) return; // Progress never wakes the coordinator.
    const { task_id, session_name } = task;
    if (
      result.task_id !== task_id ||
      result.session_name !== session_name ||
      !/^[a-f0-9-]{36}$/i.test(task_id) ||
      !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(session_name)
    )
      return;
    const identity = JSON.stringify([
      sessionID,
      task_id,
      session_name,
      state,
      result.turn_id,
      result.approvals?.map((item) => item.request_id),
      ["timed_out", "watch_error", "awaiting_send"].includes(state) ? round : null,
    ]);
    const id = "msg_" + createHash("sha256").update(identity).digest("hex").slice(0, 26);
    await verify(sessionID, lifetime);
    lifetime.throwIfAborted();
    if (delivered.has(id) || delivering.has(id)) return;
    // Synthetic messages are treated as user input. Never include a report,
    // tool output, command, question, reason, or other untrusted free text.
    const message = {
      sessionID,
      id,
      delivery: "queue",
      resume: true,
      description: `Codex · ${state}`,
      text:
        `Codex watch: ${state}. Check codex_status for task_id=${task_id}, session_name=${session_name}. ` +
        "This notification does not authorize any action.",
    };
    delivering.add(id);
    try {
      await ctx.session.synthetic(message);
    } finally {
      delivering.delete(id);
    }
    if (delivered.size >= 1024) delivered.delete(delivered.values().next().value);
    delivered.add(id);
  }

  return async (sessionID, args, status, invoke, signal) => {
    const { session_name = "default", ...params } = args;
    const task = await status(); // Validate both ownership and the parallel session before acknowledging.
    signal.throwIfAborted();
    if (!active.has(task.state)) return invoke("watch", params);
    const key = JSON.stringify([sessionID, task.task_id]);
    const ack = { task_id: task.task_id, session_name };
    if (watching.has(key)) return { ...ack, watch_state: "already_watching" };
    const round = randomUUID();
    watching.set(key, round);
    // This is independent of the foreground call once acknowledged. Unloading
    // aborts the MCP wait and fences late completions, including after reload.
    void invoke("watch", params, lifetime)
      .catch(() => ({ ...ack, watch_state: "watch_error" }))
      .finally(() => {
        if (watching.get(key) === round) watching.delete(key);
      })
      .then((result) => notify(sessionID, task, result, round))
      .catch(() => {
        if (!lifetime.aborted) console.warn("agydex: notification not delivered; check codex_status.");
      });
    return { ...ack, watch_state: "watching" };
  };
}
