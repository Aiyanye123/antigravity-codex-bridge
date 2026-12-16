import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setup } from "../src/opencode-plugin/plugin.mjs";
import { BridgeClient } from "../src/opencode-plugin/stdio.mjs";
import { createWatcher } from "../src/opencode-plugin/watch.mjs";
import { confirmOverrides } from "../src/opencode-plugin/forms.mjs";

const task_id = "98b89aba-45a8-4de2-a3f5-37152676dc08";
const sessionID = "ses_test";
const task = { task_id, session_name: "docs" };

function fixture(t, close) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "opencode plugin ")));
  const options = {
    node: process.execPath,
    bridge: fileURLToPath(new URL("../mcp.cjs", import.meta.url)),
    stateDb: join(directory, "test.sqlite"),
    workspace: directory,
    codex: join(directory, "never-run-codex"),
    defaultMode: "cli",
  };
  t.after(async () => {
    await close();
    rmSync(directory, { recursive: true, force: true });
  });
  return options;
}

async function host(t) {
  let close;
  const options = fixture(t, () => close?.());
  const { workspace: directory } = options;
  const session = { id: sessionID, projectID: "project", location: { directory }, agent: "agydex" };
  const call = { agent: "agydex", sessionID, messageID: "msg_one", id: "call1", signal: new AbortController().signal };
  const tools = {};
  const permissions = [];
  const editor = {
    add: (tool) => {
      tools[tool.name] = tool;
    },
  };
  const ctx = {
    options,
    location: { directory, project: { directory, id: "project" } },
    session: {
      get: async ({ sessionID }) => ({ ...session, id: sessionID }),
      hook(name, handler) {
        assert.equal(name, "context");
        ctx.filter = handler;
      },
    },
    tool: {
      transform(fn) {
        ctx.reload = () => fn(editor);
        ctx.reload();
      },
    },
    permission: {
      assert: async (request) => {
        permissions.push(request);
      },
    },
  };
  close = await setup(ctx);
  const run = async (name, args = {}, overrides = {}) =>
    JSON.parse((await tools["codex_" + name].execute(args, { ...call, ...overrides })).content);
  return { ctx, close, tools, session, call, run, permissions };
}

test("OpenCode: discover without DB access, hide tools, verify session and permission before launching", async (t) => {
  const { ctx, close, tools, session, run, permissions } = await host(t);
  ctx.reload();
  assert.equal(Object.keys(tools).length, 14);
  assert.equal(tools.codex_submit.options.codemode, false);
  assert.deepEqual(Object.keys(tools.codex_approve.input.properties), ["task_id", "request_id", "session_name"]);
  const event = { agent: "build", tools: { ...tools, read: {} } };
  await ctx.filter(event);
  assert.deepEqual(event.tools, { read: {} });
  for (const params of [{ owner: "x" }, { _meta: {} }, { sessionID }, { workspace: "/tmp" }])
    await assert.rejects(run("status", params), /Unexpected/);
  for (const override of [{ agent: "build" }, { sessionID: "" }, { sessionID: "opencode:ses_x" }, { automation: {} }])
    await assert.rejects(run("status", {}, override));
  const valid = ctx.session.get;
  for (const changes of [
    { parentID: "ses_parent" },
    { id: "ses_wrong" },
    { projectID: "other" },
    { agent: "review" },
    { location: { directory: tmpdir() } },
    { subpath: ".." },
    { time: { archived: 123 } },
    { revert: {} },
  ]) {
    ctx.session.get = async () => ({ ...session, ...changes });
    await assert.rejects(run("status"), /top-level/);
  }
  ctx.session.get = valid;
  const allow = ctx.permission.assert;
  ctx.permission.assert = async () => {
    throw new Error("Permission denied");
  };
  await assert.rejects(run("submit", { prompt: "must not dispatch" }), /Permission denied/);
  ctx.permission.assert = async () => {
    session.projectID = "moved";
  };
  await assert.rejects(run("status"), /top-level/);
  session.projectID = "project";
  ctx.permission.assert = allow;
  assert.equal(existsSync(ctx.options.stateDb), false);
  const [status, tasks] = await Promise.all([run("status"), run("list_tasks")]);
  assert.equal(status.state, "no_task");
  assert.equal(status.execution_mode, "cli");
  assert.deepEqual(tasks.tasks, []);
  assert.deepEqual(permissions[0].source, { type: "tool", messageID: "msg_one", id: "call1" });
  assert.equal(permissions[0].action, "codex_status");
  assert.deepEqual(permissions[0].resources, [ctx.options.workspace]);
  await assert.rejects(run("watch", task), /no such bridge task/);
  await close();
  await assert.rejects(run("status"), /unloaded/);
});

