import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import core from "../core.cjs";
import { refreshTask, validateFollowUp } from "../src/task-state.mjs";

const { openDatabase, saveBinding } = core;

function fixture(t, { state = "queued", threadId = "thread-a", deadline = null, id = randomUUID() } = {}) {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  db.prepare(
    "INSERT INTO tasks(id, owner, workspace, thread_id, state, dispatch_deadline) VALUES (?, 'owner', '.', ?, ?, ?)",
  ).run(id, threadId, state, deadline);
  const task = () => db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
  const userMessage = { type: "userMessage", content: [{ type: "text", text: `[AGY Codex task: ${id}]\n\nwork` }] };
  return { db, id, task, userMessage };
}

function assistant(text, phase = "final_answer") {
  return { type: "agentMessage", phase, text };
}

function history(turns) {
  return {
    async read(method) {
      assert.equal(method, "thread/turns/list");
      return { data: turns };
    },
  };
}

function withoutItems(turn) {
  return { ...turn, itemsView: "notLoaded", items: [] };
}

function itemEntries(turnId, items) {
  return items.map((item) => ({ turnId, item, startedAtMs: null, completedAtMs: null }));
}

test("known turns poll without items and recover the same receipt as full history", async (t) => {
  const legacy = fixture(t);
  const { db, id, task, userMessage } = fixture(t, { id: legacy.id });
  const turnId = "turn-17";
  core.markAccepted(db, id, "thread-a", turnId);
  const sharedId = randomUUID();
  db.prepare(
    "INSERT INTO tasks(id, owner, workspace, thread_id, state) VALUES (?, 'owner', '.', 'thread-a', 'queued')",
  ).run(sharedId);
  const prior = JSON.stringify({
    version: 1,
    tool_results: [],
    model_reroutes: {
      entries: [{ from_model: "requested", to_model: "routed", reason: "recorded" }],
      truncated: false,
    },
  });
  db.prepare("UPDATE tasks SET tool_results_json = ? WHERE id = ?").run(prior, id);
  legacy.db.prepare("UPDATE tasks SET tool_results_json = ? WHERE id = ?").run(prior, id);
  const image = "C:\\private\\reference.png";
  userMessage.content.push({ type: "localImage", path: image });
  const turns = Array.from({ length: 20 }, (_, index) => ({
    id: `turn-${index}`,
    itemsView: "full",
    status: "completed",
    completedAt: 1_790_000_000 + index,
    items: Array.from({ length: 13 }, (_, n) => ({
      id: `${index}-cmd-${n}`,
      type: "commandExecution",
      command: n === 12 ? "verify" : `explore ${n}`,
      status: n === 0 ? "failed" : "completed",
      exitCode: n === 0 ? 1 : 0,
      aggregatedOutput: "output\n".repeat(600),
    })),
  }));
  const target = turns[17];
  target.items.unshift({ ...userMessage, id: "user" });
  target.items.push(
    {
      id: "steered",
      type: "userMessage",
      content: [{ type: "text", text: `[AGY Codex task: ${sharedId}]\n\nfollow-up` }],
    },
    { id: "patch", type: "fileChange", status: "completed", changes: [{ path: "result.txt", kind: { type: "add" } }] },
    { ...assistant(`done ${image} ${JSON.stringify(image)}`), id: "answer" },
  );
  const completedAt = target.completedAt;

  function reader(calls) {
    return {
      async read(method, params) {
        let result;
        assert.equal(params.threadId, "thread-a");
        if (method === "thread/turns/list") {
          assert.equal(params.limit, 20);
          assert.equal(params.sortDirection, "desc");
          assert.ok(["full", "notLoaded"].includes(params.itemsView));
          result = {
            data: params.itemsView === "full" ? turns : turns.map(withoutItems),
            nextCursor: null,
            backwardsCursor: null,
          };
        } else {
          assert.equal(method, "thread/items/list");
          assert.deepEqual(params, { threadId: "thread-a", turnId, limit: 100, sortDirection: "asc" });
          result = { data: itemEntries(turnId, target.items), nextCursor: null, backwardsCursor: null };
        }
        const id = calls.length + 2;
        const bytes =
          Buffer.byteLength(JSON.stringify({ id, method, params }) + "\n") +
          Buffer.byteLength(JSON.stringify({ id, result }) + "\n");
        calls.push({ kind: params.itemsView ?? method, bytes });
        return result;
      },
    };
  }
  const oldCalls = [],
    newCalls = [];
  const fullReader = reader(oldCalls),
    lightReader = reader(newCalls);
  for (const [status, completedAt] of [
    ["inProgress", null],
    ["interrupted", null],
    ["interrupted", 0],
  ]) {
    Object.assign(target, { status, completedAt });
    // The legacy lookup also makes one full-history read on each poll once it knows the turn ID.
    await fullReader.read("thread/turns/list", {
      threadId: "thread-a",
      limit: 20,
      sortDirection: "desc",
      itemsView: "full",
    });
    await refreshTask(db, lightReader, task(), new Set());
    assert.equal(task().state, "running");
    assert.equal(task().report, null);
  }
  assert.deepEqual(
    newCalls.map(({ kind }) => kind),
    Array(3).fill("notLoaded"),
  );
  Object.assign(target, { status: "completed", completedAt });
  await refreshTask(legacy.db, fullReader, legacy.task(), new Set());
  await refreshTask(db, lightReader, task(), new Set());
  assert.deepEqual(
    newCalls.map(({ kind }) => kind),
    [...Array(4).fill("notLoaded"), "thread/items/list"],
  );
  assert.equal(task().state, "reported");
  assert.equal(task().report, 'done [image path] "[image path]"');
  assert.equal(task().report, legacy.task().report);
  assert.equal(task().tool_results_json, legacy.task().tool_results_json);
  const evidence = JSON.parse(task().tool_results_json);
  assert.equal(evidence.command_count, 13);
  assert.equal(evidence.tool_results.length, 10);
  assert.equal(evidence.tool_results[0].exit_code, 1);
  assert.equal(evidence.tool_results.at(-1).command, "verify");
  assert.deepEqual(evidence.changed_files.entries, [{ path: "result.txt", kind: "add" }]);
  assert.deepEqual(evidence.model_reroutes, JSON.parse(prior).model_reroutes);
  const shared = db.prepare("SELECT state, turn_id, report FROM tasks WHERE id = ?").get(sharedId);
  assert.deepEqual({ ...shared }, { state: "reported", turn_id: turnId, report: task().report });
  const total = (calls) => calls.reduce((bytes, call) => bytes + call.bytes, 0);
  t.diagnostic(
    `JSON-RPC request + response bytes with LF: active poll ${oldCalls[0].bytes} -> ${newCalls[0].bytes}; ` +
      `terminal ${oldCalls.at(-1).bytes} -> ${newCalls.at(-2).bytes} + ${newCalls.at(-1).bytes}; ` +
      `total ${oldCalls.length} calls / ${total(oldCalls)} B -> ${newCalls.length} calls / ${total(newCalls)} B`,
  );
});

