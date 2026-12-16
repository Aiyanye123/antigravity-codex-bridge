import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import core from "../core.cjs";

const bundle = fileURLToPath(new URL("../mcp.cjs", import.meta.url));
const session = "ses_A-b";
const agy = { "antigravity.google/root_conversation_id": session };
const openCode = { "opencode.bridge/session_id": session };
const other = { "opencode.bridge/session_id": "ses_other" };

// Run a real stdio connection per host. The fake writer stays alive until the owning process interrupts it.
function fakeWriter(require) {
  const threadId = require("node:crypto").randomUUID();
  const turnId = "turn-1";
  const send = (msg) => console.log(JSON.stringify(msg));
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, result } = JSON.parse(line);
    if (method === "initialize") return send({ id, result: {} });
    if (method === "initialized") return;
    if (method === "thread/start") return send({ id, result: { thread: { id: threadId } } });
    if (method === "turn/start") {
      send({ id, result: { turn: { id: turnId } } });
      return send({ id: 42, method: "item/commandExecution/requestApproval", params: { threadId, turnId } });
    }
    if (id === 42 && result?.decision === "decline") {
      return send({ method: "serverRequest/resolved", params: { threadId, requestId: id } });
    }
    if (method === "turn/steer") {
      send({ method: "turn/plan/updated", params: { threadId, turnId, explanation: "progress" } });
      return send({ id, result: { turnId } });
    }
    if (method === "turn/interrupt") {
      send({ id, result: {} });
      return send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "interrupted" } } });
    }
    throw new Error("Unexpected fake writer request: " + method);
  });
}

function bootstrap(require, writer) {
  const cp = require("node:child_process");
  const { spawn } = cp;
  cp.spawn = (exe, args, options) => {
    if (exe !== "mock-codex" || args[0] !== "app-server") throw new Error("Unexpected process");
    return spawn(process.execPath, ["-e", "(" + writer + ")(require)"], options);
  };
  const path = require("node:path");
  const core = require(path.join(path.dirname(process.argv[1]), "core.cjs"));
  core.CodexReader = class {
    close() {}
    async read(method, { threadId }) {
      if (method === "thread/read") return { thread: { id: threadId, cwd: process.cwd() } };
      if (method === "config/read") return { config: {} };
      if (["model/list", "thread/list", "thread/turns/list"].includes(method)) return { data: [] };
      throw new Error("Unexpected fake reader request: " + method);
    }
  };
  core.startDesktop = async () => {};
  core.queueTask = async () => {
    throw new Error("Unexpected queue dispatch");
  };
  require(process.argv[1]);
}

function fixture(t) {
  const workspace = core.workspacePath(mkdtempSync(join(tmpdir(), "bridge-host-")));
  const state = join(workspace, "test.sqlite");
  const clients = [];
  const db = core.openDatabase(state);
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()));
    db.close();
    rmSync(workspace, { recursive: true, force: true });
  });
  async function connect(...args) {
    const client = new Client({ name: "bridge-host-test", version: "1" });
    clients.push(client);
    const program = `(${bootstrap})(require, ${fakeWriter});`;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["-e", program, bundle, workspace, state, "mock-codex", ...args],
      cwd: workspace,
      env: {
        HOME: workspace,
        USERPROFILE: workspace,
        CODEX_HOME: join(workspace, "fake-home"),
        GIT_CONFIG_NOSYSTEM: "1",
        AGY_BRIDGE_DRAFT_WATCH_MS: "50",
      },
    });
    await client.connect(transport);
    const invoke = (_meta, name, args = {}, signal) =>
      client.callTool({ name, arguments: args, _meta }, undefined, { timeout: 5000, signal });
    const call = async (...args) => {
      const response = await invoke(...args);
      assert.ok(!response.isError, JSON.stringify(response.content));
      return response.structuredContent ?? JSON.parse(response.content[0].text);
    };
    const denied = async (pattern, ...args) => {
      const response = await invoke(...args);
      assert.equal(response.isError, true, JSON.stringify(response.content));
      assert.match(response.content[0].text, pattern);
    };
    return { call, denied, client, pid: transport.pid };
  }
  return { db, workspace, connect };
}