test("OpenCode: approval uses the verified native form and original RPC, not model arguments", async (t) => {
  const { ctx, run, call } = await host(t);
  const request = { request_id: 9, type: "command", available_decisions: ["accept", "decline"], command: "test" };
  const args = { ...task, request_id: 9 };
  const sent = [];
  const clients = new Set();
  let status = {
    ...task,
    state: "waiting_approval",
    thread_id: "thread",
    turn_id: "turn",
    approvals: [request],
    progress: { available: false },
  };
  t.mock.method(BridgeClient.prototype, "call", async function (name, params, id) {
    assert.equal(id, sessionID);
    clients.add(this);
    if (name === "status") {
      assert.deepEqual(params, { ...task, include_progress: true });
      return structuredClone(status);
    }
    assert.equal(name, "approve");
    sent.push(params);
    return { resolved_request_id: params.request_id };
  });
  let reply = { status: "answered", answer: { decision: "decline" } };
  let lastForm;
  const form = { sessionID, id: "frm_one" };
  ctx.session.form = {
    create: async (input) => {
      lastForm = input;
      return form;
    },
    get: async () => ({ ...form, state: reply }),
  };
  await assert.rejects(run("approve", { ...args, decision: "accept" }), /Unexpected/);
  await assert.rejects(run("approve", { ...args, answers: {} }), /Unexpected/);
  await assert.rejects(run("approve", args), /original live bridge/);
  status.progress.available = true;
  await assert.rejects(run("approve", { ...args, request_id: "9" }), /no longer pending/);
  assert.equal(lastForm, undefined);
  assert.equal((await run("approve", args)).resolved_request_id, 9);
  assert.equal(lastForm.sessionID, call.sessionID);
  assert.match(lastForm.fields[0].description, /"command": "test"/);
  assert.deepEqual(sent, [{ task_id, request_id: 9, decision: "decline" }]);
  reply = { status: "cancelled" };
  await assert.rejects(run("approve", args), /No user answer/);
  await assert.rejects(run("submit", { prompt: "change model", persist_thread_settings: true }), /No user answer/);
  reply = { status: "answered", answer: { decision: "accept" } };
  ctx.session.form.get = async () => {
    request.command = "changed";
    return { ...form, state: reply };
  };
  await assert.rejects(run("approve", args), /request changed/);
  assert.equal(sent.length, 1);
  status = {
    ...status,
    state: "waiting_user_input",
    approvals: [
      {
        request_id: "req",
        type: "user_input",
        available_decisions: ["answer"],
        questions: [{ id: "color", header: "Color", question: "Which color?" }],
      },
    ],
  };
  reply = { status: "answered", answer: { answer0: "blue" } };
  await run("approve", { ...args, request_id: "req" });
  assert.deepEqual(sent.at(-1), { task_id, request_id: "req", decision: "answer", answers: { color: ["blue"] } });
  assert.equal(clients.size, 1);
});