test("unsupported history reads are remembered for the matching reader or thread", async (t) => {
  for (const scenario of ["unknown notLoaded variant", "missing items RPC", "unsupported storage"]) {
    await t.test(scenario, async (t) => {
      const { db, id, task, userMessage } = fixture(t);
      core.markAccepted(db, id, "thread-a", "known");
      const turn = {
        id: "known",
        status: "completed",
        completedAt: 123,
        items: [
          { ...userMessage, id: "user" },
          { ...assistant("done"), id: "answer" },
        ],
      };
      const calls = [];
      const reader = {
        async read(method, { itemsView }) {
          calls.push(itemsView ?? method);
          if (itemsView === "full") {
            if (calls.filter((call) => call === "full").length === 1)
              return { data: [{ ...turn, status: "inProgress" }] };
            return { data: [turn] };
          }
          if (scenario === "missing items RPC" && itemsView === "notLoaded") return { data: [withoutItems(turn)] };
          const error = {
            "unknown notLoaded variant": [
              -32600,
              "Invalid request: unknown variant `notLoaded`, expected `summary` or `full`",
            ],
            "missing items RPC": [-32601, "Method not found"],
            "unsupported storage": [-32602, "notLoaded is not supported by this rollout storage"],
          }[scenario];
          throw Object.assign(new Error(error[1]), { code: error[0] });
        },
      };
      const signal = new AbortController().signal;
      await refreshTask(db, reader, task(), new Set(), signal);
      assert.equal(task().state, "running");
      await refreshTask(db, reader, task(), new Set(), signal);
      const items = scenario === "missing items RPC" ? ["thread/items/list"] : [];
      assert.deepEqual(calls, ["notLoaded", ...items, "full", "full"]);
      assert.equal(task().report, "done");
    });
  }
});

