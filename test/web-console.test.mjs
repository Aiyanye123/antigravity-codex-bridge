import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { consoleOptions, startConsole } from "../console.mjs";
import core from "../core.cjs";
import { encodeDraftSpec, materializeDraftSpec } from "../src/draft-specs.mjs";

const owner = "owner-one";
const name = "feature";
const task = randomUUID();
const shared = randomUUID();
const recovered = randomUUID();
const marked = randomUUID();
const draft = randomUUID();
const primary = randomUUID();
const fallback = randomUUID();
const outside = randomUUID();
const failed = randomUUID();
const readOnlyLegacy = randomUUID();
const missingRollout = randomUUID();
const turnId = randomUUID();
const oldTurn = randomUUID();
const reported = "AGY_SUMMARY_BEGIN\nOutcome: completed\n已完成测试。\nAGY_SUMMARY_END\n完整报告。";
let scratch, workspace, worktree, foreign, stateDb, base;

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();

function addTask(db, values) {
  const { id, owner: taskOwner = owner, session = name, directory = worktree, thread = primary, turn = null,
    state = "reported", report = null, prompt = null, writer = null, mode = "app", evidence = null } = values;
  db.prepare(`INSERT INTO tasks(id, owner, session_name, workspace, thread_id, turn_id, state,
    report, draft_prompt, writer_pid, execution_mode, tool_results_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, taskOwner, session, directory, thread, turn, state, report, prompt, writer, mode, evidence);
}

before(() => {
  scratch = core.workspacePath(mkdtempSync(join(tmpdir(), "bridge-console-test-")));
  workspace = join(scratch, "project");
  worktree = join(scratch, "linked");
  foreign = join(scratch, "outside");
  stateDb = join(scratch, "custom.sqlite");
  mkdirSync(workspace);
  mkdirSync(foreign);
  git(workspace, "init", "-q");
  writeFileSync(join(workspace, "tracked.txt"), "original\n");
  git(workspace, "add", "tracked.txt");
  git(workspace, "-c", "user.name=Console Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
    "-c", `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`, "commit", "-qm", "fixture");
  base = git(workspace, "rev-parse", "HEAD");
  git(workspace, "worktree", "add", "-qb", "agy/feature-12345678", worktree, base);
  writeFileSync(join(worktree, "tracked.txt"), "changed in linked checkout\n");
  writeFileSync(join(worktree, "added.txt"), "new file in linked checkout\n");
  writeFileSync(join(foreign, "private.txt"), "private outside checkout");
});

after(() => {
  if (process.platform === "win32" && scratch) {
    execFileSync("pwsh", ["-NoProfile", "-Command",
      "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:BRIDGE_TEST_DIR,'OnlyErrorDialogs','SendToRecycleBin')"],
    { env: { ...process.env, BRIDGE_TEST_DIR: scratch } });
  }
});

function send(server, path, { method = "GET", headers = {}, body, auth = true } = {}) {
  const token = new URL(server.url).hash.slice("#token=".length);
  const data = body === undefined ? null : JSON.stringify(body);
  const requestHeaders = {
    ...(auth && { "X-Bridge-Token": token }),
    ...(data && { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) }),
    ...(method !== "GET" && { Origin: server.origin }), ...headers,
  };
  return new Promise((resolve, reject) => {
    const req = request(new URL(path, server.origin), { method, headers: requestHeaders }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        const result = response.headers["content-type"]?.startsWith("application/json") ? JSON.parse(text) : text;
        resolve({ status: response.statusCode, headers: response.headers, result });
      });
      response.on("error", reject);
    });
    req.on("error", reject);
    req.end(data);
  });
}

const endpoint = (path, fields) => `/api/${path}?${new URLSearchParams(fields)}`;
const savedWorktree = () => ({ path: worktree, repo_root: workspace, branch: "agy/feature-12345678", base_commit: base });
const prompt = id => ({ id, type: "userMessage", content: [{ type: "text", text: `[AGY Codex task: ${id}]\n\n实际发送` }] });

function mockReader({ onThreadRead, unloaded } = {}) {
  const rpc = [];
  const newer = { id: turnId, status: "interrupted", startedAt: 150, completedAt: null, items: [
    prompt(task), prompt(marked), { id: "cmd", type: "commandExecution", command: "git status", status: "completed", exitCode: 0 },
    { id: "file", type: "fileChange", status: "completed", changes: [
      { path: "tracked.txt", kind: { type: "update" } }, { path: "added.txt", kind: { type: "add" } },
    ] },
  ] };
  const older = { id: oldTurn, status: "completed", completedAt: 100, items: [prompt(recovered),
    { id: "answer", type: "agentMessage", phase: "final_answer", text: "Codex 历史的最终回复。" }] };
  const chat = (id, directory, title) => ({ id, cwd: directory, name: title,
    updatedAt: Math.floor(Date.now() / 1000), source: "cli" });
  const chats = [chat(primary, worktree, "联调会话"), chat(fallback, workspace, "旧版历史会话"),
    chat(failed, workspace, "读取失败会话"), chat(readOnlyLegacy, workspace, "归档 CLI 会话"),
    chat(missingRollout, workspace, "历史已移走"), chat(outside, foreign, "其他项目")];
  return {
    rpc, closed: false,
    close() { this.closed = true; },
    async read(method, params) {
      rpc.push({ method, params });
      switch (method) {
        case "thread/read":
          if (params.includeTurns && params.threadId === readOnlyLegacy) {
            return { thread: { ...chats.find(entry => entry.id === readOnlyLegacy), turns: [older] } };
          }
          if (params.includeTurns && params.threadId === missingRollout) {
            throw Object.assign(new Error(`thread not loaded: ${missingRollout} (stderr: stale rollout path for thread ${missingRollout}: C:\\private\\fixture.jsonl)`),
              { code: -32600 });
          }
          assert.equal(params.includeTurns, false);
          await onThreadRead?.(params.threadId);
          if (params.threadId === unloaded) throw Object.assign(new Error(`thread not loaded: ${unloaded}`), { code: -32600 });
          return { thread: chats.find(entry => entry.id === params.threadId) };
        case "thread/list":
          assert.ok(params.sourceKinds.includes("exec"));
          return { data: chats.filter(entry => entry.cwd === params.cwd).concat(chats.at(-1)) };
        case "config/read":
          assert.equal(params.cwd, workspace);
          return { config: { model_provider: "test-provider", model: "fixture", model_reasoning_effort: "low" } };
        case "model/list":
          assert.equal(params.modelProvider, "test-provider");
          return { data: [{ id: "fixture", model: "fixture", displayName: "测试模型", isDefault: true,
            supportedReasoningEfforts: [{ reasoningEffort: "low", description: "fixture" }] }] };
        case "thread/items/list": {
          if (params.threadId === fallback) throw Object.assign(new Error("unsupported method"), { code: -32601 });
          assert.equal(params.threadId, primary);
          assert.equal(params.turnId, turnId);
          const data = (params.cursor ? newer.items.slice(2) : newer.items.slice(0, 2)).map(item => ({ turnId, item }));
          return { data, nextCursor: params.cursor ? null : "next-items" };
        }
        case "thread/turns/list":
          if (params.threadId === failed) throw new Error("fixture history unavailable");
          if ([readOnlyLegacy, missingRollout].includes(params.threadId)) {
            throw Object.assign(new Error(`thread not loaded: ${params.threadId}`), { code: -32600 });
          }
          if (params.threadId === fallback) {
            if (params.itemsView === "notLoaded") throw Object.assign(new Error("unsupported itemsView"), { code: -32602 });
            assert.equal(params.itemsView, "full");
            return params.cursor ? { data: [older] } : { data: [], nextCursor: "older-turns" };
          }
          assert.equal(params.threadId, primary);
          return { data: [params.itemsView === "notLoaded" ? { ...newer, itemsView: "notLoaded", items: [] } : newer] };
        default:
          assert.fail(`Unexpected RPC method ${method}`);
      }
    },
  };
}

test("console discovery selects the configured instance and diagnoses scope and missing state", async () => {
  const home = join(scratch, "home");
  const projectConfig = join(workspace, ".agents", "mcp_config.json");
  const globalConfig = join(home, ".gemini", "config", "mcp_config.json");
  mkdirSync(dirname(projectConfig), { recursive: true });
  mkdirSync(dirname(globalConfig), { recursive: true });
  const config = (directory, db, mode) => JSON.stringify({ mcpServers: { codex_bridge: {
    command: "node", args: ["--disable-warning=ExperimentalWarning", "mcp.cjs", directory, db, "mock", mode],
  } } });
  const globalDb = join(scratch, "global.sqlite");
  core.openDatabase(stateDb).close();
  core.openDatabase(globalDb).close();
  writeFileSync(projectConfig, config(workspace, stateDb, "app"));
  writeFileSync(globalConfig, config(".", globalDb, "cli"));
  const args = ["--workspace", workspace];
  await assert.rejects(consoleOptions(args, home), /--scope project/);
  assert.deepEqual(await consoleOptions([...args, "--scope", "global", "--port", "32100", "--open"], home), {
    source: "global", workspace, stateDb: globalDb, codex: "mock", defaultMode: "cli", port: 32100, open: true,
  });
  assert.equal((await consoleOptions([...args, "--scope", "project"], home)).stateDb, stateDb);
  const missing = join(scratch, "missing.sqlite");
  await assert.rejects(consoleOptions([...args, "--state-db", missing, "--codex", "mock"], home), /找不到桥接数据库/);
  assert.equal(lstatSync(missing, { throwIfNoEntry: false }), undefined);
});

test("console reads scoped SQLite evidence, linked worktrees, histories, paged items, model catalog and literal Git diffs", async () => {
  const file = join(scratch, "read.sqlite");
  const db = core.openDatabase(file);
  const unavailable = randomUUID();
  const hidden = randomUUID();
  const foreignTask = randomUUID();
  try {
    core.saveBinding(db, owner, name, primary, null, worktree, savedWorktree(), "app");
    core.saveBinding(db, "other-owner", "shared", primary, null, worktree, savedWorktree(), "cli");
    core.saveBinding(db, "foreign-owner", name, outside, null, foreign, null, "app");
    core.saveBinding(db, owner, "draft", null, draft, workspace, null, "app");
    addTask(db, { id: task, turn: turnId, report: reported });
    addTask(db, { id: shared, turn: turnId, report: reported, owner: "other-owner", session: "shared", mode: "cli" });
    addTask(db, { id: marked, state: "running" });
    addTask(db, { id: recovered, directory: workspace, thread: fallback, turn: oldTurn });
    addTask(db, { id: hidden, directory: workspace, thread: fallback, state: "queued" });
    addTask(db, { id: unavailable, directory: workspace, thread: failed, state: "reported", report: reported,
      evidence: JSON.stringify([{ command: "local retained command", output: "retained" }]) });
    addTask(db, { id: foreignTask, directory: foreign, thread: outside, owner: "foreign-owner" });
    const saved = encodeDraftSpec("安全读取的草稿正文。");
    addTask(db, { id: draft, state: "awaiting_send", session: "draft", directory: workspace, thread: null, prompt: saved });
    materializeDraftSpec(db, dirname(file), db.prepare("SELECT * FROM tasks WHERE id = ?").get(draft),
      { filename: "", body: "安全读取的草稿正文。" }, () => "codex://draft");
  } finally { db.close(); }

  const original = readFileSync(file);
  const mock = mockReader({ unloaded: fallback });
  const server = await startConsole({ workspace, stateDb: file, source: "explicit", defaultMode: "app" }, mock);
  try {
    const get = async path => {
      const response = await send(server, path);
      assert.equal(response.status, 200, JSON.stringify(response.result));
      assert.equal(response.headers["cache-control"], "no-store");
      return response.result;
    };
    const sessions = (await get("/api/sessions")).sessions;
    assert.ok(!sessions.some(entry => entry.owner === "foreign-owner"));
    assert.equal(sessions.find(entry => entry.owner === owner && entry.session_name === name).thread_title, "联调会话");
    assert.ok(sessions.find(entry => entry.session_name === "shared").busy_reasons.length);
    const linked = (await get("/api/worktrees")).worktrees.filter(entry => entry.path === worktree);
    assert.equal(linked.length, 1);
    const [tree] = linked;
    assert.equal(tree.active_task_count, 1);
    assert.equal(tree.binding_count, 2);
    assert.ok(tree.occupants.some(entry => entry.owner_short === "other-ow" && entry.kind === "binding"));
    assert.equal(tree.ahead_commits, 0);
    assert.ok(tree.cleanup_blockers.includes("bindings"));
    assert.deepEqual(new Set(tree.dirty_files.map(entry => entry.path)), new Set(["tracked.txt", "added.txt"]));
    assert.equal((await get("/api/models")).models[0].supported_reasoning_efforts[0].reasoning_effort, "low");
    const list = await get("/api/tasks");
    assert.ok(!list.tasks.some(entry => entry.id === foreignTask));
    assert.equal((await send(server, `/api/tasks/${foreignTask}`)).status, 404);
    const detail = await get(`/api/tasks/${task}`);
    assert.equal(detail.association, "recorded");
    assert.equal(detail.history.turn.terminal, false);
    assert.equal(detail.task.state, "reported");
    assert.deepEqual(new Set(detail.related_tasks.map(entry => entry.id)), new Set([task, shared, marked]));
    assert.equal(detail.reports.length, 1);
    assert.deepEqual(new Set(detail.reports[0].task_ids), new Set([task, shared, marked]));
    assert.equal(detail.reports[0].summary, "已完成测试。");
    assert.equal(detail.history.items.find(entry => entry.type === "userMessage").text, `[AGY Codex task: ${task}]\n\n实际发送`);
    assert.deepEqual(detail.evidence.files.map(entry => entry.path), ["tracked.txt", "added.txt"]);
    assert.equal((await get(`/api/tasks/${marked}`)).association, "marker");
    assert.equal((await get(`/api/tasks/${hidden}`)).association, "unconfirmed");
    assert.deepEqual((await get(`/api/tasks/${draft}`)).drafts, [{ task_id: draft, source: "specification", text: "安全读取的草稿正文。" }]);
    const old = await get(`/api/tasks/${recovered}`);
    assert.equal(old.reports[0].source, "codex");
    assert.equal(old.reports[0].full, "Codex 历史的最终回复。");
    const kept = await get(`/api/tasks/${unavailable}`);
    assert.match(kept.history.error, /Codex 读取历史失败.*控制台终端/);
    assert.equal(kept.reports[0].source, "bridge");
    assert.equal(kept.evidence.commands[0].command, "local retained command");

    const legacyPage = await get(`/api/threads/${fallback}/turns`);
    assert.equal(legacyPage.next_cursor, "older-turns");
    const secondTurnPage = await get(endpoint(`threads/${fallback}/turns`, { cursor: legacyPage.next_cursor }));
    assert.equal(secondTurnPage.turns[0].id, oldTurn);
    const oldItems = await get(`/api/threads/${fallback}/turns/${oldTurn}/items`);
    assert.equal(oldItems.items.at(-1).text, "Codex 历史的最终回复。");
    const legacy = await get(`/api/threads/${readOnlyLegacy}/turns?view=conversation`);
    assert.equal(legacy.title, "归档 CLI 会话");
    assert.equal(legacy.conversations[0].reply.full, "Codex 历史的最终回复。");
    assert.equal(legacy.conversations[0].prompts[0].source, "sent");
    const unavailableHistory = await send(server, `/api/threads/${missingRollout}/turns?view=conversation`);
    assert.equal(unavailableHistory.status, 502);
    assert.match(unavailableHistory.result.error, /历史记录文件已缺失/);
    assert.doesNotMatch(unavailableHistory.result.error, /fixture\.jsonl|stderr|stale_db_path/);

    const reading = await get(endpoint("sessions/conversation", { owner, session_name: name }));
    const exchange = reading.conversations.find(entry => entry.id === `${primary}/${turnId}`);
    assert.deepEqual(exchange.prompts.map(item => item.source), ["sent", "sent"]);
    assert.equal(exchange.linked_count, 3);
    assert.equal(exchange.reply.summary, "已完成测试。");
    assert.deepEqual(exchange.evidence.files.map(item => item.path), ["tracked.txt", "added.txt"]);
    assert.equal(reading.conversations.filter(entry => entry.id === exchange.id).length, 1);
    const library = await get("/api/threads");
    assert.ok(library.directories.includes(worktree));
    assert.ok(library.threads.some(entry => entry.thread_id === fallback));
    assert.ok(!library.threads.some(entry => entry.thread_id === outside));
    const itemsPath = `threads/${primary}/turns/${turnId}/items`;
    const items = await get(`/api/${itemsPath}`);
    assert.deepEqual(items.items.map(entry => entry.id), [task, marked]);
    const nextItems = await get(endpoint(itemsPath, { cursor: items.next_cursor }));
    assert.deepEqual(nextItems.items.map(entry => entry.id), ["cmd", "file"]);
    assert.equal((await send(server, `/api/threads/${outside}/turns`)).status, 404);
    assert.ok(mock.rpc.some(entry => entry.method === "thread/items/list" && entry.params.cursor === "next-items"));
    assert.ok(mock.rpc.every(entry => entry.method !== "thread/resume"));

    const diff = await get(endpoint("diff", { task_id: task, file: "tracked.txt" }));
    assert.equal(diff.basis, "worktree_base");
    assert.match(diff.summary, /tracked\.txt/);
    assert.match(diff.patch, /\+changed in linked checkout/);
    const added = await get(endpoint("diff", { task_id: task, file: "added.txt" }));
    assert.equal(added.basis, "untracked");
    assert.match(added.patch, /\+new file in linked checkout/);
    const worktreeDiff = await get(endpoint("diff", { worktree, file: "tracked.txt" }));
    assert.equal(worktreeDiff.basis, "worktree_base");
    assert.equal(worktreeDiff.patch, diff.patch);
    assert.equal((await send(server, endpoint("diff", { worktree: foreign, file: "private.txt" }))).status, 404);
    assert.equal((await send(server, endpoint("diff", { worktree, file: "unrecorded.txt" }))).status, 403);
    for (const denied of ["../outside/private.txt", join(foreign, "private.txt"), ".git/config", "unrecorded.txt", ":(glob)*"]) {
      assert.equal((await send(server, endpoint("diff", { task_id: task, file: denied }))).status, 403, denied);
    }
    assert.deepEqual(readFileSync(file), original);
  } finally { await server.close(); }
  assert.equal(mock.closed, true);
});

test("console serializes idle writes and rejects CLI reservations, drafts, App tasks and stale snapshots", async () => {
  const file = join(scratch, "write.sqlite");
  const db = core.openDatabase(file);
  const appTask = randomUUID();
  let duringVerify = false;
  const mock = mockReader({ onThreadRead(thread) {
    if (duringVerify && thread === fallback) {
      duringVerify = false;
      addTask(db, { id: appTask, owner: "other-owner", session: "worker", thread: fallback, state: "dispatching" });
    }
  } });
  const server = await startConsole({ workspace, stateDb: file, source: "explicit", defaultMode: "cli" }, mock);
  const snapshot = (thread_id = primary, execution_mode = "app", pending_task_id = null) =>
    ({ thread_id, execution_mode, pending_task_id });
  const write = (method, expected, extra = {}) => send(server, `/api/bindings${method === "PATCH" ? "/mode" : ""}`, {
    method, body: { owner, session_name: name, snapshot: expected, ...extra },
  });
  try {
    core.saveBinding(db, owner, name, primary, null, worktree, savedWorktree(), "app");
    const writerTask = randomUUID();
    addTask(db, { id: writerTask, owner: "other-owner", session: "worker", thread: fallback, state: "reported", writer: 1 });
    const reserved = await write("PUT", snapshot(), { thread_id: fallback });
    assert.equal(reserved.status, 409);
    assert.match(reserved.result.error, /CLI 仍占用/);
    assert.equal(db.prepare("SELECT writer_pid FROM tasks WHERE id = ?").get(writerTask).writer_pid, 1);
    db.prepare("UPDATE tasks SET writer_pid = NULL WHERE id = ?").run(writerTask);

    core.saveBinding(db, owner, name, primary, draft, worktree, savedWorktree(), "app");
    const pending = await write("DELETE", snapshot(primary, "app", draft));
    assert.equal(pending.status, 409);
    assert.match(pending.result.error, /首个任务/);
    core.saveBinding(db, owner, name, primary, null, worktree, savedWorktree(), "app");

    duringVerify = true;
    const appBusy = await write("PUT", snapshot(), { thread_id: fallback });
    assert.equal(appBusy.status, 409);
    assert.match(appBusy.result.error, /任务尚未结束/);
    db.prepare("UPDATE tasks SET state = 'queued' WHERE id = ?").run(appTask);
    assert.equal((await write("PUT", snapshot(), { thread_id: fallback })).status, 409);
    db.prepare("UPDATE tasks SET state = 'running' WHERE id = ?").run(appTask);
    assert.equal((await write("PUT", snapshot(), { thread_id: fallback })).status, 409);
    db.prepare("UPDATE tasks SET state = 'reported' WHERE id = ?").run(appTask);

    const modes = await Promise.all([
      write("PATCH", snapshot(), { execution_mode: "cli" }), write("PATCH", snapshot(), { execution_mode: "cli" }),
    ]);
    assert.deepEqual(modes.map(response => response.status).sort(), [200, 409]);
    assert.match(modes.find(response => response.status === 409).result.error, /刷新/);
    assert.equal((await write("PUT", snapshot(primary, "cli"), { thread_id: `codex://threads/${primary}` })).status, 200);
    assert.equal(core.getBinding(db, owner, name).worktree_base_commit, base);
    assert.equal((await write("DELETE", snapshot(primary, "cli"))).status, 200);
    assert.equal(core.getBinding(db, owner, name), undefined);
    assert.equal(db.prepare("SELECT count(*) AS count FROM tasks").get().count, 2);
    addTask(db, { id: randomUUID(), directory: workspace, thread: primary });
    assert.equal((await write("PUT", snapshot(null, null), { thread_id: fallback })).status, 200);
    assert.equal(core.getBinding(db, owner, name).execution_mode, "cli");
  } finally {
    await server.close();
    db.close();
  }
});