test("OpenCode: one watch, safe queued status only, separate approvals, no late or stale wake", async () => {
  const notices = [];
  const ctx = {
    session: {
      synthetic: async (message) => {
        notices.push(message);
      },
    },
  };
  const lifetime = new AbortController();
  const foreground = new AbortController();
  const done = [];
  const status = async () => ({ ...task, state: "running" });
  const invoke = (name, params, signal) => {
    assert.equal(name, "watch");
    assert.deepEqual(params, { task_id });
    assert.equal(signal, lifetime.signal);
    return new Promise((resolve) => done.push(resolve));
  };
  const watcher = createWatcher(ctx, async () => {}, lifetime.signal);
  const start = () => watcher(sessionID, task, status, invoke, foreground.signal);
  assert.equal((await start()).watch_state, "watching");
  assert.equal((await start()).watch_state, "already_watching");
  assert.equal(done.length, 1);
  async function finish(fields) {
    done.shift()({ ...task, ...fields });
    await tick();
  }
  await finish({ state: "running", detail: "progress" });
  assert.equal(notices.length, 0);
  for (const request_id of [3, 3, 4]) {
    await start();
    await finish({
      state: "waiting_approval",
      watch_state: "action_required",
      approvals: [{ request_id, command: "untrusted" }],
      detail: "untrusted",
    });
  }
  assert.equal(notices.length, 2);
  assert.notEqual(notices[0].id, notices[1].id);
  assert.equal(notices[0].sessionID, sessionID);
  assert.equal(notices[0].delivery, "queue");
  assert.equal(notices[0].resume, true);
  assert.match(notices[0].text, /waiting_approval/);
  assert.doesNotMatch(JSON.stringify(notices), /untrusted/);
  await start();
  foreground.abort();
  await finish({ state: "reported", report: "untrusted" });
  assert.equal(notices.length, 3);
  assert.doesNotMatch(JSON.stringify(notices), /untrusted/);
  const stale = createWatcher(ctx, async () => lifetime.abort(), lifetime.signal);
  await stale(sessionID, task, status, invoke, new AbortController().signal);
  await finish({ state: "failed" });
  assert.equal(notices.length, 3);
});

test("OpenCode forms bound creation, polling and cleanup by one deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const stalled of ["create", "get"]) {
    const gate = Promise.withResolvers();
    const form = { id: "frm_test", sessionID };
    const cancelled = [];
    const api = {
      create: async () => (stalled === "create" ? gate.promise : form),
      get: () => gate.promise,
      cancel(ref) {
        cancelled.push(ref);
        return new Promise(() => {});
      },
    };
    const pending = confirmOverrides(
      { session: { form: api } },
      sessionID,
      { approval_policy: "never" },
      new AbortController().signal,
    );
    await tick();
    t.mock.timers.tick(300_000);
    await assert.rejects(pending, /expired/);
    gate.resolve(form);
    await tick();
    assert.deepEqual(cancelled, [{ sessionID, formID: form.id }]);
  }
});

test("OpenCode watch releases before delivery and distinguishes independent waits", async () => {
  const notices = [];
  const delivery = Promise.withResolvers();
  const ctx = {
    session: {
      synthetic(message) {
        notices.push(message);
        return delivery.promise;
      },
    },
  };
  const signal = new AbortController().signal;
  const watcher = createWatcher(ctx, async () => {}, signal);
  const waits = [];
  const start = () =>
    watcher(
      sessionID,
      task,
      async () => ({ ...task, state: "running" }),
      () => {
        const wait = Promise.withResolvers();
        waits.push(wait);
        return wait.promise;
      },
      signal,
    );
  for (const state of [
    "timed_out",
    "timed_out",
    "watch_error",
    "watch_error",
    "awaiting_send",
    "awaiting_send",
    "reported",
    "reported",
  ]) {
    assert.equal((await start()).watch_state, "watching");
    if (waits.length === 2) {
      delivery.resolve();
      await tick();
      assert.equal((await start()).watch_state, "already_watching");
    }
    if (state === "watch_error") waits.at(-1).reject(new Error("offline"));
    else waits.at(-1).resolve({ ...task, state });
    await tick();
  }
  assert.equal(notices.length, 7);
  assert.equal(new Set(notices.map((notice) => notice.id)).size, 7);
});