test("known turn follows both cursors, retries transient I/O and falls back on incomplete items", async (t) => {
  const { db, id, task, userMessage } = fixture(t);
  core.markAccepted(db, id, "thread-a", "known");
  const turn = {
    id: "known",
    status: "completed",
    completedAt: 123,
    items: [
      { ...userMessage, id: "user" },
      { ...assistant("done"), id: "answer" },
    ],
  };
  const calls = [];
  const reader = {
    async read(method, { itemsView, cursor, turnId }) {
      calls.push([itemsView ?? method, cursor]);
      if (calls.length === 1) throw new Error("temporary I/O failure");
      if (itemsView === "notLoaded") {
        if (cursor) return { data: [withoutItems(turn)] };
        return { data: [withoutItems({ ...turn, id: "newer" })], nextCursor: "next-turn" };
      }
      if (itemsView === "full") return { data: [turn] };
      assert.equal(method, "thread/items/list");
      assert.equal(turnId, turn.id);
      if (!cursor) return { data: itemEntries(turn.id, turn.items.slice(0, 1)), nextCursor: "next-item" };
      return { data: [], nextCursor: null };
    },
  };
  await refreshTask(db, reader, task(), new Set(), new AbortController().signal);
  assert.deepEqual(calls, [
    ["notLoaded", undefined],
    ["notLoaded", undefined],
    ["notLoaded", "next-turn"],
    ["thread/items/list", undefined],
    ["thread/items/list", "next-item"],
    ["full", undefined],
  ]);
  assert.equal(task().report, "done");
});

for (const [label, status, completedAt, messages, state, report] of [
  ["active history reconstructed as interrupted", "interrupted", null, [assistant("premature")], "running", null],
  ["confirmed interruption even with final text", "interrupted", 123, [assistant("premature")], "interrupted", null],
  ["in-progress final text", "inProgress", null, [assistant("premature")], "running", null],
  ["completed final answer", "completed", 123, [assistant("done")], "reported", "done"],
  ["completed legacy answer", "completed", null, [assistant("legacy", null)], "reported", "legacy"],
  ["completed without a final answer", "completed", 123, [assistant("progress", "commentary")], "no_report", null],
]) {
  test(label, async (t) => {
    const { db, task, userMessage } = fixture(t);
    const turn = { id: "turn-a", status, completedAt, durationMs: 50, items: [userMessage, ...messages] };
    await refreshTask(db, history([turn]), task(), new Set());
    assert.equal(task().turn_id, turn.id);
    assert.equal(task().state, state);
    assert.equal(task().report, report);
  });
}

test("orphaned first dispatch is recovered by its original marker", async (t) => {
  const { db, id, task, userMessage } = fixture(t, { state: "dispatching", threadId: null });
  const image = "C:\\private\\reference.png";
  userMessage.content.push({ type: "localImage", path: image });
  db.prepare("INSERT INTO bindings(owner, pending_task_id) VALUES ('owner', ?)").run(id);
  const calls = [];
  const reader = {
    async read(method, params) {
      calls.push(method);
      if (method === "thread/list") return { data: [{ id: "found", preview: userMessage.content[0].text }] };
      assert.equal(method, "thread/turns/list");
      assert.equal(params.threadId, "found");
      return {
        data: [
          {
            id: "found-turn",
            status: "completed",
            items: [userMessage, assistant(`done ${image} ${JSON.stringify(image)}`)],
          },
        ],
      };
    },
  };
  await refreshTask(db, reader, task(), new Set());
  assert.deepEqual(calls, ["thread/list", "thread/turns/list"]);
  assert.equal(task().state, "reported");
  assert.equal(task().report, 'done [image path] "[image path]"');
  assert.equal(task().turn_id, "found-turn");
  assert.equal(db.prepare("SELECT thread_id FROM bindings").get().thread_id, "found");
});