test("console associates an App dispatch from a later user message when the index preview is unrelated", async () => {
  const file = join(scratch, "later-marker.sqlite");
  const db = core.openDatabase(file);
  addTask(db, { id: marked, thread: null, state: "awaiting_send", prompt: "仍保存在桥接库中的草稿" });
  db.close();
  const mock = mockReader();
  const server = await startConsole({ workspace, stateDb: file, source: "explicit", defaultMode: "app" }, mock);
  try {
    const result = await send(server, `/api/tasks/${marked}`);
    assert.equal(result.status, 200);
    assert.equal(result.result.association, "marker");
    assert.equal(result.result.history.thread_id, primary);
    assert.equal(result.result.history.turn.id, turnId);
    assert.deepEqual(result.result.conversation.prompts.map(prompt => prompt.source), ["sent", "sent"]);
    assert.ok(mock.rpc.every(entry => entry.method !== "thread/resume"));
  } finally { await server.close(); }
});

test("console HTTP requires the exact loopback Host, token, same-origin JSON writes and serves no CORS grant", async () => {
  const server = await startConsole({ workspace, stateDb, source: "explicit", defaultMode: "app" }, mockReader());
  try {
    assert.equal(new URL(server.origin).hostname, "127.0.0.1");
    assert.equal((await send(server, "/api/meta", { headers: { Host: "localhost:1" } })).status, 403);
    assert.equal((await send(server, "/api/meta", { auth: false })).status, 401);
    assert.equal((await send(server, "/api/meta", { headers: { "X-Bridge-Token": "invalid" } })).status, 401);
    const cross = await send(server, "/api/bindings", { method: "PUT", headers: { Origin: "https://foreign.example" }, body: {} });
    assert.equal(cross.status, 403);
    assert.equal(cross.headers["access-control-allow-origin"], undefined);
    assert.equal(cross.headers["cache-control"], "no-store");
    const wrongType = await send(server, "/api/bindings/mode", { method: "PATCH", headers: { "Content-Type": "text/plain" }, body: {} });
    assert.equal(wrongType.status, 415);
    const preflight = await send(server, "/api/bindings", { method: "OPTIONS", headers: {
      Origin: "https://foreign.example", "Access-Control-Request-Method": "PUT",
    } });
    assert.equal(preflight.status, 405);
    assert.equal(preflight.headers["access-control-allow-origin"], undefined);
    assert.equal((await send(server, "/api/meta")).status, 200);
    const page = await send(server, "/", { auth: false });
    assert.equal(page.status, 200);
    assert.match(page.headers["content-security-policy"], /frame-ancestors 'none'/);
  } finally { await server.close(); }
});