test("OpenCode stdio: multiplex, cancellation, text replies, late response and no replay after disconnect", async (t) => {
  let client;
  const options = fixture(t, () => client?.close());
  const bridge = join(options.workspace, "transport.cjs");
  // No Codex. Force an out-of-order response, fragmented UTF-8, and cancellation.
  writeFileSync(
    bridge,
    `const assert = require("node:assert/strict");
    const send = (id, result) => {
      const bytes = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\r\\n");
      const split = bytes.indexOf("例") >= 0 ? bytes.indexOf("例") + 1 : bytes.length - 4;
      process.stdout.write(bytes.subarray(0, split));
      process.stdout.write(bytes.subarray(split));
    };
    let waiting, cancelled;
    require("node:readline").createInterface({input:process.stdin}).on("line", line => {
      const {method,id,params} = JSON.parse(line);
      if (method === "initialize")
        return send(id,{protocolVersion:params.protocolVersion,serverInfo:{name:"opencode-codex-bridge"},capabilities:{tools:{}}});
      if (method === "notifications/initialized") return;
      if (method === "notifications/cancelled") {
        assert.equal(params.requestId,waiting);
        cancelled=true;
        return send(waiting,{ structuredContent:{late:true} });
      }
      assert.equal(params._meta["opencode.bridge/session_id"],"ses_test");
      if (params.name === "watch") {waiting=id;return;}
      if (params.name === "disconnect") return process.exit(0);
      if (params.name === "status") return send(id,{structuredContent:{waiting:!!waiting,cancelled:!!cancelled}});
      return send(id,{content:[{type:"text",text:JSON.stringify({text:"例\\u2028一\\u2029二"})}]});
    });`,
  );
  client = new BridgeClient({ ...options, bridge });
  const cancel = new AbortController();
  const waiting = client.call("watch", task, sessionID, cancel.signal);
  assert.equal((await client.call("status", task, sessionID)).waiting, true);
  assert.deepEqual(await client.call("recent_replies", {}, sessionID), { text: "例\u2028一\u2029二" });
  cancel.abort();
  await assert.rejects(waiting, /aborted/);
  assert.equal((await client.call("status", task, sessionID)).cancelled, true);
  await assert.rejects(client.call("disconnect", {}, sessionID), /disconnected/);
  await assert.rejects(client.call("status", {}, sessionID), /disconnected/);
});

test("OpenCode marks a stalled sidecar failed after one ping without replaying submit", async (t) => {
  let client;
  const options = fixture(t, () => client.close());
  const bridge = join(options.workspace, "stalled.cjs");
  writeFileSync(
    bridge,
    `
    require("node:readline").createInterface({input:process.stdin}).on("line", line => {
      const {id,method,params} = JSON.parse(line);
      require("node:fs").appendFileSync("calls", (params?.name ?? method) + "\\n");
      if (method === "initialize") console.log(JSON.stringify({jsonrpc:"2.0", id, result:{
        protocolVersion:params.protocolVersion, serverInfo:{name:"opencode-codex-bridge"}, capabilities:{tools:{}}
      }}));
    });`,
  );
  client = new BridgeClient({ ...options, bridge });
  await client.connect();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const submit = client.call("submit", { prompt: "once" }, sessionID);
  await tick();
  t.mock.timers.tick(120_000);
  await assert.rejects(submit, /timed out/);
  assert.equal(client.failed, false);
  t.mock.timers.tick(5_000);
  await tick();
  assert.equal(client.failed, true);
  await client.close();
  assert.deepEqual(readFileSync(join(options.workspace, "calls"), "utf8").trim().split("\n"), [
    "initialize",
    "notifications/initialized",
    "submit",
    "notifications/cancelled",
    "ping",
  ]);
});