test("host selection is explicit, preserves AGY and only accepts the plugin's session metadata", async (t) => {
  const { workspace, db, connect } = fixture(t);
  const unused = join(workspace, "invalid.sqlite");
  for (const args of [["opencode"], ["app", "other"], ["cli", "opencode", "extra"]]) {
    const result = spawnSync(process.execPath, [bundle, workspace, unused, "mock-codex", ...args], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage: node mcp.cjs/);
    assert.equal(existsSync(unused), false);
  }
  const legacy = await connect();
  const plugin = await connect("app", "opencode");
  const { tools } = await legacy.client.listTools();
  const catalog = await plugin.client.listTools();
  assert.equal(catalog.tools.length, 14);
  assert.deepEqual(
    catalog.tools.map(({ name, inputSchema }) => [name, inputSchema.properties]),
    tools.map(({ name, inputSchema }) => [name, inputSchema.properties]),
  );
  assert.equal((await legacy.call(agy, "status")).execution_mode, "app");
  await legacy.denied(/Antigravity/, openCode, "status");
  await legacy.denied(/OpenCode identity/, { "antigravity.google/root_conversation_id": "opencode:" + session }, "status");
  await legacy.denied(/OpenCode identity/, { ...agy, ...openCode }, "status");
  for (const id of [undefined, null, 123, "", " ", " a", "a\n", "opencode:ses_A", "a".repeat(201)]) {
    await plugin.denied(/OpenCode session ID/, { "opencode.bridge/session_id": id }, "status");
  }
  for (const meta of [agy, { ...openCode, ...agy }, { ...openCode, owner: "other" }]) {
    await plugin.denied(/OpenCode session ID/, meta, "submit", { prompt: "no dispatch" });
  }
  for (const key of ["owner", "_meta", "sessionID", "workspace"]) {
    await plugin.denied(/Unrecognized key/, openCode, "submit", { prompt: "no dispatch", [key]: "override" });
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM tasks").get().n, 0);
  for (const host of [legacy, plugin]) {
    assert.deepEqual((await host.call(undefined, "list_codex_threads")).threads, []);
    assert.deepEqual((await host.call(undefined, "list_codex_models")).models, []);
  }
});

test("the same raw ID and parallel session name on two hosts cannot cross-read or resume drafts", async (t) => {
  const { db, connect } = fixture(t);
  const legacy = await connect();
  const plugin = await connect("app", "opencode");
  const original = await legacy.call(agy, "submit", { prompt: "legacy" });
  const draft = await plugin.call(openCode, "submit", { prompt: "new" });
  const args = { task_id: draft.task_id };
  assert.equal(core.getBinding(db, session).pending_task_id, original.task_id);
  assert.equal(core.getBinding(db, "opencode:" + session).pending_task_id, draft.task_id);
  assert.deepEqual((await plugin.call(other, "list_tasks", { all_sessions: true })).tasks, []);
  assert.deepEqual((await legacy.call(agy, "list_tasks")).tasks.map((row) => row.task_id), [original.task_id]);
  for (const action of ["status", "watch", "dismiss", "resume_draft"]) {
    await legacy.denied(/no such bridge task/, agy, action, args);
    await plugin.denied(/no such bridge task/, other, action, args);
  }
  await plugin.denied(/original task is missing/, openCode, "submit", {
    prompt: "follow-up",
    follow_up_task_id: original.task_id,
  });
  assert.equal((await plugin.call(openCode, "watch", args)).watch_state, "awaiting_send");
  assert.equal((await plugin.call(openCode, "resume_draft", args)).new_task_dispatched, false);
  assert.equal((await plugin.call(openCode, "dismiss", args)).state, "cancelled");
  assert.equal((await legacy.call(agy, "status")).state, "awaiting_send");
  await plugin.call(openCode, "unbind");
  assert.equal(core.getBinding(db, session).pending_task_id, original.task_id);
});

test("CLI writer lock spans hosts; approvals, progress, watch cancellation and interrupt stay local", async (t) => {
  const { db, connect } = fixture(t);
  const plugin = await connect("cli", "opencode");
  const legacy = await connect();
  const task = await plugin.call(openCode, "submit", { prompt: "test" });
  const args = { task_id: task.task_id };
  const writer = () => db.prepare("SELECT writer_pid FROM tasks WHERE id = ?").get(task.task_id).writer_pid;
  assert.equal(writer(), plugin.pid);
  const approval = await plugin.call(openCode, "watch", args);
  assert.equal(approval.watch_state, "action_required");
  assert.equal(approval.approvals[0].request_id, 42);
  const decision = { ...args, request_id: 42, decision: "decline" };
  await plugin.denied(/no such bridge task/, other, "approve", decision);
  await plugin.denied(/no such bridge task/, other, "interrupt", args);
  await plugin.denied(/no such bridge task/, other, "steer", { ...args, prompt: "other" });
  await legacy.call(agy, "bind", { session: task.thread_id });
  assert.deepEqual((await legacy.call(agy, "recent_replies")).replies, []);
  await legacy.denied(/Another process is using/, agy, "submit", { prompt: "no dispatch", execution_mode: "cli" });
  assert.equal(db.prepare("SELECT count(*) AS n FROM tasks").get().n, 1);
  const peer = await connect("cli", "opencode");
  await peer.denied(/no running CLI turn/, openCode, "approve", decision);
  assert.equal((await plugin.call(openCode, "approve", decision)).resolved_request_id, 42);

  const cancel = new AbortController();
  const waiting = plugin.call(openCode, "watch", args, cancel.signal);
  assert.equal((await plugin.call(openCode, "watch", args)).watch_state, "already_watching");
  cancel.abort("stop waiting");
  await assert.rejects(waiting, /stop waiting/);
  assert.equal(writer(), plugin.pid);
  const resumed = plugin.call(openCode, "watch", args);
  assert.equal((await plugin.call(openCode, "steer", { ...args, prompt: "continue" })).steered, true);
  const status = await plugin.call(openCode, "status", { ...args, include_progress: true });
  assert.equal(status.progress.plan.explanation, "progress");
  assert.equal((await plugin.call(openCode, "watch", args)).watch_state, "already_watching");
  assert.equal((await plugin.call(openCode, "interrupt", args)).state, "interrupted");
  assert.equal((await resumed).state, "interrupted");
  assert.equal(writer(), null);
});

test("closing the OpenCode transport stops its active writer and leaves the task available on reconnect", async (t) => {
  const { connect, db } = fixture(t);
  const plugin = await connect("cli", "opencode");
  const task = await plugin.call(openCode, "submit", { prompt: "shutdown" });
  const args = { task_id: task.task_id };
  assert.equal((await plugin.call(openCode, "watch", args)).watch_state, "action_required");
  await plugin.client.close();
  assert.equal(db.prepare("SELECT writer_pid FROM tasks WHERE id = ?").get(task.task_id).writer_pid, null);
  const fresh = await connect("cli", "opencode");
  assert.equal((await fresh.call(openCode, "watch", args)).state, "interrupted");
  assert.equal((await fresh.call(openCode, "list_tasks")).tasks.length, 1);
});