test("unconfirmed dispatch uses only history and can later receive the original turn", async (t) => {
  const { db, task, userMessage } = fixture(t, { state: "dispatching", deadline: Date.now() - 1 });
  const calls = [];
  await refreshTask(
    db,
    {
      async read(method) {
        calls.push(method);
        return { data: [{ id: "unrelated", status: "completed", items: [assistant("other")] }] };
      },
    },
    task(),
    new Set(),
  );
  assert.deepEqual(calls, ["thread/turns/list"]);
  assert.equal(task().state, "dispatch_unknown");
  assert.match(task().detail, /Delivery is unconfirmed/);
  await refreshTask(db, history([{ id: "late", status: "inProgress", items: [userMessage] }]), task(), new Set());
  assert.equal(task().state, "running");
  assert.equal(task().turn_id, "late");
  assert.equal(db.prepare("SELECT count(*) AS total FROM tasks").get().total, 1);
});

test("live local dispatch and unexpired peer dispatch are left alone", async (t) => {
  const { db, id, task } = fixture(t, { state: "dispatching" });
  let reads = 0;
  const reader = {
    async read() {
      reads++;
      return { data: [] };
    },
  };
  await refreshTask(db, reader, task(), new Set([id]));
  assert.equal(task().state, "dispatching");
  db.prepare("UPDATE tasks SET dispatch_deadline = ? WHERE id = ?").run(Date.now() + 30000, id);
  await refreshTask(db, reader, task(), new Set());
  assert.equal(reads, 0);
  assert.equal(task().state, "dispatching");
});

test("a recorded terminal state wins over a later history check", async (t) => {
  const { db, id, task, userMessage } = fixture(t, { state: "running" });
  db.prepare("UPDATE tasks SET turn_id = 'turn-a' WHERE id = ?").run(id);
  const snapshot = task();
  await refreshTask(
    db,
    history([{ id: "turn-a", status: "interrupted", completedAt: 123, items: [userMessage] }]),
    snapshot,
    new Set(),
  );
  await refreshTask(
    db,
    history([{ id: "turn-a", status: "completed", items: [userMessage, assistant("late")] }]),
    snapshot,
    new Set(),
  );
  assert.equal(task().state, "interrupted");
  assert.equal(task().report, null);
});

test("failed history checks mark expired dispatches as unknown and rethrow", async (t) => {
  const { db, task } = fixture(t, { state: "dispatching", deadline: Date.now() - 1 });
  const error = new Error("history unavailable");
  await assert.rejects(
    refreshTask(
      db,
      {
        async read() {
          throw error;
        },
      },
      task(),
      new Set(),
    ),
    (thrown) => thrown === error,
  );
  assert.equal(task().state, "dispatch_unknown");
  assert.match(task().detail, /history unavailable/);
});

test("follow-up requires the original owner and bound chat", (t) => {
  const { db, id } = fixture(t);
  saveBinding(db, "owner", "default", "thread-a", null, null, null);
  assert.equal(validateFollowUp(db, "owner", id, false), "thread-a");
  assert.throws(() => validateFollowUp(db, "owner", id, true), /cannot start a new chat/);
  assert.throws(() => validateFollowUp(db, "another-owner", id, false), /The original task is missing/);
  saveBinding(db, "owner", "default", "thread-b", null, null, null);
  assert.throws(() => validateFollowUp(db, "owner", id, false), /original binding changed or was removed/);
  db.prepare("DELETE FROM bindings WHERE owner = 'owner'").run();
  assert.throws(() => validateFollowUp(db, "owner", id, false), /original binding changed or was removed/);
});
