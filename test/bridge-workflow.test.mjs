import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { EventEmitter } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import core from "../core.cjs";
import { decodeDraftSpec, encodeDraftSpec, materializeDraftSpec } from "../src/draft-specs.mjs";
import { createLiveProgress, readLiveProgress } from "../src/live-progress.mjs";
import { outcomePrefixLimit, receiptInstruction } from "../src/receipt.mjs";
import {
  ambiguousTaskMatchDetail,
  bindingStatus,
  dismissTask,
  listTasks,
  readWithRetry,
  refreshTask,
} from "../src/task-state.mjs";
import { planWorktree, worktreeOverview } from "../src/worktree.mjs";

const root = core.workspacePath(fileURLToPath(new URL("../", import.meta.url)));
const scratchRoot = core.workspacePath(tmpdir());
let scratch;

before(() => {
  scratch = mkdtempSync(path.join(scratchRoot, "bridge-test-"));
});
after(() => {
  if (!scratch) return;
  assert.equal(path.dirname(scratch), scratchRoot);
  assert.ok(path.basename(scratch).startsWith("bridge-test-"));
  if (process.platform !== "win32") return rmSync(scratch, { recursive: true, force: true });
  execFileSync(
    "pwsh",
    [
      "-NoProfile",
      "-Command",
      "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:BRIDGE_TEST_DIR,'OnlyErrorDialogs','SendToRecycleBin')",
    ],
    { env: { ...process.env, BRIDGE_TEST_DIR: scratch } },
  );
});

const privateDraftUri = "codex://threads/new?path=%2Fworkspace&prompt=private-draft-body";

test("App openers receive one URI and return safe, actionable failure details", async () => {
  for (const [platform, expected] of [
    ["win32", "powershell.exe"],
    ["darwin", "/usr/bin/open"],
    ["linux", "xdg-open"],
  ]) {
    await core.startDesktop(privateDraftUri, {
      platform,
      env: {},
      spawnProcess(command, args, options) {
        assert.equal(command, expected);
        assert.equal(options.stdio, "ignore");
        if (platform === "win32") {
          assert.equal(options.env.AGY_CODEX_BRIDGE_URL, privateDraftUri);
          assert.match(args.at(-1), /Start-Process -FilePath \$env:AGY_CODEX_BRIDGE_URL/);
          assert.ok(!args.join(" ").includes(privateDraftUri));
        } else {
          assert.deepEqual(args, [privateDraftUri]);
        }
        const child = new EventEmitter();
        queueMicrotask(() => child.emit("exit", 0, null));
        return child;
      },
    });
  }
  const failure = (event, args) => () => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit(event, ...args));
    return child;
  };
  const missing = Object.assign(new Error(privateDraftUri), { code: "ENOENT" });
  await assert.rejects(
    core.startDesktop(privateDraftUri, { platform: "linux", env: {}, spawnProcess: failure("error", [missing]) }),
    (error) =>
      /Cannot find xdg-open.*execution_mode: "cli"/.test(error.message) &&
      !error.message.includes("private-draft-body"),
  );
  await assert.rejects(
    core.startDesktop(privateDraftUri, { platform: "linux", env: {}, spawnProcess: failure("exit", [4, null]) }),
    /desktop session.*execution_mode: "cli"/,
  );
  const child = new EventEmitter();
  let unreferenced = false;
  child.unref = () => {
    unreferenced = true;
  };
  await assert.rejects(
    core.startDesktop(privateDraftUri, { platform: "linux", timeout: 5, spawnProcess: () => child }),
    (error) => error.code === "APP_OPEN_UNCONFIRMED" && !error.message.includes("private-draft-body"),
  );
  assert.equal(unreferenced, true);
});

test("child cleanup uses stdin, SIGTERM and SIGKILL without waiting on inherited pipes", async () => {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const signals = [];
  child.kill = (signal) => {
    assert.equal(child.stdin.writableEnded, true);
    signals.push(signal);
    if (signal === "SIGKILL") child.emit("exit", null, signal);
  };
  const lifecycle = core.childLifecycle(child, "linux");
  const cleanup = lifecycle.stop(5);
  assert.equal(lifecycle.stop(5), cleanup);
  assert.equal(await cleanup, true);
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  assert.deepEqual(await lifecycle.closed, { code: null, signal: "SIGKILL" });
  assert.equal(child.stdout.destroyed, true);
  assert.equal(child.stderr.destroyed, true);
});

test("workspace identity accepts real directory aliases and rejects missing paths and files", () => {
  const first = path.join(scratch, "CaseFolder");
  const folded = path.join(scratch, "casefolder");
  const alias = path.join(scratch, "workspace-alias");
  const missing = path.join(scratch, "workspace-missing");
  const file = path.join(scratch, "workspace-file");
  mkdirSync(first);
  const caseSensitive = !existsSync(folded);
  if (caseSensitive) mkdirSync(folded);
  symlinkSync(first, alias, process.platform === "win32" ? "junction" : "dir");
  writeFileSync(file, "file");
  assert.equal(core.sameWorkspace(first, alias), true);
  assert.equal(core.sameWorkspace(first, folded), !caseSensitive);
  assert.equal(core.sameWorkspace(first, missing), false);
  assert.equal(core.sameWorkspace(missing, missing), false);
  assert.equal(core.sameWorkspace(file, file), false);
});

test("packaged MCP rejects invalid and legacy default modes before opening the state file", () => {
  const statePath = path.join(scratch, "invalid-mode.sqlite");
  for (const mode of ["invalid", "desktop", "direct"]) {
    const result = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", "mcp.cjs", scratch, statePath, "unused", mode],
      { cwd: root, encoding: "utf8" },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /\[app\|cli\]/);
    assert.equal(existsSync(statePath), false);
  }
});

function insertTask(db, state, owner = "owner", thread = null) {
  const id = randomUUID();
  db.prepare("INSERT INTO tasks(id, owner, workspace, state, thread_id) VALUES (?, ?, ?, ?, ?)").run(
    id,
    owner,
    root,
    state,
    thread,
  );
  return id;
}

test("migration converts legacy modes, preserves unknown times and tracks task changes", () => {
  const file = path.join(scratch, "legacy.sqlite");
  const old = new DatabaseSync(file);
  old.exec(
    "CREATE TABLE tasks(id TEXT PRIMARY KEY, owner TEXT, workspace TEXT, state TEXT, thread_id TEXT, turn_id TEXT, report TEXT, detail TEXT)",
  );
  const id = insertTask(old, "queued");
  old.close();
  const db = core.openDatabase(file);
  try {
    const [legacy] = listTasks(db, "owner", 10);
    assert.equal(legacy.created_at, null);
    assert.equal(legacy.updated_at, null);
    assert.equal(legacy.execution_mode, "app");
    core.markAccepted(db, id, randomUUID(), randomUUID());
    assert.ok(Date.parse(listTasks(db, "owner", 1)[0].updated_at));
    const next = insertTask(db, "awaiting_send");
    insertTask(db, "running", "other");
    const [recent] = listTasks(db, "owner", 1);
    assert.equal(recent.task_id, next);
    assert.ok(Date.parse(recent.created_at));
    assert.equal(recent.updated_at, recent.created_at);
    assert.deepEqual(
      listTasks(db, "owner", 10).map((t) => t.task_id),
      [next, id],
    );
    db.prepare("UPDATE tasks SET execution_mode = 'desktop', desktop_fallback = 1 WHERE id = ?").run(next);
    db.prepare("UPDATE tasks SET execution_mode = 'direct' WHERE id = ?").run(id);
    core.saveBinding(db, "owner", "default", null, next, root, null, "desktop");
    core.saveBinding(db, "owner", "feature", null, id, root, null, "direct");
  } finally {
    db.close();
  }
  const upgraded = core.openDatabase(file);
  try {
    assert.deepEqual(
      listTasks(upgraded, "owner", 10).map((task) => [task.execution_mode, task.app_fallback]),
      [
        ["app", true],
        ["cli", false],
      ],
    );
    assert.equal(core.getBinding(upgraded, "owner").execution_mode, "app");
    assert.equal(core.getBinding(upgraded, "owner", "feature").execution_mode, "cli");
  } finally {
    upgraded.close();
  }
});

test("MCP startup clears expired receipts without changing task history or bindings", async () => {
  const file = path.join(scratch, "receipt-retention.sqlite");
  const db = core.openDatabase(file);
  const day = 24 * 60 * 60 * 1000;
  const old = new Date(Date.now() - 31 * day).toISOString();
  const recent = new Date(Date.now() - 29 * day).toISOString();
  const cases = [
    ["reported", old, old, true],
    ["failed", old, null, true],
    ["reported", old, recent, false],
    ["reported", null, null, false],
    ...["awaiting_send", "dispatching", "queued", "dispatch_unknown", "running"].map((state) => [
      state,
      old,
      old,
      false,
    ]),
  ];
  const expired = new Set();
  let oldestReported;
  let beforeTasks;
  let beforeBindings;
  try {
    for (const [state, createdAt, updatedAt, shouldExpire] of cases) {
      const id = insertTask(db, state, "owner", randomUUID());
      db.prepare("UPDATE tasks SET report = ?, detail = ?, turn_id = ? WHERE id = ?").run(
        "Complete receipt",
        "Original detail",
        randomUUID(),
        id,
      );
      db.prepare("UPDATE tasks SET created_at = ?, updated_at = ? WHERE id = ?").run(createdAt, updatedAt, id);
      if (shouldExpire) {
        expired.add(id);
        if (state === "reported") oldestReported = id;
      }
    }
    db.prepare("INSERT INTO bindings (owner, thread_id, pending_task_id) VALUES (?, ?, ?)").run(
      "another-owner",
      randomUUID(),
      randomUUID(),
    );
    beforeTasks = db.prepare("SELECT * FROM tasks ORDER BY rowid").all();
    beforeBindings = db.prepare("SELECT * FROM bindings").all();
    // Simulate a database created with the previous trigger, which touched timestamps for every report change.
    db.exec(`
      DROP TRIGGER task_changed;
      CREATE TRIGGER task_changed AFTER UPDATE OF state, detail, turn_id, thread_id, report ON tasks
      WHEN NEW.state IS NOT OLD.state OR NEW.detail IS NOT OLD.detail OR NEW.turn_id IS NOT OLD.turn_id
        OR NEW.thread_id IS NOT OLD.thread_id OR NEW.report IS NOT OLD.report BEGIN
        UPDATE tasks SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = NEW.id;
      END;
    `);
  } finally {
    db.close();
  }

  const client = new Client({ name: "receipt-retention-test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, "mcp.cjs"), ".", file, "unused"],
    cwd: root,
  });
  await client.connect(transport);
  const call = async (name, args) => {
    const response = await client.callTool({
      name,
      arguments: args,
      _meta: { "antigravity.google/root_conversation_id": "owner" },
    });
    assert.ok(!response.isError, JSON.stringify(response.content));
    return JSON.parse(response.content[0].text);
  };
  try {
    const status = await call("status", { task_id: oldestReported, report_mode: "full" });
    assert.equal(status.state, "reported");
    assert.equal(status.has_report, false);
    assert.match(status.report_note, /completed.*30 days/);
    assert.ok((await call("list_tasks", {})).tasks.some((task) => task.task_id === oldestReported));

    const cleaned = new DatabaseSync(file);
    try {
      const tasks = cleaned.prepare("SELECT * FROM tasks ORDER BY rowid").all();
      assert.deepEqual(
        tasks,
        beforeTasks.map((task) => (expired.has(task.id) ? Object.assign(task, { report: null }) : task)),
      );
      assert.deepEqual(cleaned.prepare("SELECT * FROM bindings").all(), beforeBindings);
      const running = tasks.find((task) => task.state === "running");
      core.recordResult(cleaned, running.id, "reported", "New receipt");
      assert.ok(cleaned.prepare("SELECT updated_at FROM tasks WHERE id = ?").get(running.id).updated_at > old);
    } finally {
      cleaned.close();
    }
  } finally {
    await client.close();
  }
});

async function withReportBridge(statePath, run) {
  const client = new Client({ name: "report-file-test", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.join(root, "mcp.cjs"), root, statePath, "unused"],
      cwd: root,
    }),
  );
  try {
    await run(async (method, task) => {
      const reply = await client.callTool({
        name: method,
        arguments: {
          task_id: task.id,
          report_mode: "full",
          ...(method === "status" && { session_name: task.session_name }),
        },
        _meta: { "antigravity.google/root_conversation_id": "owner" },
      });
      assert.ok(!reply.isError, JSON.stringify(reply.content));
      return { result: JSON.parse(reply.content[0].text), bytes: Buffer.byteLength(JSON.stringify(reply)) };
    });
  } finally {
    await client.close();
  }
}

function saveReportFixture(
  db,
  workspace,
  report,
  { id = randomUUID(), session = "default", created = new Date().toISOString() } = {},
) {
  db.prepare(
    `INSERT INTO tasks(id, owner, session_name, workspace, thread_id, turn_id, state, report)
    VALUES (?, 'owner', ?, ?, ?, ?, 'reported', ?)`,
  ).run(id, session, workspace, randomUUID(), randomUUID(), report);
  db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run(created, id);
  return db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
}

function readReportFile(file) {
  const text = readFileSync(file, "utf8");
  assert.ok(text.startsWith("---\n"));
  const end = text.indexOf("\n---\n\n", 4);
  assert.ok(end > 0);
  const metadata = Object.fromEntries(
    text
      .slice(4, end)
      .split("\n")
      .map((line) => {
        const split = line.indexOf(": ");
        return [line.slice(0, split), JSON.parse(line.slice(split + 2))];
      }),
  );
  return { text, metadata, body: text.slice(end + "\n---\n\n".length) };
}

test("full report tools export oversized Markdown with task metadata, exact headings and stable paths", async (t) => {
  const target = path.join(scratch, "export-state");
  mkdirSync(target);
  const statePath = path.join(target, "bridge.sqlite");
  const reportsPath = path.join(target, "reports");
  const firstWorkspace = path.join(scratch, "first", "示例项目");
  const secondWorkspace = path.join(scratch, "second", "示例项目");
  const summary = "验证通过，详细证据见章节。";
  const intro = `AGY_SUMMARY_BEGIN\r\nOutcome: completed\r\n${summary}\r\nAGY_SUMMARY_END\r\n`;
  const report =
    intro +
    "```sh\r\n# 这不是目录\r\n```\r\n" +
    Array.from(
      { length: 24 },
      (_, i) => `${"#".repeat((i % 3) + 1)} 章节 ${i + 1}\r\n${"这一段用来核对中文报告与原始换行。".repeat(11)}\n`,
    ).join("");
  const db = core.openDatabase(statePath);
  const created = "2026-11-28T00:15:00+08:00";
  const id = "01234567-0123-4123-8123-0123456789ab";
  const collidingId = "01234567-0123-4123-8123-1123456789ab";
  const fixture = { id, session: "notes", created };
  const long = saveReportFixture(db, firstWorkspace, report, fixture);
  const otherProject = saveReportFixture(db, secondWorkspace, report, { session: "notes", created });
  const collision = saveReportFixture(db, firstWorkspace, report, { ...fixture, id: collidingId });
  const atBodyLimit = saveReportFixture(db, firstWorkspace, "文".repeat(4_095) + " JS");
  const overBodyLimit = saveReportFixture(db, firstWorkspace, atBodyLimit.report + "x");
  const escaped = saveReportFixture(db, firstWorkspace, intro + '"'.repeat(3_600));
  db.close();

  await withReportBridge(statePath, async (call) => {
    assert.equal(Buffer.byteLength(atBodyLimit.report), 12_288);
    for (const tool of ["watch", "status"]) {
      const { result, bytes } = await call(tool, atBodyLimit);
      assert.equal(result.report_kind, "full");
      assert.equal(result.report, atBodyLimit.report);
      assert.ok(bytes <= 14_336);
    }
    assert.equal(existsSync(reportsPath), false);
    const { result, bytes } = await call("watch", long);
    assert.equal(result.report_kind, "file");
    assert.equal(result.report, summary);
    assert.equal(result.outcome, "completed");
    const file = result.report_file;
    const bucket = path.dirname(file);
    assert.equal(path.dirname(bucket), reportsPath);
    assert.match(path.basename(bucket), /^示例项目-[a-f0-9]{6}$/);
    assert.equal(path.basename(file), "2026-11-27_notes_01234567.md");
    const { text, metadata, body } = readReportFile(file);
    assert.deepEqual(metadata, {
      task_id: id,
      session_name: "notes",
      workspace: firstWorkspace,
      thread_id: long.thread_id,
      turn_id: long.turn_id,
      outcome: "completed",
      created_at: created,
      updated_at: long.updated_at,
    });
    assert.equal(body, report);
    assert.equal(result.report_bytes, Buffer.byteLength(text));
    const lines = text.split(/\r?\n/);
    assert.equal(result.report_lines, lines.length - 1);
    assert.equal(result.report_headings.length, 20);
    for (let i = 0; i < 20; i++) {
      const heading = result.report_headings[i];
      assert.deepEqual(heading, {
        title: `章节 ${i + 1}`,
        level: (i % 3) + 1,
        line: lines.indexOf(`${"#".repeat((i % 3) + 1)} 章节 ${i + 1}`) + 1,
      });
    }
    assert.ok(bytes < 4096);
    t.diagnostic(`report body=${Buffer.byteLength(report)} B, Markdown=${result.report_bytes} B, file MCP=${bytes} B`);

    const before = statSync(file, { bigint: true });
    assert.deepEqual((await call("status", long)).result, result);
    assert.equal(statSync(file, { bigint: true }).mtimeNs, before.mtimeNs);
    const conflictFile = (await call("status", collision)).result.report_file;
    assert.equal(path.basename(conflictFile), `2026-11-27_notes_${collidingId}.md`);
    assert.equal(readReportFile(file).metadata.task_id, id);
    assert.equal(readReportFile(conflictFile).metadata.task_id, collidingId);
    renameSync(file, path.join(target, "manually-removed-export.md"));
    assert.equal((await call("status", long)).result.report_file, file);
    assert.equal(readFileSync(file, "utf8"), text);
    const db = core.openDatabase(statePath);
    db.prepare("UPDATE tasks SET report = ? WHERE id = ?").run(report + "\n追加修订。", long.id);
    db.close();
    assert.equal((await call("status", long)).result.report_file, file);
    assert.equal(readReportFile(file).body, report + "\n追加修订。");
    const otherFile = (await call("status", otherProject)).result.report_file;
    assert.match(path.basename(path.dirname(otherFile)), /^示例项目-[a-f0-9]{6}$/);
    assert.notEqual(path.dirname(otherFile), bucket);
    assert.equal((await call("status", overBodyLimit)).result.report_kind, "file");
    assert.ok(Buffer.byteLength(escaped.report) <= 12_288);
    assert.ok(Buffer.byteLength(JSON.stringify(JSON.stringify(escaped.report))) > 14_336);
    assert.equal((await call("status", escaped)).result.report_kind, "file");
  });
});

test("startup deletes only expired managed Markdown and removes empty project buckets", async (t) => {
  const target = path.join(scratch, "prune-state");
  mkdirSync(target);
  const statePath = path.join(target, "bridge.sqlite");
  const report = `AGY_SUMMARY_BEGIN\nReady.\nAGY_SUMMARY_END\n${"x".repeat(13_000)}`;
  const db = core.openDatabase(statePath);
  const tasks = Object.fromEntries(
    ["old", "fresh", "active", "orphan", "recent-orphan", "linked-bucket"].map((name) => [
      name,
      saveReportFixture(db, path.join(scratch, name), report),
    ]),
  );
  db.close();
  const files = {};
  await withReportBridge(statePath, async (call) => {
    for (const [name, task] of Object.entries(tasks)) files[name] = (await call("status", task)).result.report_file;
  });
  const old = new Date(Date.now() - 31 * 86400000);
  for (const name of ["fresh", "active", "orphan"]) utimesSync(files[name], old, old);
  const other = path.join(path.dirname(files.fresh), "notes.md");
  writeFileSync(other, "User note.");
  utimesSync(other, old, old);
  const matching = path.join(
    path.dirname(files.fresh),
    path.basename(files.fresh).replace(/_[a-f0-9]{8}\.md$/, "_ffeeddcc.md"),
  );
  writeFileSync(matching, "Filename matches but no bridge metadata.");
  utimesSync(matching, old, old);
  const link = path.join(
    path.dirname(files.fresh),
    path.basename(files.fresh).replace(/_[a-f0-9]{8}\.md$/, "_abcdef12.md"),
  );
  try {
    symlinkSync(files.orphan, link, "file");
  } catch (error) {
    if (process.platform !== "win32" || !["EPERM", "EACCES"].includes(error.code)) throw error;
    symlinkSync(path.dirname(files.orphan), link, "junction");
    t.diagnostic(
      "File symlinks require additional Windows privileges here. Verified a junction at a managed filename instead.",
    );
  }
  const external = path.join(scratch, "external-cache");
  const otherBucket = path.dirname(files["linked-bucket"]);
  renameSync(otherBucket, external);
  symlinkSync(external, otherBucket, process.platform === "win32" ? "junction" : "dir");
  const outside = path.join(external, path.basename(files["linked-bucket"]));
  utimesSync(outside, old, old);
  const update = core.openDatabase(statePath);
  update.prepare("UPDATE tasks SET state = 'running' WHERE id = ?").run(tasks.active.id);
  update
    .prepare("UPDATE tasks SET updated_at = ? WHERE id IN (?, ?)")
    .run(old.toISOString(), tasks.old.id, tasks.active.id);
  update
    .prepare("DELETE FROM tasks WHERE id IN (?, ?, ?)")
    .run(tasks.orphan.id, tasks["recent-orphan"].id, tasks["linked-bucket"].id);
  update.close();

  await withReportBridge(statePath, async (call) => {
    assert.equal((await call("status", tasks.old)).result.has_report, false);
    for (const name of ["old", "orphan"]) {
      assert.equal(existsSync(files[name]), false);
      assert.equal(existsSync(path.dirname(files[name])), false);
    }
    for (const file of [files.fresh, files.active, files["recent-orphan"], other, matching, outside])
      assert.ok(existsSync(file), file);
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(lstatSync(otherBucket).isSymbolicLink(), true);
  });
});

test("late history cannot revive a dismissed task or replace a newer pending binding", async () => {
  const db = core.openDatabase(":memory:");
  const thread = randomUUID();
  const turn = randomUUID();
  try {
    const id = insertTask(db, "awaiting_send");
    const get = () => db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
    const stale = get();
    db.prepare("INSERT INTO bindings(owner,pending_task_id) VALUES ('owner',?)").run(id);
    assert.throws(() => dismissTask(db, "other", id), /no such bridge task/);
    dismissTask(db, "owner", id);
    const next = insertTask(db, "awaiting_send");
    db.prepare("UPDATE bindings SET pending_task_id = ? WHERE owner = 'owner'").run(next);
    const prompt = `[AGY Codex task: ${id}]\n\nwork`;
    await refreshTask(
      db,
      {
        async read(method) {
          if (method === "thread/list") return { data: [{ id: thread, preview: prompt }] };
          return {
            data: [
              {
                id: turn,
                status: "completed",
                items: [{ type: "userMessage", content: [{ type: "text", text: prompt }] }],
              },
            ],
          };
        },
      },
      stale,
      new Set(),
    );
    assert.equal(get().state, "cancelled");
    assert.equal(get().turn_id, null);
    assert.equal(db.prepare("SELECT pending_task_id FROM bindings").get().pending_task_id, next);
    for (const state of ["queued", "running", "dispatch_unknown", "dispatching"]) {
      const other = insertTask(db, state);
      dismissTask(db, "owner", other);
      const task = listTasks(db, "owner", 1)[0];
      assert.equal(task.state, "dismissed");
      assert.match(task.detail, /task may still run in Codex App/);
    }
  } finally {
    db.close();
  }
});

test("bounded history pages find a later thread and turn and report ambiguous markers", async () => {
  const db = core.openDatabase(":memory:");
  try {
    const id = insertTask(db, "awaiting_send");
    const get = () => db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
    const marker = `[AGY Codex task: ${id}]\n\nhello`;
    const calls = [];
    await refreshTask(
      db,
      {
        async read(method, { cursor }) {
          calls.push([method, cursor]);
          if (!cursor) return { data: [], nextCursor: "more" };
          if (method === "thread/list") return { data: [{ id: "chat", preview: marker }] };
          return {
            data: [
              {
                id: "turn",
                status: "completed",
                items: [{ type: "userMessage", content: [{ type: "text", text: marker }] }],
              },
            ],
          };
        },
      },
      get(),
      new Set(),
    );
    assert.equal(calls.length, 4);
    assert.equal(get().turn_id, "turn");
    const pending = insertTask(db, "awaiting_send");
    const row = () => db.prepare("SELECT * FROM tasks WHERE id = ?").get(pending);
    await refreshTask(
      db,
      {
        async read(method, { cursor }) {
          assert.equal(method, "thread/list");
          return {
            data: [{ id: cursor ?? "first", preview: `[AGY Codex task: ${pending}]` }],
            nextCursor: cursor ? null : "second",
          };
        },
      },
      row(),
      new Set(),
    );
    assert.equal(row().thread_id, null);
    assert.match(row().detail, /Multiple Codex chats contain the same task marker/);
    let count = 0;
    await refreshTask(
      db,
      {
        async read() {
          return { data: [], nextCursor: String(++count) };
        },
      },
      row(),
      new Set(),
    );
    assert.equal(count, 5);
    const cursors = [];
    await refreshTask(
      db,
      {
        async read(_method, { cursor }) {
          cursors.push(cursor);
          return { data: [], nextCursor: "repeated" };
        },
      },
      row(),
      new Set(),
    );
    assert.deepEqual(cursors, [undefined, "repeated"]);
  } finally {
    db.close();
  }
});

test("binding directory follows current binding and degrades to null on read failure", async () => {
  const db = core.openDatabase(":memory:");
  try {
    core.saveBinding(db, "owner", "default", "second", null, null, null);
    assert.deepEqual(await bindingStatus(db, "owner", async (id) => ({ directory: "workspace/" + id })), {
      bound_thread_id: "second",
      bound_workspace: "workspace/second",
    });
    assert.deepEqual(
      await bindingStatus(db, "owner", async () => {
        throw new Error("offline");
      }),
      { bound_thread_id: "second", bound_workspace: null },
    );
  } finally {
    db.close();
  }
});

test("history reads retry transient failures, stop at three attempts, and retain task ID and last error", async () => {
  const signal = new AbortController().signal;
  let reads = 0;
  const reader = {
    async read() {
      if (++reads < 3) throw new Error("restart");
      return "ok";
    },
  };
  assert.equal(await readWithRetry(reader, "thread/read", {}, "task", signal), "ok");
  assert.equal(reads, 3);
  reads = 0;
  await assert.rejects(
    readWithRetry(
      {
        async read() {
          throw new Error("failure-" + ++reads);
        },
      },
      "thread/list",
      {},
      "test-task",
      signal,
    ),
    /test-task.*thread\/list.*3.*failure-3/,
  );
  assert.equal(reads, 3);
});

test("failed initialize is discarded and next call starts a fresh reader with bounded stderr diagnostics", async () => {
  let starts = 0;
  const reader = new core.CodexReader("unused", {
    spawnProcess(_, __, options) {
      const fail = starts++ === 0;
      const body = fail
        ? 'process.stderr.write("x".repeat(4000)+"TAIL", () => setTimeout(() => console.log(JSON.stringify({id:m.id,error:{message:"init refused"}})),40));'
        : "console.log(JSON.stringify({id:m.id,result:{ok:true}}));";
      return spawn(
        process.execPath,
        [
          "-e",
          'require("node:readline").createInterface({input:process.stdin}).on("line",l=>{const m=JSON.parse(l);if(m.id){' +
            body +
            "}});",
        ],
        options,
      );
    },
  });
  try {
    await assert.rejects(
      reader.read("thread/read", {}),
      (err) => /init refused/.test(err.message) && /TAIL/.test(err.message) && err.message.length < 1200,
    );
    assert.equal(reader.server, null);
    assert.deepEqual(await reader.read("thread/read", {}), { ok: true });
    assert.equal(starts, 2);
  } finally {
    await reader.close();
  }
});

test("packaged MCP summarizes latest tasks across named sessions and releases abandoned writers", async () => {
  const statePath = path.join(scratch, "session-overview.sqlite");
  const exited = spawnSync(process.execPath, ["-e", ""]);
  assert.ifError(exited.error);
  assert.equal(exited.status, 0);
  const db = core.openDatabase(statePath);
  const sessions = Object.fromEntries(
    ["default", "docs", "worker", "idle", "review"].map((name) => [name, randomUUID()]),
  );
  for (const [name, thread] of Object.entries(sessions)) {
    core.saveBinding(db, "owner", name, thread, null, scratch, null, "cli");
  }
  const insert = db.prepare(`
    INSERT INTO tasks (id, owner, session_name, workspace, thread_id, state, execution_mode, desktop_fallback,
      approvals_json, writer_pid, detail, report)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const add = (
    name,
    state,
    { owner = "owner", mode = "cli", fallback = 0, approvals = null, writer = null, detail = null, report = null } = {},
  ) => {
    const id = randomUUID();
    insert.run(
      id,
      owner,
      name,
      scratch,
      sessions[name],
      state,
      mode,
      fallback,
      approvals && JSON.stringify(approvals),
      writer,
      detail,
      report,
    );
    return id;
  };
  const older = add("default", "reported");
  const docs = add("docs", "reported", {
    mode: "app",
    fallback: 1,
    report: `AGY_SUMMARY_BEGIN\n${"核".repeat(180)}\nAGY_SUMMARY_END\nFull report`,
  });
  const approvals = [{ type: "command" }, { type: "user_input" }];
  const pending = add("default", "waiting_approval", {
    approvals,
    writer: process.pid,
    detail: "Waiting for review",
    report: "Ignore this report",
  });
  const abandoned = add("worker", "waiting_user_input", { approvals, writer: exited.pid });
  add("default", "failed", { owner: "other-owner" });

  const readsPath = path.join(scratch, "session-overview-reads.txt");
  writeFileSync(readsPath, "");
  const program = `
    const core = require("./core.cjs");
    const workspace = ${JSON.stringify(scratch)};
    core.CodexReader = class { close() {} async read(method, { threadId }) {
      require("node:fs").appendFileSync(${JSON.stringify(readsPath)}, method + " " + threadId + "\\n");
      if (method !== "thread/read") throw new Error("unexpected history read");
      return { thread: { id: threadId, cwd: workspace } };
    } };
    process.argv = ["node", "mcp", workspace, ${JSON.stringify(statePath)}, "mock-codex"];
    require("./mcp.cjs");
  `;
  const client = new Client({ name: "session-overview-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["-e", program], cwd: root }));
  const invoke = (name, args) =>
    client.callTool({ name, arguments: args, _meta: { "antigravity.google/root_conversation_id": "owner" } });
  const call = async (name, args) => {
    const result = await invoke(name, args);
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent;
  };
  try {
    const specific = await call("status", { task_id: docs, session_name: "docs" });
    assert.equal(specific.bindings, undefined);
    assert.equal(specific.bound_workspace, undefined);
    assert.equal(specific.bound_thread_id, sessions.docs);
    assert.equal(specific.workspace, scratch);
    assert.equal(specific.can_follow_up, true);
    assert.equal(readFileSync(readsPath, "utf8"), "");

    const detailed = await call("status", { task_id: docs, session_name: "docs", include_bindings: true });
    assert.equal(detailed.bindings.length, 5);
    assert.equal(detailed.bound_workspace, scratch);
    assert.equal(readFileSync(readsPath, "utf8"), `thread/read ${sessions.docs}\n`);
    const bySession = await call("status", { session_name: "docs" });
    assert.deepEqual(bySession.bindings, detailed.bindings);
    assert.equal(bySession.task_id, docs);

    const status = await call("status", { session_name: "idle" });
    assert.equal(status.bindings.length, 5);
    const latest = Object.fromEntries(status.bindings.map((binding) => [binding.session_name, binding.latest_task]));
    const stored = db.prepare("SELECT updated_at, writer_pid FROM tasks WHERE id = ?");
    assert.equal(status.state, "no_task");
    assert.equal(latest.idle, null);
    assert.deepEqual(latest.default, {
      task_id: pending,
      state: "waiting_approval",
      updated_at: stored.get(pending).updated_at,
      execution_mode: "cli",
      app_fallback: false,
      pending_approval_count: 2,
      detail: "Waiting for review",
    });
    assert.deepEqual(latest.docs, {
      task_id: docs,
      state: "reported",
      updated_at: stored.get(docs).updated_at,
      execution_mode: "app",
      app_fallback: true,
      pending_approval_count: 0,
      detail: "核".repeat(160),
    });
    assert.equal(latest.worker.state, "dispatch_unknown");
    assert.equal(latest.worker.pending_approval_count, 0);
    assert.equal(stored.get(abandoned).writer_pid, null);

    const all = await call("list_tasks", { all_sessions: true, limit: 3 });
    assert.deepEqual(
      all.tasks.map((task) => task.task_id),
      [abandoned, pending, docs],
    );
    assert.deepEqual(all.bindings, status.bindings);
    const single = await call("list_tasks", {});
    assert.deepEqual(
      single.tasks.map((task) => task.task_id),
      [pending, older],
    );
    const conflicting = await invoke("list_tasks", { all_sessions: true, session_name: "default" });
    assert.equal(conflicting.isError, true);
    assert.match(conflicting.content[0].text, /all_sessions.*cannot be combined with session_name/);
  } finally {
    await client.close();
    db.close();
  }
});

test("packaged MCP lists workspace Codex models and indexed threads with bounded, private output", async (t) => {
  const workspace = path.join(scratch, "discovery workspace");
  mkdirSync(workspace);
  const thread = randomUUID();
  const older = randomUUID();
  const hidden = randomUUID();
  const effortDescription = "Description of the reasoning effort and its tradeoffs. ".repeat(5).trim();
  const tierDescription = "Description of the service tier and when it is available. ".repeat(4).trim();
  const program = `
    const core = require("./core.cjs");
    const assert = require("node:assert/strict");
    const { workspace, thread, older, hidden, otherWorkspace } = ${JSON.stringify({ workspace, thread, older, hidden, otherWorkspace: scratch })};
    let configs = 0;
    core.CodexReader = class {
      constructor(_codex, { cwd }) { assert.equal(cwd, workspace); }
      close() {}
      async read(method, params) {
        if (method === "config/read") {
          assert.deepEqual(params, { cwd: workspace });
          configs++;
          if (configs === 4) return { config: {} };
          if (configs === 5) throw new Error("workspace config unreadable");
          return { config: { model_provider: "project-provider", model: "project-model", model_reasoning_effort: "high" }, origins: {} };
        }
        if (method === "model/list") {
          const expected = configs === 4 ? { limit: 30 } : { modelProvider: "project-provider", limit: 30 };
          if (configs === 3) {
            assert.deepEqual(params, { ...expected, limit: 100, cursor: "model-page" });
            return { data: [], nextCursor: null };
          }
          assert.deepEqual(params, { ...expected, cursor: undefined });
          if (configs === 4) return { data: [], nextCursor: null };
          if (configs === 6) throw new Error("provider catalog unavailable");
          assert.ok(configs === 1 || configs === 2);
          const data = Array.from({ length: 30 }, (_, index) => ({
            id: "id-" + index, model: "project-model-" + index, displayName: "Project Model " + index, isDefault: index === 0,
            inputModalities: ["text", "image"], defaultReasoningEffort: "medium", upgrade: "omitted",
            supportedReasoningEfforts: ["low", "medium", "high", "xhigh"].map(reasoningEffort => ({
              reasoningEffort, description: ${JSON.stringify(effortDescription)},
            })),
            defaultServiceTier: "priority",
            serviceTiers: [{ id: "priority", name: "Priority", description: ${JSON.stringify(tierDescription)} }],
          }));
          return { data, nextCursor: "model-page" };
        }
        assert.equal(method, "thread/list");
        const expected = { cwd: workspace, archived: false, sortKey: "updated_at", sortDirection: "desc",
          sourceKinds: ["cli", "vscode", "exec", "appServer", "unknown"], modelProviders: [], useStateDbOnly: true };
        if (params.cursor === "no-index") {
          assert.deepEqual(params, { ...expected, limit: 10, cursor: "no-index" });
          throw new Error("state DB unavailable for filtered thread listing");
        }
        if (params.cursor === "thread-page") {
          assert.deepEqual(params, { ...expected, limit: 30, cursor: "thread-page" });
          return { nextCursor: null, data: [{ id: older, cwd: workspace, name: null, updatedAt: 1699999999, source: "exec" }] };
        }
        assert.deepEqual(params, { ...expected, limit: 10, cursor: undefined });
        return { nextCursor: "thread-page", data: [
          { id: thread, cwd: workspace, name: " Title\\r\\n " + "文".repeat(140), updatedAt: 1700000000,
            source: { custom: "private origin" }, preview: "private prompt", path: "private rollout", gitInfo: { sha: "private git" } },
          { id: hidden, cwd: otherWorkspace, preview: "out of scope" },
        ] };
      }
    };
    process.argv = ["node", "mcp", workspace, ":memory:", "unused"];
    require("./mcp.cjs");
  `;
  const client = new Client({ name: "discovery-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["-e", program], cwd: root }));
  const invoke = (name, args = {}) => client.callTool({ name, arguments: args });
  const call = async (name, args) => {
    const result = await invoke(name, args);
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent;
  };
  const expectError = async (name, args, pattern) => {
    const result = await invoke(name, args);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, pattern);
  };
  const models = "list_codex_models";
  const threads = "list_codex_threads";
  try {
    const tools = (await client.listTools()).tools;
    for (const name of [models, threads]) {
      assert.deepEqual(tools.find((tool) => tool.name === name)?.annotations, {
        readOnlyHint: true,
        openWorldHint: false,
      });
    }
    const configured = { model_provider: "project-provider", model: "project-model", reasoning_effort: "high" };
    const compact = await invoke(models);
    const full = await invoke(models, { detail: "full" });
    const efforts = ["low", "medium", "high", "xhigh"];
    const expectedModels = Array.from({ length: 30 }, (_, index) => ({
      id: "id-" + index,
      model: "project-model-" + index,
      display_name: "Project Model " + index,
      is_default: index === 0,
      input_modalities: ["text", "image"],
      default_reasoning_effort: "medium",
      supported_reasoning_efforts: efforts,
      default_service_tier: "priority",
      service_tiers: ["Priority"],
    }));
    assert.deepEqual(compact.structuredContent, {
      workspace,
      configured,
      next_cursor: "model-page",
      models: expectedModels,
    });
    assert.deepEqual(full.structuredContent, {
      workspace,
      configured,
      next_cursor: "model-page",
      models: expectedModels.map((model) => ({
        ...model,
        supported_reasoning_efforts: efforts.map((reasoning_effort) => ({
          reasoning_effort,
          description: effortDescription,
        })),
        service_tiers: [{ id: "priority", name: "Priority", description: tierDescription }],
      })),
    });
    const compactBytes = Buffer.byteLength(JSON.stringify(compact));
    const fullBytes = Buffer.byteLength(JSON.stringify(full));
    assert.ok(compactBytes < fullBytes / 4);
    t.diagnostic(`30 models, MCP result bytes: compact=${compactBytes}, full=${fullBytes}`);
    assert.deepEqual(await call(models, { limit: 100, cursor: "model-page", detail: "full" }), {
      workspace,
      configured,
      models: [],
      next_cursor: null,
    });
    assert.deepEqual((await call(models)).configured, { model_provider: null, model: null, reasoning_effort: null });
    await expectError(models, {}, /config\/read.*workspace config unreadable/);
    await expectError(models, {}, /model\/list.*provider catalog unavailable/);
    await expectError(models, { limit: 101 }, /limit/);

    assert.deepEqual(await call(threads), {
      workspace,
      next_cursor: "thread-page",
      threads: [
        {
          thread_id: thread,
          name: "Title " + "文".repeat(113) + "…",
          updated_at: "2023-11-14T22:13:20.000Z",
          source: "custom",
          thread_url: `codex://threads/${thread}`,
        },
      ],
    });
    assert.deepEqual(await call(threads, { limit: 30, cursor: "thread-page" }), {
      workspace,
      next_cursor: null,
      threads: [
        {
          thread_id: older,
          name: null,
          updated_at: "2023-11-14T22:13:19.000Z",
          source: "exec",
          thread_url: `codex://threads/${older}`,
        },
      ],
    });
    await expectError(threads, { cwd: scratch }, /cwd/);
    await expectError(threads, { limit: 31 }, /limit/);
    await expectError(threads, { cursor: "no-index" }, /Codex state index.*state DB unavailable/);
  } finally {
    await client.close();
  }
});

test("MCP ordinary submit rejects a binding mode change during the Codex lookup", async () => {
  const statePath = path.join(scratch, "submit-mode-race.sqlite");
  const threadId = randomUUID();
  const db = core.openDatabase(statePath);
  core.saveBinding(db, "owner", "default", threadId, null, scratch, null, "app");
  const program = `
    const core = require("./core.cjs");
    const { DatabaseSync } = require("node:sqlite");
    const { statePath, threadId, workspace } = ${JSON.stringify({ statePath, threadId, workspace: scratch })};
    core.CodexReader = class {
      close() {}
      async read(method, params) {
        if (method !== "thread/read" || params.threadId !== threadId) throw new Error("unexpected lookup");
        const connection = new DatabaseSync(statePath);
        connection.prepare("UPDATE bindings SET execution_mode = 'cli' WHERE owner = 'owner'").run();
        connection.close();
        return { thread: { id: threadId, cwd: workspace } };
      }
    };
    core.queueTask = async () => { throw new Error("queue must not be called"); };
    process.argv = ["node", "mcp", workspace, statePath, "unused"];
    require("./mcp.cjs");
  `;
  const client = new Client({ name: "mode-race-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["-e", program], cwd: root }));
    for (const args of [{}, { execution_mode: "app" }]) {
      db.prepare("UPDATE bindings SET execution_mode = 'app' WHERE owner = 'owner'").run();
      const result = await client.callTool({
        name: "submit",
        arguments: { prompt: "Do not dispatch a stale mode", ...args },
        _meta: { "antigravity.google/root_conversation_id": "owner" },
      });
      assert.equal(result.isError, true, JSON.stringify(result));
      assert.match(result.content[0].text, /execution mode changed before dispatch/);
      assert.equal(db.prepare("SELECT count(*) AS count FROM tasks").get().count, 0);
      assert.equal(core.getBinding(db, "owner").execution_mode, "cli");
    }
  } finally {
    await client.close();
    db.close();
  }
});

test("MCP submit, resume, list, dismiss and watch use the original draft without another dispatch", async () => {
  const program = `
    const core = require("./core.cjs");
    const { EventEmitter } = require("node:events");
    const startDesktop = core.startDesktop;
    const seen = new Map();
    core.startDesktop = async uri => {
      const msg = new URL(uri).searchParams.get("prompt");
      const id = core.taskMarker.exec(msg)[1];
      if (msg.includes("original") && !msg.includes("AGY_SUMMARY_BEGIN")) throw new Error("missing receipt instruction");
      if (uri.length > 20_000) throw new Error("oversized draft");
      if (seen.has(id) && seen.get(id) !== uri) throw new Error("different draft");
      if (msg.includes("missing opener") || (msg.includes("slow opener") && !seen.has(id))) {
        seen.set(id, uri);
        return startDesktop(uri, { platform: "linux", env: {}, timeout: 5, spawnProcess() {
          const opener = new EventEmitter();
          opener.unref = () => {};
          if (msg.includes("missing opener")) {
            queueMicrotask(() => opener.emit("error", Object.assign(new Error(uri), { code: "ENOENT" })));
          }
          return opener;
        } });
      }
      seen.set(id, uri);
    };
    let polls = 0;
    core.CodexReader = class { close() {} async read() {
      if (polls++ === 0) throw new Error("temporary restart");
      return {data:[]};
    } };
    process.argv = ["node","mcp",process.cwd(),":memory:","unused"];
    require("./mcp.cjs");
  `;
  const client = new Client({ name: "bridge-test", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: ["-e", program], cwd: root });
  await client.connect(transport);
  const invoke = (name, args) =>
    client.callTool({ name, arguments: args, _meta: { "antigravity.google/root_conversation_id": "owner" } });
  const call = async (name, args) => {
    const response = await invoke(name, args);
    assert.ok(!response.isError, JSON.stringify(response.content));
    return response.structuredContent ?? JSON.parse(response.content[0].text);
  };
  try {
    assert.equal((await call("status", {})).execution_mode, "app");
    for (const mode of ["desktop", "direct"]) {
      const rejected = await invoke("submit", { prompt: "Legacy mode", execution_mode: mode });
      assert.equal(rejected.isError, true);
      assert.match(rejected.content[0].text, /execution_mode/);
    }
    for (const overrides of [{ sandbox: "read-only" }, { approval_policy: "never" }]) {
      const rejected = await invoke("submit", { prompt: "App override", ...overrides });
      assert.equal(rejected.isError, true);
      assert.match(rejected.content[0].text, /execution_mode: "cli"/);
    }
    const draft = await call("submit", { prompt: "original" });
    assert.equal(draft.execution_mode, "app");
    assert.equal(draft.state, "awaiting_send");
    const args = { task_id: draft.task_id };
    const blocked = await call("submit", { prompt: "other" });
    assert.equal(blocked.new_task_dispatched, false);
    assert.equal(blocked.task_id, draft.task_id);
    assert.match(blocked.detail, /No new task was dispatched/);
    const resumed = await call("resume_draft", args);
    assert.equal(resumed.task_id, draft.task_id);
    assert.equal(resumed.state, "awaiting_send");
    assert.equal((await call("list_tasks", {})).tasks.length, 1);
    const waiting = call("watch", args);
    assert.equal((await call("dismiss", args)).state, "cancelled");
    assert.equal((await waiting).state, "cancelled");
    const next = await call("submit", { prompt: "next" });
    assert.notEqual(next.task_id, draft.task_id);
    assert.equal((await call("status", { ...args, include_bindings: true })).bound_workspace, null);
    const nearLimit = await call("submit", { prompt: "规".repeat(2100), new_chat: true });
    assert.equal(nearLimit.execution_mode, "app");
    assert.equal(nearLimit.state, "awaiting_send");

    const failed = await call("submit", { prompt: "missing opener", new_chat: true });
    assert.equal(failed.state, "dispatch_failed");
    assert.equal(failed.new_task_dispatched, false);
    assert.match(failed.detail, /Cannot find xdg-open.*execution_mode: "cli"/);
    assert.doesNotMatch(failed.detail, /missing opener/);
    assert.equal((await call("list_tasks", {})).bindings[0].pending_task_id, nearLimit.task_id);

    const slow = await call("submit", { prompt: "slow opener", new_chat: true });
    assert.equal(slow.state, "dispatch_unknown");
    assert.match(slow.detail, /timed out.*original draft/);
    assert.equal((await call("submit", { prompt: "try again" })).task_id, slow.task_id);
    const recovered = await call("resume_draft", { task_id: slow.task_id });
    assert.equal(recovered.task_id, slow.task_id);
    assert.equal(recovered.state, "awaiting_send");
  } finally {
    await client.close();
  }
});

test(
  "App draft watches time out before Send and continue through execution after Send",
  { timeout: 20_000 },
  async () => {
    const stateRoot = path.join(scratch, "draft-watch");
    mkdirSync(stateRoot);
    const statePath = path.join(stateRoot, "bridge.sqlite");
    const sentPath = path.join(stateRoot, "sent");
    const draftThread = randomUUID();
    const queuedThread = randomUUID();
    const db = core.openDatabase(statePath);
    try {
      core.saveBinding(db, "owner", "queued", queuedThread, null, stateRoot, null, "app");
    } finally {
      db.close();
    }

    function fixture(require) {
      const { existsSync } = require("node:fs");
      const { setTimeout: delay } = require("node:timers/promises");
      const core = require("./core.cjs");
      const { stateRoot, statePath, sentPath, draftThread, queuedThread } = JSON.parse(process.argv[1]);
      const prompts = new Map();
      const polled = new Set();
      core.startDesktop = async (uri) => prompts.set(draftThread, new URL(uri).searchParams.get("prompt"));
      core.queueTask = async (_codex, _cwd, threadId, message) => prompts.set(threadId, message);
      core.CodexReader = class {
        async close() {}
        async read(method, params) {
          if (method === "thread/read") return { thread: { id: params.threadId, cwd: stateRoot } };
          if (method === "thread/list") {
            if (!existsSync(sentPath)) {
              await delay(3000);
              return { data: [] };
            }
            return { data: [{ id: draftThread, preview: prompts.get(draftThread) }] };
          }
          if (method !== "thread/turns/list") throw new Error("Unexpected history request " + method);
          const { threadId, itemsView } = params;
          const firstPoll = !polled.has(threadId);
          if (itemsView === "full") polled.add(threadId);
          if (firstPoll && threadId === queuedThread) return { data: [] };
          const items = [{ type: "userMessage", content: [{ type: "text", text: prompts.get(threadId) }] }];
          if (!firstPoll) items.push({ type: "agentMessage", phase: "final_answer", text: "Finished " + threadId });
          return {
            data: [
              {
                id: threadId + "-turn",
                status: firstPoll ? "inProgress" : "completed",
                items,
                ...(!firstPoll && { completedAt: 123 }),
              },
            ],
          };
        }
      };
      process.env.AGY_BRIDGE_DRAFT_WATCH_MS = "200";
      process.argv = ["node", "mcp", stateRoot, statePath, "unused"];
      require("./mcp.cjs");
    }

    const client = new Client({ name: "draft-watch-test", version: "1" });
    const args = JSON.stringify({ stateRoot, statePath, sentPath, draftThread, queuedThread });
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: ["-e", `(${fixture})(require)`, args], cwd: root }),
    );
    const call = async (name, args) => {
      const result = await client.callTool({
        name,
        arguments: args,
        _meta: { "antigravity.google/root_conversation_id": "owner" },
      });
      assert.ok(!result.isError, JSON.stringify(result.content));
      return result.structuredContent ?? JSON.parse(result.content[0].text);
    };
    try {
      const draft = await call("submit", { prompt: "Send this draft" });
      assert.equal(draft.state, "awaiting_send");
      const draftArgs = { task_id: draft.task_id };
      const started = performance.now();
      const unsent = await call("watch", draftArgs);
      assert.equal(unsent.state, "awaiting_send");
      assert.equal(unsent.watch_state, "awaiting_send");
      assert.equal(unsent.thread_id, null);
      assert.match(unsent.detail, /click Send/);
      assert.ok(performance.now() - started < 2000, "The draft watch should finish before the slow history request.");

      const queued = await call("submit", { prompt: "Watch a queued task", session_name: "queued" });
      assert.equal(queued.state, "queued");
      writeFileSync(sentPath, "");
      const [sent, finishedQueue] = await Promise.all([
        call("watch", draftArgs),
        call("watch", { task_id: queued.task_id }),
      ]);
      for (const [result, threadId] of [
        [sent, draftThread],
        [finishedQueue, queuedThread],
      ]) {
        assert.equal(result.state, "reported");
        assert.equal(result.thread_id, threadId);
        assert.equal(result.report, "Finished " + threadId);
        assert.equal(result.watch_state, undefined);
      }
    } finally {
      await client.close();
    }
  },
);

test("App draft specs preserve full text, resume the same path and recover history by marker", async (t) => {
  const stateRoot = path.join(scratch, "draft spec state");
  const statePath = path.join(stateRoot, "bridge.sqlite");
  const workspace = path.join(scratch, "项目 草稿");
  const opensPath = path.join(stateRoot, "opens.jsonl");
  const historyPath = path.join(stateRoot, "sent.json");
  mkdirSync(stateRoot);
  mkdirSync(workspace);
  const git = (...args) =>
    execFileSync("git", ["-c", `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`, ...args], {
      cwd: workspace,
      stdio: ["ignore", "pipe", "pipe"],
    });
  git("init", "--template=", "-b", "main");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "--allow-empty",
    "-m",
    "fixture",
  );

  const body = "审核项目启动流程。核对验证结果。\n\n" + "规".repeat(2300) + "\r\n核对末尾。";
  const program = `
    const core = require("./core.cjs");
    const fs = require("node:fs");
    const path = require("node:path");
    const statePath = ${JSON.stringify(statePath)};
    const opens = ${JSON.stringify(opensPath)};
    const history = ${JSON.stringify(historyPath)};
    let reportedUnknown = false;
    core.startDesktop = async uri => {
      const url = new URL(uri);
      const workspace = url.searchParams.get("path");
      const prompt = url.searchParams.get("prompt");
      const spec = prompt.split("\\n").find(line => line.includes("draft-specs") && line.endsWith(".md"));
      const inWorktree = spec && prompt.includes("审核项目启动流程。");
      if (inWorktree && !fs.readFileSync(spec, "utf8").endsWith(${JSON.stringify(body)})) throw new Error("incomplete draft spec");
      if (inWorktree && !fs.statSync(path.join(workspace, ".git")).isFile()) throw new Error("worktree not ready");
      fs.appendFileSync(opens, JSON.stringify({ uri, workspace, prompt }) + "\\n");
      if (inWorktree && !reportedUnknown) {
        reportedUnknown = true;
        throw Object.assign(new Error("opener not confirmed"), { code: "APP_OPEN_UNCONFIRMED" });
      }
    };
    core.CodexReader = class { close() {} async read(method, params) {
      if (!fs.existsSync(history)) return { data: [] };
      const { id, workspace, prompt } = JSON.parse(fs.readFileSync(history, "utf8"));
      if (method === "thread/list" && params.cwd === workspace) return { data: [{ id, preview: prompt }] };
      if (method === "thread/turns/list" && params.threadId === id && params.itemsView === "full") return { data: [{
        id: "finished-turn", status: "completed", completedAt: 123, items: [
          { type: "userMessage", content: [{ type: "text", text: prompt }] },
          { type: "agentMessage", phase: "final_answer", text: "Spec accepted." },
        ],
      }] };
      throw new Error("unexpected history read");
    } };
    process.argv = ["node", "mcp", ${JSON.stringify(workspace)}, statePath, "unused"];
    require("./mcp.cjs");
  `;
  const client = new Client({ name: "draft-spec-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["-e", program], cwd: root }));
  const invoke = (name, args) =>
    client.callTool({ name, arguments: args, _meta: { "antigravity.google/root_conversation_id": "owner" } });
  const call = async (name, args) => {
    const result = await invoke(name, args);
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  };
  const opened = () =>
    readFileSync(opensPath, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
  const compose = (id, text) => `[AGY Codex task: ${id}]\n\n${text}${receiptInstruction}`;
  const makeUri = (directory, prompt) => "codex://threads/new?" + new URLSearchParams({ path: directory, prompt });
  const tag = randomUUID();
  try {
    const canonicalWorkspace = core.workspacePath(workspace);
    const chinese = "规".repeat(2000);
    const inline = chinese + "x".repeat(20_000 - makeUri(canonicalWorkspace, compose(tag, chinese)).length);
    const short = await call("submit", { prompt: inline });
    assert.equal(short.state, "awaiting_send");
    assert.equal(short.draft_spec_file, undefined);
    assert.equal(opened()[0].uri.length, 20_000);
    assert.equal(opened()[0].prompt, compose(short.task_id, inline));
    assert.equal(existsSync(path.join(stateRoot, "draft-specs")), false);

    const session_name = "isolated";
    const draft = await call("submit", { prompt: body, session_name, worktree: true });
    assert.equal(draft.state, "dispatch_unknown");
    const file = draft.draft_spec_file;
    const first = opened().at(-1);
    const rawLength = makeUri(first.workspace, compose(draft.task_id, body)).length;
    assert.ok(rawLength > 20_000 && first.uri.length <= 20_000);
    assert.equal(first.workspace, draft.worktree.path);
    assert.match(
      first.prompt,
      new RegExp(`^\\[AGY Codex task: ${draft.task_id}\\]\\n\\n审核项目启动流程。 核对验证结果。`),
    );
    assert.ok(
      first.prompt.includes(`\n\nRead the full specification file below and follow its instructions.\n${file}`),
    );
    assert.ok(first.prompt.endsWith(receiptInstruction));
    assert.equal(path.dirname(path.dirname(file)), path.join(stateRoot, "draft-specs"));
    assert.match(path.basename(path.dirname(file)), /^项目 草稿-agy-isolated-[a-f0-9]{1,8}-[a-f0-9]{6}$/);
    const date = new Date(draft.created_at).toISOString().slice(0, 10);
    assert.equal(path.basename(file), `${date}_${session_name}_${draft.task_id.slice(0, 8)}.md`);
    const spec = readReportFile(file);
    assert.deepEqual(spec.metadata, {
      task_id: draft.task_id,
      session_name,
      workspace: first.workspace,
      created_at: draft.created_at,
    });
    assert.equal(spec.body, body);
    t.diagnostic(
      `Chinese draft URL ${rawLength} -> ${first.uri.length} characters; boundary inline URL=${opened()[0].uri.length}`,
    );

    const args = { task_id: draft.task_id, session_name };
    const before = statSync(file, { bigint: true });
    const resumed = await call("resume_draft", args);
    assert.equal(resumed.state, "awaiting_send");
    assert.equal(resumed.draft_spec_file, file);
    assert.deepEqual(opened().at(-1), first);
    assert.equal(statSync(file, { bigint: true }).mtimeNs, before.mtimeNs);
    renameSync(file, path.join(stateRoot, "first-spec.md"));
    assert.equal((await call("resume_draft", args)).draft_spec_file, file);
    assert.equal(readFileSync(file, "utf8"), spec.text);

    renameSync(file, path.join(stateRoot, "rebuilt-spec.md"));
    writeFileSync(file, "unrelated content");
    const openedBefore = opened().length;
    const refused = await invoke("resume_draft", args);
    assert.ok(refused.isError);
    assert.match(refused.content[0].text, /conflicting file/);
    assert.equal(readFileSync(file, "utf8"), "unrelated content");
    assert.equal(opened().length, openedBefore);
    renameSync(file, path.join(stateRoot, "conflicting-spec.md"));
    renameSync(path.join(stateRoot, "rebuilt-spec.md"), file);

    const state = new DatabaseSync(statePath);
    try {
      const setDetail = state.prepare("UPDATE tasks SET detail = ? WHERE id = ?");
      for (const detail of [
        ambiguousTaskMatchDetail,
        "多条 Codex 会话包含同一任务标记，无法唯一匹配。请核对会话后绑定。",
      ]) {
        setDetail.run(detail, draft.task_id);
        const ambiguous = await invoke("resume_draft", args);
        assert.ok(ambiguous.isError);
        assert.match(ambiguous.content[0].text, /Multiple Codex chats contain the same task marker/);
        assert.equal(opened().length, openedBefore);
      }
      setDetail.run(null, draft.task_id);
    } finally {
      state.close();
    }

    const over = await call("submit", { prompt: inline + "x", session_name: "over-boundary" });
    assert.equal(over.state, "awaiting_send");
    assert.ok(over.draft_spec_file);
    assert.equal(readReportFile(over.draft_spec_file).body, inline + "x");
    assert.ok(opened().at(-1).prompt.endsWith(receiptInstruction));

    const threadId = randomUUID();
    writeFileSync(historyPath, JSON.stringify({ ...first, id: threadId }));
    const accepted = await call("status", { ...args, report_mode: "full" });
    assert.equal(accepted.state, "reported");
    assert.equal(accepted.thread_id, threadId);
    assert.equal(accepted.turn_id, "finished-turn");
    assert.equal(accepted.report, "Spec accepted.");
    assert.equal(existsSync(file), true);
  } finally {
    await client.close();
  }
});

test("startup prunes only old confirmed draft specs and preserves reserved collision paths", async () => {
  const stateRoot = path.join(scratch, "prune-draft-specs");
  const statePath = path.join(stateRoot, "bridge.sqlite");
  mkdirSync(stateRoot);
  const db = core.openDatabase(statePath);
  const body = "保留正文。" + "规".repeat(2000);
  const old = new Date(Date.now() - 31 * 86400000);
  const uri = (workspace, prompt) => "codex://threads/new?" + new URLSearchParams({ path: workspace, prompt });
  const get = (id) => db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
  const prepare = (id, owner, workspace, session) => {
    db.prepare(
      `INSERT INTO tasks (id, owner, workspace, session_name, state, draft_prompt)
      VALUES (?, ?, ?, ?, 'awaiting_send', ?)`,
    ).run(id, owner, workspace, session, encodeDraftSpec(body));
    db.prepare("UPDATE tasks SET created_at = ?, updated_at = ? WHERE id = ?").run(
      old.toISOString(),
      old.toISOString(),
      id,
    );
    core.saveBinding(db, owner, session, null, id, workspace, null);
    return publish(id).draft_spec_file;
  };
  function publish(id) {
    const task = get(id);
    return materializeDraftSpec(db, stateRoot, task, decodeDraftSpec(task.draft_prompt), uri);
  }
  const states = [
    ["reported", "reported", true],
    ["no-report", "no_report", true],
    ["failed", "failed", true],
    ["interrupted", "interrupted", true],
    ["awaiting", "awaiting_send"],
    ["unknown", "dispatch_unknown"],
    ["dismissed", "dismissed"],
    ["running", "running"],
    ["dispatching", "dispatching"],
    ["recent", "reported"],
    ["writer", "reported"],
    ["orphan", null],
    ["linked", null],
    ["metadata-mismatch", "reported"],
  ];
  const fixtures = new Map();
  try {
    const first = "01234567-0123-4123-8123-0123456789ab";
    const second = "01234567-0123-4123-8123-1123456789ab";
    const workspace = path.join(scratch, "same project");
    const shortPath = prepare(first, "first", workspace, "default");
    assert.match(path.basename(shortPath), /_01234567\.md$/);
    renameSync(shortPath, path.join(stateRoot, "first.md"));
    const fullPath = prepare(second, "second", workspace, "default");
    assert.ok(fullPath.endsWith(`_${second}.md`));
    renameSync(fullPath, path.join(stateRoot, "second.md"));
    assert.equal(publish(second).draft_spec_file, fullPath);
    assert.equal(publish(first).draft_spec_file, shortPath);
    assert.equal(readReportFile(fullPath).metadata.task_id, second);

    for (const [name, state, expired] of states) {
      const id = randomUUID();
      const file = prepare(id, "owner", path.join(scratch, name), name);
      utimesSync(file, old, old);
      if (!state) db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
      else {
        db.prepare("UPDATE tasks SET state = ?, writer_pid = ? WHERE id = ?").run(
          state,
          name === "writer" ? process.pid : null,
          id,
        );
        if (name !== "recent") db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(old.toISOString(), id);
      }
      if (name === "metadata-mismatch") {
        // Preserve the generated filename and UTC date but alter the identity timestamp.
        const changed = new Date(old.getTime() - 1).toISOString();
        writeFileSync(file, readFileSync(file, "utf8").replace(old.toISOString(), changed));
      }
      fixtures.set(name, { file, expired });
    }
  } finally {
    db.close();
  }

  const recentDirectory = path.dirname(fixtures.get("recent").file);
  const note = path.join(recentDirectory, "user-note.md");
  writeFileSync(note, "keep me");
  const link = path.join(
    recentDirectory,
    path.basename(fixtures.get("recent").file).replace(/_[a-f0-9]{8}\.md$/, "_abcdef12.md"),
  );
  symlinkSync(path.dirname(fixtures.get("orphan").file), link, process.platform === "win32" ? "junction" : "dir");
  const linked = fixtures.get("linked");
  const linkedBucket = path.dirname(linked.file);
  const external = path.join(scratch, "external-draft-specs");
  renameSync(linkedBucket, external);
  symlinkSync(external, linkedBucket, process.platform === "win32" ? "junction" : "dir");
  utimesSync(note, old, old);

  await withReportBridge(statePath, async () => {
    for (const [name, { file, expired }] of fixtures) {
      assert.equal(existsSync(file), !expired, name);
      if (expired) assert.equal(existsSync(path.dirname(file)), false, name);
    }
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(lstatSync(linkedBucket).isSymbolicLink(), true);
    assert.ok(existsSync(path.join(external, path.basename(linked.file))));
    assert.equal(readFileSync(note, "utf8"), "keep me");
  });
});

test("MCP submit keeps CLI bindings and handles unreadable or occupied chats", async () => {
  const statePath = path.join(scratch, "submit-modes.sqlite");
  const threads = { active: randomUUID(), recoverable: randomUUID(), missing: randomUUID(), locked: randomUUID() };
  const db = core.openDatabase(statePath);
  for (const session of ["recoverable", "missing", "locked"]) {
    core.saveBinding(db, "owner", session, threads[session], null, scratch, null, session === "locked" ? "cli" : "app");
  }
  db.close();
  const codex = `
    const threads = ${JSON.stringify(threads)};
    const send = value => console.log(JSON.stringify(value));
    let heldTurn;
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialized") return;
      if (method === "initialize") return send({ id, result: {} });
      if (method === "thread/start" || method === "thread/resume") {
        const expectedMxc = process.platform === "win32" && ["read-only", "workspace-write"].includes(params.sandbox);
        if (process.argv.includes('windows.sandbox="mxc"') !== expectedMxc) throw new Error("unexpected MXC override");
      }
      if (method === "thread/start") return send({ id, result: { thread: { id: threads.active } } });
      if (method === "thread/resume") {
        const threadId = params.threadId;
        if (threadId === threads.locked || threadId === threads.missing) {
          const message = threadId === threads.locked ? "thread already has an active writer" : "no rollout found for thread id " + threadId;
          if (threadId === threads.missing) {
            process.stderr.write("x".repeat(5000) + "\\nTAIL sandbox setup failed\\n", () =>
              setTimeout(() => send({ id, error: { code: -32600, message } }), 30));
            return;
          }
          return send({ id, error: { code: -32600, message } });
        }
        return send({ id, result: { thread: { id: threadId } } });
      }
      if (method === "turn/interrupt" && params.turnId === heldTurn?.id) {
        send({ id, result: {} });
        send({ method: "turn/completed", params: { threadId: params.threadId, turn: { ...heldTurn, status: "interrupted" } } });
        return;
      }
      if (method !== "turn/start") throw new Error("unexpected RPC " + method);
      const turn = { id: require("node:crypto").randomUUID(), status: "completed" };
      send({ method: "turn/started", params: { threadId: params.threadId, turn } });
      send({ id, result: { turn } });
      if (params.input[0].text.includes("hold for shutdown")) { heldTurn = turn; return; }
      send({ method: "turn/completed", params: { threadId: params.threadId, turn } });
    });
  `;
  const program = `
    const childProcess = require("node:child_process");
    const { spawn } = childProcess;
    childProcess.spawn = (exe, args, options) => {
      if (exe !== "mock-codex" || args[0] !== "app-server") throw new Error("unexpected process");
      return spawn(process.execPath, ["-e", ${JSON.stringify(codex)}, "--", ...args.slice(3)], options);
    };
    const core = require("./core.cjs");
    const threads = ${JSON.stringify(threads)};
    const workspace = ${JSON.stringify(scratch)};
    core.CodexReader = class { close() {} async read(method, { threadId }) {
      if (method !== "thread/read") throw new Error("unexpected read");
      if (threadId === threads.recoverable || threadId === threads.missing) {
        throw Object.assign(new Error("thread not loaded: " + threadId), { code: -32600 });
      }
      return { thread: { id: threadId, cwd: workspace } };
    } };
    core.queueTask = async (_, cwd, id, prompt) => {
      if (cwd !== workspace || (id !== threads.active && id !== threads.locked)) throw new Error("unexpected queue target");
      if (prompt.includes("queue warning")) {
        throw Object.assign(new Error("queue failed"), { stderr: "queue warning codex://threads/new?prompt=private-draft-body" });
      }
    };
    core.startDesktop = async () => {};
    process.argv = ["node", "mcp", workspace, ${JSON.stringify(statePath)}, "mock-codex", ...process.argv.slice(1)];
    require("./mcp.cjs");
  `;
  let client;
  async function connect(...args) {
    client = new Client({ name: "submit-modes-test", version: "1" });
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: ["-e", program, ...args], cwd: root }),
    );
  }
  await connect();
  const invoke = (name, args) =>
    client.callTool({ name, arguments: args, _meta: { "antigravity.google/root_conversation_id": "owner" } });
  const call = async (name, args) => {
    const response = await invoke(name, args);
    assert.ok(!response.isError, JSON.stringify(response.content));
    return response.structuredContent ?? JSON.parse(response.content[0].text);
  };
  const submit = (session_name, options) => call("submit", { prompt: "task", session_name, ...options });
  const direct = { execution_mode: "cli" };
  async function verifyDirect(session_name, options, expectedThread = threads[session_name]) {
    const task = await submit(session_name, options);
    assert.equal(task.execution_mode, "cli");
    assert.equal(task.thread_id, expectedThread);
    assert.equal((await call("watch", { session_name, task_id: task.task_id })).state, "no_report");
  }

  let liveTask;
  try {
    await verifyDirect("active", direct);
    await verifyDirect("active");
    const switched = await submit("active", { execution_mode: "app" });
    assert.equal(switched.state, "queued");
    assert.equal((await submit("active")).execution_mode, "app");
    const uncertain = await submit("active", { prompt: "queue warning" });
    assert.equal(uncertain.state, "dispatch_unknown");
    assert.match(uncertain.detail, /queue warning/);
    assert.doesNotMatch(uncertain.detail, /private-draft-body/);

    const rejected = await invoke("submit", { session_name: "recoverable", prompt: "App task" });
    assert.equal(rejected.isError, true);
    assert.match(
      rejected.content[0].text,
      /Task not dispatched.*thread\/read: thread not loaded.*Open the chat in Codex App and retry/,
    );
    assert.deepEqual((await call("list_tasks", { session_name: "recoverable" })).tasks, []);
    await verifyDirect("recoverable", direct);
    const newChat = await submit("recoverable", { new_chat: true });
    assert.equal(newChat.execution_mode, "app");
    assert.equal(newChat.state, "awaiting_send");

    const missing = await submit("missing", direct);
    assert.equal(missing.state, "dispatch_failed");
    assert.match(missing.detail, /thread\/resume.*no rollout found/);
    assert.match(missing.detail, /TAIL sandbox setup failed\)$/);
    assert.ok(missing.detail.length < 600);

    for (const overrides of [{ sandbox: "workspace-write" }, { approval_policy: "never" }]) {
      const protectedTask = await submit("locked", overrides);
      assert.equal(protectedTask.state, "dispatch_failed");
      assert.equal(protectedTask.execution_mode, "cli");
      assert.equal(protectedTask.app_fallback, false);
      assert.match(
        protectedTask.detail,
        /Another process is using this Codex chat.*App queue did not receive this task.*execution_mode: "app"/,
      );
      assert.equal(
        (await call("list_tasks", { session_name: "locked" })).bindings.find((item) => item.session_name === "locked")
          .execution_mode,
        "cli",
      );
    }

    const fallback = await submit("locked");
    assert.equal(fallback.state, "queued");
    assert.equal(fallback.execution_mode, "app");
    assert.equal(fallback.app_fallback, true);
    const afterFallback = await submit("locked");
    assert.equal(afterFallback.state, "queued");
    assert.equal(afterFallback.app_fallback, false);

    await client.close();
    await connect("cli");
    const noTask = await call("status", { session_name: "cli" });
    assert.equal(noTask.state, "no_task");
    assert.equal(noTask.execution_mode, "cli");
    const first = await submit("cli");
    assert.equal(first.execution_mode, "cli");
    assert.equal((await call("watch", { task_id: first.task_id })).state, "no_report");
    const bound = await call("bind", { session: threads.active, session_name: "bound-cli" });
    assert.equal(bound.execution_mode, "cli");
    await verifyDirect("bound-cli", {}, threads.active);
    const newDirect = await submit("active", { new_chat: true });
    assert.equal(newDirect.execution_mode, "cli");
    assert.equal((await call("watch", { task_id: newDirect.task_id })).state, "no_report");
    liveTask = await submit("cli", { prompt: "hold for shutdown" });
    assert.equal(liveTask.state, "running");
  } finally {
    await client.close();
  }
  const shutdownDb = core.openDatabase(statePath);
  try {
    const task = shutdownDb.prepare("SELECT state, writer_pid FROM tasks WHERE id = ?").get(liveTask.task_id);
    assert.equal(task.state, "interrupted");
    assert.equal(task.writer_pid, null);
  } finally {
    shutdownDb.close();
  }
});

test("MCP submit binds and dispatches once without replacing other bindings or drafts", async () => {
  const statePath = path.join(scratch, "submit-bind.sqlite");
  const readsPath = path.join(scratch, "submit-bind-reads.txt");
  const threads = Object.fromEntries(
    ["app", "cli", "rejected", "unknown", "unavailable", "raced", "busy"].map((name) => [name, randomUUID()]),
  );
  const db = core.openDatabase(statePath);
  core.saveBinding(db, "owner", "cli", threads.cli, null, scratch, null, "cli");
  const busy = insertTask(db, "running", "other-owner", threads.busy);
  db.prepare("UPDATE tasks SET writer_pid = ? WHERE id = ?").run(process.pid, busy);
  writeFileSync(readsPath, "");

  const codex = `
    const send = message => console.log(JSON.stringify(message));
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialized") return;
      if (method === "initialize") return send({ id, result: {} });
      if (method === "thread/resume") {
        if (params.threadId === ${JSON.stringify(threads.rejected)}) {
          return send({ id, error: { code: -32600, message: "resume rejected" } });
        }
        if (params.threadId !== ${JSON.stringify(threads.cli)}) throw new Error("unexpected CLI target");
        return send({ id, result: { thread: { id: params.threadId } } });
      }
      if (method !== "turn/start") throw new Error("unexpected RPC " + method);
      const turn = { id: require("node:crypto").randomUUID(), status: "completed", items: [] };
      send({ method: "turn/started", params: { threadId: params.threadId, turn } });
      send({ id, result: { turn } });
      send({ method: "turn/completed", params: { threadId: params.threadId, turn } });
    });
  `;
  const program = `
    const childProcess = require("node:child_process");
    const { spawn } = childProcess;
    childProcess.spawn = (_, __, options) => spawn(process.execPath, ["-e", ${JSON.stringify(codex)}], options);
    const core = require("./core.cjs");
    const { appendFileSync } = require("node:fs");
    const { workspace, statePath, readsPath, threads } = ${JSON.stringify({ workspace: scratch, statePath, readsPath, threads })};
    let originalPrompt;
    core.CodexReader = class { close() {} async read(method, { threadId }) {
      if (method === "thread/turns/list" && threadId === threads.unknown && originalPrompt) return { data: [{
        id: require("node:crypto").randomUUID(), status: "completed",
        items: [{ type: "userMessage", content: [{ type: "text", text: originalPrompt }] },
          { type: "agentMessage", phase: "final_answer", text: "Recovered original task" }],
      }] };
      if (method !== "thread/read") throw new Error("unexpected read");
      appendFileSync(readsPath, threadId + "\\n");
      if (threadId === threads.raced) {
        const other = core.openDatabase(statePath);
        core.saveBinding(other, "owner", "raced", threads.app, null, workspace, null);
        other.close();
      }
      return { thread: { id: threadId, cwd: workspace } };
    } };
    core.queueTask = async (_, cwd, threadId, prompt) => {
      if (cwd !== workspace) throw new Error("unexpected dispatch directory");
      if (threadId === threads.unknown) {
        originalPrompt = prompt;
        throw Object.assign(new Error("queue timed out"), { killed: true });
      }
      if (threadId === threads.unavailable) {
        throw Object.assign(new Error("spawn mock-codex ENOENT"), { code: "ENOENT", syscall: "spawn mock-codex" });
      }
      if (threadId !== threads.app) throw new Error("unexpected App target");
    };
    core.startDesktop = async () => {};
    process.argv = ["node", "mcp", workspace, statePath, "mock-codex"];
    require("./mcp.cjs");
  `;
  const client = new Client({ name: "submit-bind-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["-e", program], cwd: root }));
  const invoke = (name, args) =>
    client.callTool({ name, arguments: args, _meta: { "antigravity.google/root_conversation_id": "owner" } });
  const call = async (name, args) => {
    const result = await invoke(name, args);
    assert.ok(!result.isError, JSON.stringify(result.content));
    return JSON.parse(result.content[0].text);
  };
  const bindAndSubmit = (session_name, bind_session, options) =>
    call("submit", { prompt: "task", session_name, bind_session, ...options });
  const binding = (name) => core.getBinding(db, "owner", name);
  const expectRejected = async (slot, thread, options, pattern) => {
    const rejected = await invoke("submit", { prompt: "task", session_name: slot, bind_session: thread, ...options });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, pattern);
  };
  try {
    const first = await bindAndSubmit("app", `codex://threads/${threads.app}`);
    assert.equal(first.state, "queued");
    assert.equal(first.bound_thread_id, threads.app);
    assert.equal(binding("app").workspace, scratch);
    assert.equal(readFileSync(readsPath, "utf8"), threads.app + "\n");

    const reused = await bindAndSubmit("cli", threads.cli);
    assert.equal(reused.execution_mode, "cli");
    assert.equal((await call("watch", { task_id: reused.task_id })).state, "no_report");
    assert.equal(binding("cli").execution_mode, "cli");
    assert.equal(readFileSync(readsPath, "utf8"), [threads.app, threads.cli, ""].join("\n"));

    await expectRejected("app", threads.cli, {}, /bound to another Codex chat.*rebind or unbind/);
    const draft = await call("submit", { prompt: "draft", session_name: "draft" });
    assert.equal(draft.state, "awaiting_send");
    await expectRejected("draft", threads.app, {}, /pending first task/);
    assert.equal(binding("draft").pending_task_id, draft.task_id);
    for (const options of [{ new_chat: true }, { worktree: true }, { follow_up_task_id: first.task_id }]) {
      await expectRejected("conflicting", threads.app, options, /bind_session.*cannot be combined/);
    }
    await expectRejected("cli", threads.cli, { model: "changed" }, /persist_thread_settings/);
    assert.equal(readFileSync(readsPath, "utf8"), [threads.app, threads.cli, ""].join("\n"));

    await expectRejected("raced", threads.raced, {}, /bound to another Codex chat/);
    assert.equal(binding("raced").thread_id, threads.app);
    await expectRejected("busy", threads.busy, {}, /Another process is using/);
    for (const slot of ["conflicting", "raced", "busy"]) {
      assert.deepEqual((await call("list_tasks", { session_name: slot })).tasks, []);
    }

    const rejected = await bindAndSubmit("rejected", threads.rejected, { execution_mode: "cli" });
    assert.equal(rejected.state, "dispatch_failed");
    assert.equal(binding("rejected").thread_id, threads.rejected);
    const unavailable = await bindAndSubmit("unavailable", threads.unavailable);
    assert.equal(unavailable.state, "dispatch_failed");
    assert.equal(unavailable.new_task_dispatched, false);
    assert.equal(binding("unavailable").thread_id, threads.unavailable);

    const unknown = await bindAndSubmit("unknown", threads.unknown);
    assert.equal(unknown.state, "dispatch_unknown");
    assert.equal(binding("unknown").thread_id, threads.unknown);
    const recovered = await call("status", { session_name: "unknown", task_id: unknown.task_id, report_mode: "full" });
    assert.equal(recovered.task_id, unknown.task_id);
    assert.equal(recovered.report, "Recovered original task");
  } finally {
    await client.close();
    db.close();
  }
});

test("dispatches and cleans workspace attachments across App, CLI and linked worktrees", async () => {
  const workspace = path.join(scratch, "attachment-repo");
  const stateRoot = path.join(scratch, "attachment-state");
  mkdirSync(workspace);
  mkdirSync(stateRoot);
  const statePath = path.join(stateRoot, "bridge.sqlite");
  const eventsPath = path.join(stateRoot, "dispatch.jsonl");
  const internalImage = path.join(workspace, "inside.png");
  const internalFile = path.join(workspace, "inside.txt");
  const externalImage = path.join(scratch, "outside.png");
  const externalFile = path.join(scratch, "outside.txt");
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+x0YQAAAAASUVORK5CYII=",
    "base64",
  );
  writeFileSync(internalImage, png);
  writeFileSync(externalImage, png);
  writeFileSync(internalFile, "inside");
  writeFileSync(externalFile, "outside");
  const git = (cwd, ...args) =>
    execFileSync("git", ["-c", `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`, ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git(workspace, "init", "--template=", "-b", "main");
  git(workspace, "add", "--", "inside.png", "inside.txt");
  git(
    workspace,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "-m",
    "attachment fixture",
  );
  const exclude = path.resolve(workspace, git(workspace, "rev-parse", "--git-path", "info/exclude"));
  mkdirSync(path.dirname(exclude), { recursive: true });
  writeFileSync(exclude, "# keep this rule\r\n/keep.txt");
  const targets = Object.fromEntries(["app", "native", "busy-image", "busy-file"].map((name) => [name, randomUUID()]));
  const db = core.openDatabase(statePath);
  for (const [session, thread] of Object.entries(targets)) {
    core.saveBinding(db, "owner", session, thread, null, workspace, null, session === "app" ? "app" : "cli");
  }

  function fakeCodex(require) {
    const { eventsPath, targets } = JSON.parse(process.argv[1]);
    const send = (message) => console.log(JSON.stringify(message));
    require("node:readline")
      .createInterface({ input: process.stdin })
      .on("line", (line) => {
        const { id, method, params } = JSON.parse(line);
        if (method === "initialized") return;
        if (method === "initialize") return send({ id, result: {} });
        if (method === "thread/resume") {
          if ([targets["busy-file"], targets["busy-image"]].includes(params.threadId)) {
            return send({ id, error: { code: -32600, message: "thread already has an active writer" } });
          }
          return send({ id, result: { thread: { id: params.threadId } } });
        }
        if (method !== "turn/start") throw new Error("Unexpected CLI method " + method);
        require("node:fs").appendFileSync(eventsPath, JSON.stringify({ kind: "turn", input: params.input }) + "\n");
        const turn = { id: "fixture-turn", status: "completed", items: [] };
        send({ method: "turn/started", params: { threadId: params.threadId, turn } });
        send({ id, result: { turn } });
        send({ method: "turn/completed", params: { threadId: params.threadId, turn } });
      });
  }
  function fakeBridge(require) {
    const args = process.argv[1];
    const { workspace, statePath, eventsPath } = JSON.parse(args);
    const core = require("./core.cjs");
    const childProcess = require("node:child_process");
    const spawn = childProcess.spawn;
    const script = process.argv[2];
    childProcess.spawn = (exe, command, options) =>
      exe === "attachment-mock" ? spawn(process.execPath, ["-e", script, args], options) : spawn(exe, command, options);
    const record = (event) => require("node:fs").appendFileSync(eventsPath, JSON.stringify(event) + "\n");
    core.startDesktop = async (uri) => {
      const url = new URL(uri);
      const prompt = url.searchParams.get("prompt");
      if (prompt.includes("opener fails")) throw new Error("fixture opener fails");
      record({ kind: "draft", uri, prompt });
    };
    core.queueTask = async (_codex, _cwd, threadId, prompt) => record({ kind: "queue", threadId, prompt });
    core.CodexReader = class {
      close() {}
      async read(method, params) {
        if (method === "thread/read") return { thread: { id: params.threadId, cwd: workspace } };
        if (method === "thread/list") return { data: [] };
        throw new Error("Unexpected history method " + method);
      }
    };
    process.argv = ["node", "mcp", workspace, statePath, "attachment-mock"];
    require("./mcp.cjs");
  }
  const connect = async () => {
    const client = new Client({ name: "attachment-test", version: "1" });
    const fixture = JSON.stringify({ workspace, statePath, targets, eventsPath });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        cwd: root,
        args: ["-e", `(${fakeBridge})(require)`, fixture, `(${fakeCodex})(require)`],
      }),
    );
    return client;
  };
  let client = await connect();
  const invoke = (name, args) =>
    client.callTool({ name, arguments: args, _meta: { "antigravity.google/root_conversation_id": "owner" } });
  const call = async (name, args) => {
    const result = await invoke(name, args);
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  };
  const lastEvent = () => JSON.parse(readFileSync(eventsPath, "utf8").trimEnd().split("\n").at(-1));
  const section = ".agydex-attachments";
  const staged = (task) => path.join(task.workspace, section, task.task_id);
  const refs = (text) =>
    text
      .split("\n")
      .filter((line) => line.startsWith('- "'))
      .map((line) => JSON.parse(line.slice(2)));
  const external = { image_paths: [externalImage], file_paths: [externalFile] };
  const checkCopies = (task, image, file) => {
    assert.equal(path.dirname(image), staged(task));
    assert.equal(path.dirname(file), staged(task));
    assert.deepEqual(readFileSync(image), png);
    assert.equal(readFileSync(file, "utf8"), "outside");
  };
  try {
    const imagePaths = Array(10).fill(internalImage);
    const filePaths = [...Array(9).fill(internalFile), internalImage];
    for (const [param, paths] of [
      ["image_paths", imagePaths],
      ["file_paths", filePaths],
    ]) {
      const oversized = await invoke("submit", { prompt: "too many attachments", [param]: [...paths, paths[0]] });
      assert.equal(oversized.isError, true);
      assert.match(oversized.content[0].text, new RegExp(param));
    }
    const inline = await call("submit", { prompt: "inline", image_paths: imagePaths, file_paths: filePaths });
    assert.equal(inline.state, "awaiting_send");
    const draftMessage = lastEvent().prompt;
    assert.deepEqual(refs(draftMessage), [internalImage, internalFile]);
    assert.match(draftMessage, /view_image[\s\S]+Read these local files/);
    assert.ok(draftMessage.endsWith(receiptInstruction));
    const pending = await call("submit", { prompt: "wait for original draft", ...external });
    assert.equal(pending.task_id, inline.task_id);
    assert.equal(existsSync(path.join(workspace, section)), false);
    assert.equal(readFileSync(exclude, "utf8"), "# keep this rule\r\n/keep.txt");
    await call("dismiss", { task_id: inline.task_id });
    const invalid = await invoke("submit", { prompt: "invalid file", file_paths: [workspace], worktree: true });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /regular file/);

    const failure = await call("submit", { prompt: "opener fails", ...external });
    assert.equal(failure.state, "dispatch_failed");
    assert.equal(existsSync(path.join(workspace, section)), false);

    const isolated = await call("submit", {
      prompt: "规".repeat(2500),
      session_name: "isolated",
      worktree: true,
      ...external,
    });
    assert.equal(isolated.state, "awaiting_send");
    assert.notEqual(isolated.workspace, workspace);
    const initialUri = lastEvent().uri;
    const spec = readReportFile(isolated.draft_spec_file).body;
    assert.match(spec, /view_image[\s\S]+Read these local files/);
    checkCopies(isolated, ...refs(spec));
    assert.equal(git(isolated.workspace, "status", "--porcelain"), "");
    assert.equal(git(isolated.workspace, "status", "--porcelain", "--ignored=matching"), `!! ${section}/`);
    const reopened = await call("resume_draft", { task_id: isolated.task_id, session_name: "isolated" });
    assert.equal(reopened.draft_spec_file, isolated.draft_spec_file);
    assert.equal(lastEvent().uri, initialUri);
    assert.equal((await call("dismiss", { task_id: isolated.task_id })).state, "cancelled");
    assert.equal(existsSync(path.join(isolated.workspace, section)), false);
    assert.equal(git(isolated.workspace, "status", "--porcelain", "--ignored=matching"), "");

    const app = await call("submit", {
      prompt: "queue",
      session_name: "app",
      image_paths: [internalImage, externalImage],
      file_paths: [internalFile, externalFile],
    });
    assert.equal(app.state, "queued");
    assert.equal(lastEvent().threadId, targets.app);
    const [originalImage, stagedImage, originalFile, stagedFile] = refs(lastEvent().prompt);
    assert.deepEqual([originalImage, originalFile], [internalImage, internalFile]);
    checkCopies(app, stagedImage, stagedFile);
    assert.equal(readFileSync(exclude, "utf8"), `# keep this rule\r\n/keep.txt\r\n/${section}/\r\n`);
    assert.equal(git(workspace, "status", "--porcelain"), "");

    const native = await call("submit", { prompt: "native", session_name: "native", ...external });
    assert.equal((await call("watch", { task_id: native.task_id })).state, "no_report");
    const [text, localImage] = lastEvent().input;
    assert.deepEqual(localImage, { type: "localImage", path: externalImage });
    assert.doesNotMatch(text.text, /view_image/);
    const [nativeFile] = refs(text.text);
    assert.equal(path.dirname(nativeFile), staged(native));
    assert.equal(readFileSync(nativeFile, "utf8"), "outside");

    const protectedImage = await call("submit", { prompt: "keep native", session_name: "busy-image", ...external });
    assert.equal(protectedImage.state, "dispatch_failed");
    assert.equal(protectedImage.app_fallback, false);
    assert.match(protectedImage.detail, /confirm switching.*images sent as workspace paths/);
    assert.equal(existsSync(staged(protectedImage)), false);
    assert.equal(lastEvent().kind, "turn");
    const fallback = await call("submit", {
      prompt: "ordinary file fallback",
      session_name: "busy-file",
      file_paths: [externalFile],
    });
    assert.equal(fallback.state, "queued");
    assert.equal(fallback.app_fallback, true);
    assert.equal(lastEvent().threadId, targets["busy-file"]);
    assert.equal(path.dirname(refs(lastEvent().prompt)[0]), staged(fallback));

    const age = (id) =>
      db
        .prepare("UPDATE tasks SET updated_at = ? WHERE id = ?")
        .run(new Date(Date.now() - 31 * 86400000).toISOString(), id);
    db.prepare("UPDATE tasks SET state = 'reported' WHERE id = ?").run(app.task_id);
    age(app.task_id);
    age(fallback.task_id);
    await client.close();
    client = await connect();
    assert.equal(existsSync(staged(app)), false);
    assert.equal(existsSync(staged(native)), true);
    assert.equal(existsSync(staged(fallback)), true);
    assert.equal(readFileSync(externalFile, "utf8"), "outside");
  } finally {
    await client.close();
    db.close();
  }
});

test("packaged MCP submits CLI overrides and native images with admission safeguards", async () => {
  const statePath = path.join(scratch, "direct-admission.sqlite");
  const workspace = path.join(scratch, "admission-workspace");
  const boundWorkspace = path.join(scratch, "bound-workspace");
  mkdirSync(workspace);
  mkdirSync(boundWorkspace);
  const image = path.join(scratch, "attachment.png");
  const invalidImage = path.join(scratch, "invalid.png");
  writeFileSync(
    image,
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+x0YQAAAAASUVORK5CYII=",
      "base64",
    ),
  );
  writeFileSync(invalidImage, "plain text");
  const existing = randomUUID();
  const locked = randomUUID();
  const db = core.openDatabase(statePath);
  core.saveBinding(db, "owner", "existing", existing, null, boundWorkspace, null, "cli");
  core.saveBinding(db, "owner", "locked", locked, null, workspace, null, "cli");
  const fixture = JSON.stringify({ workspace, boundWorkspace, statePath, image, existing, locked });
  const codex = `
    const { image, existing, locked, workspace, boundWorkspace } = ${fixture};
    const assert = require("node:assert/strict");
    const { randomUUID } = require("node:crypto");
    const send = value => console.log(JSON.stringify(value));
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialized") return;
      if (method === "initialize") return send({ id, result: {} });
      if (method === "thread/start") return send({ id, result: { thread: { id: randomUUID() } } });
      if (method === "thread/resume") {
        if (params.threadId === locked) return send({ id, error: { code: -32600, message: "thread already has an active writer" } });
        assert.equal(process.cwd(), boundWorkspace);
        return send({ id, result: { thread: { id: existing }, model: "thread-model", modelProvider: "thread-provider" } });
      }
      assert.equal(method, "turn/start");
      const text = params.input[0].text;
      assert.ok(text.startsWith("[AGY Codex task: " + params.clientUserMessageId + "]"));
      assert.ok(!text.includes(image));
      const turn = { id: randomUUID(), status: "completed", items: [] };
      const started = { method: "turn/started", params: { threadId: params.threadId, turn } };
      if (text.includes("RPC refusal")) {
        if (text.includes("after admission")) {
          send(started);
          const emit = (method, fields) => send({ method, params: { threadId: params.threadId, turnId: turn.id, ...fields } });
          emit("item/completed", { item: { id: "cmd", type: "commandExecution", status: "completed", command: "git status", exitCode: 0 } });
          emit("item/completed", { item: { id: "patch", type: "fileChange", status: "completed", changes: [{ path: "early.txt", kind: { type: "add" } }] } });
          emit("model/rerouted", { fromModel: "thread-model", toModel: "other-model", reason: "highRiskCyberActivity" });
        }
        const message = "request refused" + (params.input[1] ? " " + params.input[1].path : "");
        return send({ id, error: { code: -32600, message, data: { reason: "fixture" } } });
      }
      if (params.threadId === existing) {
        assert.equal(params.model, text.includes("explicit model") ? "thread-model" : undefined);
        assert.equal(params.effort, "thread-only");
        assert.equal(params.input.length, 1);
      } else {
        assert.equal(process.cwd(), workspace);
        assert.equal(params.model, "workspace-model");
        assert.equal(params.effort, "high");
        assert.deepEqual(params.input.slice(1), [{ type: "localImage", path: image }]);
      }
      send(started);
      send({ id, result: { turn } });
      send({ method: "turn/completed", params: { threadId: params.threadId, turn } });
    });
  `;
  const program = `
    const childProcess = require("node:child_process");
    const { spawn } = childProcess;
    childProcess.spawn = (_, __, options) => spawn(process.execPath, ["-e", ${JSON.stringify(codex)}], options);
    const { workspace, boundWorkspace, statePath, existing } = ${fixture};
    const assert = require("node:assert/strict");
    const core = require("./core.cjs");
    core.CodexReader = class {
      constructor(_, { cwd }) { this.cwd = cwd; }
      close() {}
      async read(method, params) {
        if (method === "thread/read") return { thread: { id: params.threadId, cwd: params.threadId === existing ? boundWorkspace : workspace } };
        const bound = this.cwd === boundWorkspace;
        if (method === "config/read") {
          assert.equal(params.cwd, this.cwd);
          return { config: { model_provider: "workspace-provider", model: "workspace-model" } };
        }
        assert.equal(method, "model/list");
        assert.equal(params.modelProvider, bound ? "thread-provider" : "workspace-provider");
        return { data: [{ id: bound ? "thread-alias" : "workspace-model", model: bound ? "thread-model" : "workspace-model",
          supportedReasoningEfforts: [{ reasoningEffort: bound ? "thread-only" : "high" }] }] };
      }
    };
    core.queueTask = async () => { throw new Error("unexpected fallback to the App queue"); };
    process.argv = ["node", "mcp", workspace, statePath, "mock-codex", "cli"];
    require("./mcp.cjs");
  `;
  const client = new Client({ name: "direct-admission-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["-e", program], cwd: root }));
  const invoke = (name, args) =>
    client.callTool({ name, arguments: args, _meta: { "antigravity.google/root_conversation_id": "owner" } });
  async function watch(task) {
    const result = await invoke("watch", { session_name: task.session_name, task_id: task.task_id });
    return JSON.parse(result.content[0].text);
  }
  async function submit(options, expectedError) {
    const result = await invoke("submit", { prompt: "task", ...options });
    if (expectedError) {
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, expectedError);
      return;
    }
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent;
  }
  try {
    await submit({ session_name: "existing", effort: "thread-only" }, /Task not dispatched.*persist_thread_settings/);
    await submit({ execution_mode: "app", model: "workspace-model" }, /App mode.*cli/);
    await submit({ image_paths: [invalidImage] }, /Task not dispatched.*file header/);
    assert.match(
      (await submit({ model: "missing-model" })).detail,
      /CLI task not dispatched.*Model missing-model was not found/,
    );
    assert.match(
      (await submit({ model: "workspace-model", effort: "thread-only" })).detail,
      /CLI task not dispatched.*does not support reasoning effort/,
    );
    const first = await submit({ model: "workspace-model", effort: "high", image_paths: [image] });
    assert.equal((await watch(first)).state, "no_report");
    const resumed = await submit({ session_name: "existing", effort: "thread-only", persist_thread_settings: true });
    assert.equal((await watch(resumed)).state, "no_report");
    const changed = await submit({
      session_name: "existing",
      prompt: "explicit model",
      model: "thread-alias",
      effort: "thread-only",
      persist_thread_settings: true,
    });
    assert.equal((await watch(changed)).state, "no_report");
    const wrongProvider = await submit({
      session_name: "existing",
      model: "workspace-model",
      persist_thread_settings: true,
    });
    assert.equal(wrongProvider.state, "dispatch_failed");
    assert.match(wrongProvider.detail, /Model workspace-model was not found/);
    const conflict = await submit({ session_name: "locked", image_paths: [image] });
    assert.equal(conflict.state, "dispatch_failed");
    assert.equal(conflict.app_fallback, false);
    assert.match(conflict.detail, /Another process is using this Codex chat.*App queue did not receive this task/);
    const refused = await submit({
      session_name: "existing",
      new_chat: true,
      prompt: "RPC refusal",
      image_paths: [image],
    });
    assert.equal(refused.state, "dispatch_failed");
    assert.match(refused.detail, /turn\/start -32600.*request refused/);
    assert.ok(!refused.detail.includes(image));
    assert.equal(core.getBinding(db, "owner", "existing").thread_id, existing);
    const uncertain = await submit({ session_name: "existing", prompt: "RPC refusal after admission" });
    assert.equal(uncertain.state, "dispatch_unknown");
    assert.match(uncertain.detail, /Exit the bridge process using this chat, then check the original task/);
    const stored = (id) => db.prepare("SELECT writer_pid, tool_results_json FROM tasks WHERE id = ?").get(id);
    assert.equal(stored(refused.task_id).writer_pid, null);
    const retained = stored(uncertain.task_id);
    assert.ok(retained.writer_pid);
    const evidence = JSON.parse(retained.tool_results_json);
    assert.equal(evidence.tool_results[0].command, "git status");
    assert.deepEqual(evidence.changed_files.entries, [{ path: "early.txt", kind: "add" }]);
    assert.equal(evidence.model_reroutes.entries[0].to_model, "other-model");
  } finally {
    await client.close();
    db.close();
  }
});

test("packaged MCP applies saved CLI model settings and keeps them scoped to the binding", async (t) => {
  const stateRoot = mkdtempSync(path.join(scratch, "cli-model-"));
  const statePath = path.join(stateRoot, "bridge.sqlite");
  const workspace = core.workspacePath(stateRoot);
  const original = randomUUID();
  const locked = randomUUID();
  const replacement = randomUUID();
  const db = core.openDatabase(statePath);
  t.after(() => db.close());
  for (const [session, thread] of [
    ["default", original],
    ["locked", locked],
  ]) {
    core.saveBinding(db, "owner", session, thread, null, workspace, null, "cli");
    core.saveBindingCliSettings(db, "owner", session, thread, "first", "high");
  }
  const appServer = `
    const assert = require("node:assert/strict");
    const { randomUUID } = require("node:crypto");
    const send = message => console.log(JSON.stringify(message));
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialized") return;
      if (method === "initialize") return send({ id, result: {} });
      if (method === "thread/start") return send({ id, result: { thread: { id: randomUUID() } } });
      if (method === "thread/resume") {
        if (params.threadId === ${JSON.stringify(locked)}) {
          return send({ id, error: { code: -32600, message: "thread already has an active writer" } });
        }
        return send({ id, result: { thread: { id: params.threadId }, model: "first", modelProvider: "chat-provider" } });
      }
      assert.equal(method, "turn/start");
      const prompt = params.input[0].text.split("\\n")[2];
      const expected = {
        "saved settings": ["first", "high"],
        "explicit settings": ["second", "medium"],
        "updated settings": ["second", "medium"],
        "rejected new chat": [undefined, undefined],
        "new chat": [undefined, undefined],
      };
      assert.deepEqual([params.model, params.effort], expected[prompt]);
      if (prompt === "rejected new chat") {
        return send({ id, error: { code: -32600, message: "request refused" } });
      }
      const turn = { id: randomUUID(), status: "completed", items: [] };
      send({ method: "turn/started", params: { threadId: params.threadId, turn } });
      send({ id, result: { turn } });
      send({ method: "turn/completed", params: { threadId: params.threadId, turn } });
    });
  `;
  const program = `
    const childProcess = require("node:child_process");
    const { spawn } = childProcess;
    childProcess.spawn = (_, __, options) => spawn(process.execPath, ["-e", ${JSON.stringify(appServer)}], options);
    const core = require("./core.cjs");
    const assert = require("node:assert/strict");
    const workspace = ${JSON.stringify(workspace)};
    core.CodexReader = class {
      close() {}
      async read(method, params) {
        if (method === "thread/read") return { thread: { id: params.threadId, cwd: workspace } };
        assert.equal(method, "model/list");
        assert.equal(params.modelProvider, "chat-provider");
        return { data: [
          { model: "first", supportedReasoningEfforts: [{ reasoningEffort: "high" }] },
          { id: "second-id", model: "second", supportedReasoningEfforts: [{ reasoningEffort: "medium" }] },
        ] };
      }
    };
    core.queueTask = async () => { throw new Error("unexpected App queue call"); };
    process.argv = ["node", "mcp", workspace, ${JSON.stringify(statePath)}, "mock-codex", "cli"];
    require("./mcp.cjs");
  `;
  const client = new Client({ name: "cli-model-settings-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["-e", program], cwd: root }));
  t.after(() => client.close());
  const invoke = (name, args) =>
    client.callTool({ name, arguments: args, _meta: { "antigravity.google/root_conversation_id": "owner" } });
  async function call(name, args) {
    const result = await invoke(name, args);
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  }
  async function accepted(prompt, args = {}) {
    const task = await call("submit", { prompt, ...args });
    const result = await call("status", { task_id: task.task_id, wait_seconds: 3 });
    assert.equal(result.state, "no_report", result.detail);
    return task;
  }
  const settings = (row = core.getBinding(db, "owner")) => [row.cli_model, row.cli_effort];

  await accepted("saved settings");
  assert.deepEqual(settings((await call("status", {})).bindings.find((row) => row.session_name === "default")), [
    "first",
    "high",
  ]);
  const requiresConsent = await invoke("submit", { prompt: "explicit settings", model: "second-id" });
  assert.equal(requiresConsent.isError, true);
  assert.match(requiresConsent.content[0].text, /persist_thread_settings/);
  const invalid = await call("submit", {
    prompt: "invalid model",
    model: "other-provider",
    persist_thread_settings: true,
  });
  assert.match(invalid.detail, /Model other-provider was not found/);
  assert.deepEqual(settings(), ["first", "high"]);
  await accepted("explicit settings", { model: "second-id", effort: "medium", persist_thread_settings: true });
  assert.deepEqual(settings((await call("list_tasks", {})).bindings.find((row) => row.session_name === "default")), [
    "second",
    "medium",
  ]);
  await accepted("updated settings");

  const conflict = await call("submit", { prompt: "locked chat", session_name: "locked" });
  assert.equal(conflict.state, "dispatch_failed");
  assert.equal(conflict.app_fallback, false);
  assert.match(conflict.detail, /Wait for the chat to be available/);
  const lockedBinding = () => core.getBinding(db, "owner", "locked");
  await call("bind", { session: locked, session_name: "locked" });
  assert.deepEqual(settings(lockedBinding()), ["first", "high"]);
  await call("bind", { session: replacement, session_name: "locked" });
  assert.deepEqual(settings(lockedBinding()), [null, null]);
  core.saveBindingCliSettings(db, "owner", "locked", replacement, "second", "medium");
  await call("unbind", { session_name: "locked" });
  assert.equal(lockedBinding(), undefined);
  await call("bind", { session: replacement, session_name: "locked" });
  assert.deepEqual(settings(lockedBinding()), [null, null]);

  const rejected = await call("submit", { prompt: "rejected new chat", new_chat: true });
  assert.equal(rejected.state, "dispatch_failed");
  assert.equal(core.getBinding(db, "owner").thread_id, original);
  assert.deepEqual(settings(), ["second", "medium"]);
  const newTask = await accepted("new chat", { new_chat: true });
  assert.notEqual(newTask.thread_id, original);
  assert.deepEqual(settings(), [null, null]);
});

test("live progress coalesces bursts into an atomic replacement and tolerates unavailable storage", async () => {
  const stateRoot = mkdtempSync(path.join(scratch, "heartbeat-writer-"));
  const task = {
    id: randomUUID(),
    owner: "owner",
    session_name: "default",
    thread_id: randomUUID(),
    writer_pid: process.pid,
  };
  const file = path.join(stateRoot, "live-progress", `${task.id}.json`);
  const heartbeat = createLiveProgress(stateRoot, task);
  let commandCount = 1;
  const snapshot = () => ({ threadId: task.thread_id, progress: { command_count: commandCount } });
  try {
    heartbeat.update(snapshot);
    const first = statSync(file, { bigint: true });
    commandCount = 2;
    heartbeat.update(snapshot);
    commandCount = 3;
    heartbeat.update(snapshot);
    assert.equal(readLiveProgress(stateRoot, task)?.progress.command_count, 1);
    let next;
    for (let retry = 0; retry < 80; retry++) {
      next = readLiveProgress(stateRoot, task);
      if (next?.progress.command_count === 3) break;
      await delay(25);
    }
    assert.equal(next?.progress.command_count, 3);
    assert.notEqual(statSync(file, { bigint: true }).ino, first.ino);
    assert.equal(readLiveProgress(stateRoot, task, Date.parse(next.updated_at) + 16_000), null);
    assert.equal(readLiveProgress(stateRoot, { ...task, writer_pid: process.pid + 1 }), null);
    heartbeat.update(snapshot);
  } finally {
    heartbeat.close();
  }
  await delay(325);
  assert.equal(existsSync(file), false);

  const blockedRoot = mkdtempSync(path.join(scratch, "heartbeat-blocked-"));
  const blocker = path.join(blockedRoot, "live-progress");
  writeFileSync(blocker, "not a directory");
  const blocked = createLiveProgress(blockedRoot, task);
  assert.doesNotThrow(() => blocked.update(snapshot));
  assert.doesNotThrow(() => blocked.close());
  assert.equal(readFileSync(blocker, "utf8"), "not a directory");
});

test("packaged MCP exposes live CLI progress and keeps bounded terminal evidence", async () => {
  const statePath = path.join(scratch, "direct-progress.sqlite");
  const image = path.join(scratch, `private-plan-attachment-${"x".repeat(110)}-private-tail.png`);
  writeFileSync(
    image,
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+x0YQAAAAASUVORK5CYII=",
      "base64",
    ),
  );
  const db = core.openDatabase(statePath);
  const legacy = insertTask(db, "reported");
  const legacyTools = [{ command: "git status", output: "old result" }];
  const legacyVersioned = insertTask(db, "reported");
  const storeEvidence = db.prepare("UPDATE tasks SET tool_results_json = ? WHERE id = ?");
  storeEvidence.run(JSON.stringify(legacyTools), legacy);
  storeEvidence.run(JSON.stringify({ version: 1, tool_results: legacyTools }), legacyVersioned);
  db.close();

  const heartbeatFile = (id) => path.join(scratch, "live-progress", `${id}.json`);
  const terminated = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
  assert.equal(terminated.status, 0);
  const staleId = randomUUID();
  mkdirSync(path.dirname(heartbeatFile(staleId)), { recursive: true });
  writeFileSync(heartbeatFile(staleId), JSON.stringify({ task_id: staleId, writer_pid: terminated.pid }));

  const codex = `
    const { randomUUID } = require("node:crypto");
    const threadId = randomUUID();
    const turnId = randomUUID();
    let image;
    const send = value => console.log(JSON.stringify(value));
    const emit = (method, params) => send({ method, params: { threadId, turnId, ...params } });
    const move = { path: "old.txt", kind: { type: "update", move_path: "new.txt" }, diff: "private diff" };
    const patch = { id: "patch", type: "fileChange", changes: [move, move] };
    const failed = { ...patch, id: "failed", changes: [{ path: "failed.txt", kind: { type: "add" }, diff: "failed patch" }] };
    const command = { id: "command", type: "commandExecution", command: "git status" };
    const question = { id: "target", header: "Target", question: "Which target?", options: [{ label: "Local", description: "Use local settings" }] };
    const request = (id, method, params) => send({ id, method, params: { threadId, turnId, ...params } });
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { id, method, params, result } = JSON.parse(line);
      if (method === "initialized") return;
      if (method === "initialize") return send({ id, result: {} });
      if (method === "thread/start") return send({ id, result: { thread: { id: threadId } } });
      if (method === "turn/interrupt") {
        send({ id, result: {} });
        return emit("turn/completed", { turn: { id: turnId, status: "interrupted", items: [] } });
      }
      if (method === "turn/start") {
        image = params.input.at(1)?.path;
        if (params.input[0].text.includes("progress fixture")) {
          request(10, "item/commandExecution/requestApproval", {
            itemId: "approval-command", cwd: process.cwd(), command: "git diff", reason: "Inspect staged changes",
            availableDecisions: ["accept", "decline"],
          });
        }
        return send({ id, result: { turn: { id: turnId, status: "inProgress" } } });
      }
      if (!method && result) {
        if (id === 10 && result.decision === "accept") {
          emit("item/started", { item: { ...patch, status: "inProgress" } });
          request(11, "item/fileChange/requestApproval", { itemId: "patch", reason: "Rename the file" });
        } else if (id === 11 && result.decision === "decline") {
          request(12, "item/tool/requestUserInput", { itemId: "input", questions: [question] });
        } else if (id === 12 && result.answers?.target?.answers[0] === "Local") {
          emit("item/completed", { item: { ...patch, status: "declined" } });
        } else {
          throw new Error("unexpected approval response");
        }
        return emit("serverRequest/resolved", { requestId: id });
      }
      if (method !== "turn/steer" || params.expectedTurnId !== turnId) throw new Error("unexpected RPC " + method);
      if (params.input[0].text === "emit progress") {
        emit("turn/plan/updated", { explanation: "Check files", plan: [{ step: image ? "Inspect changes " + image : "Inspect changes", status: "inProgress" }] });
        emit("thread/tokenUsage/updated", { tokenUsage: { total: { totalTokens: 90 }, last: { totalTokens: 30 }, modelContextWindow: 2048 } });
        emit("model/rerouted", { fromModel: "requested", toModel: "other-turn", reason: "ignored", turnId: "not-this-turn" });
        emit("model/rerouted", { fromModel: "requested", toModel: "routed", reason: "highRiskCyberActivity" });
        emit("item/started", { item: { ...patch, status: "inProgress" } });
        emit("item/completed", { item: { ...patch, status: "completed" } });
        emit("item/completed", { item: { ...failed, status: "failed" } });
        emit("item/started", { item: { ...command, status: "inProgress" } });
        return send({ id, result: { turnId } });
      }
      send({ id, result: { turnId } });
      emit("item/completed", { item: { ...command, status: "completed", aggregatedOutput: "clean", exitCode: 0 } });
      if (params.input[0].text === "disconnect") return process.stdout.write("", () => process.exit(0));
      emit("turn/completed", { turn: { id: turnId, status: "completed", items: [] } });
    });
  `;
  const program = `
    const childProcess = require("node:child_process");
    const { spawn } = childProcess;
    childProcess.spawn = (_, __, options) => spawn(process.execPath, ["-e", ${JSON.stringify(codex)}], options);
    const core = require("./core.cjs");
    const workspace = ${JSON.stringify(scratch)};
    core.CodexReader = class { close() {} async read(method, { threadId }) {
      if (method === "thread/turns/list") return { data: [] };
      return { thread: { id: threadId, cwd: workspace } };
    } };
    process.argv = ["node", "mcp", workspace, ${JSON.stringify(statePath)}, "mock-codex", "cli"];
    require("./mcp.cjs");
  `;
  const client = new Client({ name: "direct-progress-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["-e", program], cwd: root }));
  const observed = new DatabaseSync(statePath, { readOnly: true });
  const version = observed.prepare("PRAGMA data_version");
  const observeTask = observed.prepare("SELECT id, owner, session_name, thread_id, writer_pid FROM tasks WHERE id = ?");
  const readHeartbeat = async (id) => {
    for (let retry = 0; retry < 80; retry++) {
      const heartbeat = readLiveProgress(scratch, observeTask.get(id));
      if (heartbeat?.progress.active_operations.some((operation) => operation.summary === "git status"))
        return heartbeat;
      await delay(25);
    }
    assert.fail("The CLI command did not reach the heartbeat file.");
  };
  const call = async (name, args) => {
    const result = await client.callTool({
      name,
      arguments: args,
      _meta: { "antigravity.google/root_conversation_id": "owner" },
    });
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  };
  let waiting;
  let shutdownFile;
  try {
    assert.equal(existsSync(heartbeatFile(staleId)), false);
    const initial = await call("submit", { prompt: "progress fixture", image_paths: [image] });
    const { task_id } = initial;
    assert.equal(initial.state, "waiting_approval");
    assert.deepEqual(initial.approvals, [
      {
        request_id: 10,
        type: "command",
        method: "item/commandExecution/requestApproval",
        item_id: "approval-command",
        directory: scratch,
        reason: "Inspect staged changes",
        available_decisions: ["accept", "decline"],
        command: "git diff",
        network: null,
        additional_permissions: null,
      },
    ]);
    const action = await call("watch", { task_id, report_mode: "full" });
    assert.equal(action.watch_state, "action_required");
    assert.deepEqual(action.approvals, initial.approvals);
    const patchRequest = await call("approve", { task_id, request_id: 10, decision: "accept" });
    assert.equal(patchRequest.resolved_request_id, 10);
    assert.equal(patchRequest.state, "waiting_approval");
    assert.deepEqual(patchRequest.approvals, [
      {
        request_id: 11,
        type: "file_change",
        method: "item/fileChange/requestApproval",
        item_id: "patch",
        directory: scratch,
        reason: "Rename the file",
        available_decisions: ["accept", "decline", "cancel"],
        grant_root: null,
        changes: Array.from({ length: 2 }, () => ({
          path: "old.txt",
          kind: { type: "update", move_path: "new.txt" },
          diff: "private diff",
        })),
        changes_truncated: false,
      },
    ]);
    const input = await call("approve", { task_id, request_id: 11, decision: "decline" });
    assert.equal(input.resolved_request_id, 11);
    assert.equal(input.state, "waiting_user_input");
    assert.deepEqual(input.approvals, [
      {
        request_id: 12,
        type: "user_input",
        method: "item/tool/requestUserInput",
        item_id: "input",
        directory: scratch,
        reason: null,
        available_decisions: ["answer"],
        questions: [
          {
            id: "target",
            header: "Target",
            question: "Which target?",
            options: [{ label: "Local", description: "Use local settings" }],
          },
        ],
      },
    ]);
    assert.equal((await call("watch", { task_id, report_mode: "full" })).state, "waiting_user_input");
    const answered = await call("approve", {
      task_id,
      request_id: 12,
      decision: "answer",
      answers: { target: ["Local"] },
    });
    assert.equal(answered.state, "running");
    assert.deepEqual(answered.approvals, []);
    waiting = call("watch", { task_id });
    const idleVersion = version.get().data_version;
    await call("steer", { task_id, prompt: "emit progress" });
    const { progress } = await call("status", { task_id, include_progress: true });
    assert.equal(progress.available, true);
    assert.equal(progress.can_steer, true);
    assert.equal(progress.can_interrupt, true);
    assert.deepEqual(progress.plan, {
      explanation: "Check files",
      steps: [{ step: "Inspect changes [image path]", status: "inProgress" }],
      truncated: false,
    });
    assert.deepEqual(progress.active_operations, [{ type: "commandExecution", summary: "git status" }]);
    assert.deepEqual(progress.token_usage, {
      total: { total_tokens: 90 },
      last: { total_tokens: 30 },
      model_context_window: 2048,
    });
    assert.equal(new Date(progress.updated_at).toISOString(), progress.updated_at);
    const heartbeat = await readHeartbeat(task_id);
    assert.equal(heartbeat.writer_pid, observeTask.get(task_id).writer_pid);
    assert.deepEqual(heartbeat.progress.plan, progress.plan);
    assert.deepEqual(heartbeat.progress.active_operations, progress.active_operations);
    assert.deepEqual(heartbeat.progress.changed_files, progress.changed_files);
    assert.equal(heartbeat.progress.command_count, 0);
    assert.doesNotMatch(JSON.stringify(heartbeat), /private diff|failed\.txt|private-plan-attachment|private-tail/u);
    assert.equal(version.get().data_version, idleVersion);
    assert.equal((await call("watch", { task_id })).watch_state, "already_watching");

    await call("steer", { task_id, prompt: "finish" });
    const receipt = await waiting;
    assert.equal(existsSync(heartbeatFile(task_id)), false);
    const saved = await call("status", { task_id, include_progress: true, evidence_mode: "full" });
    assert.deepEqual(saved.progress, { available: false, reason: "not_running" });
    const changed = {
      source: "codex_file_change",
      entries: [{ path: "old.txt", kind: "update", move_path: "new.txt" }],
      truncated: false,
    };
    const rerouted = {
      entries: [{ from_model: "requested", to_model: "routed", reason: "highRiskCyberActivity" }],
      truncated: false,
    };
    for (const result of [progress, receipt, saved]) {
      assert.deepEqual(result.changed_files, changed);
      assert.deepEqual(result.model_reroutes, rerouted);
    }
    assert.equal(receipt.command_count, 1);
    assert.deepEqual(receipt.tool_results, [{ command: "git status", status: "completed", exit_code: 0 }]);
    assert.deepEqual(saved.tool_results, [
      { command: "git status", status: "completed", exit_code: 0, output: "clean" },
    ]);
    for (const task_id of [legacy, legacyVersioned]) {
      const old = await call("status", { task_id, evidence_mode: "full" });
      assert.deepEqual(old.tool_results, legacyTools);
      assert.equal(old.command_count, undefined);
      assert.equal(old.changed_files, undefined);
    }

    const { task_id: disconnected } = await call("submit", { prompt: "disconnect fixture", new_chat: true });
    await call("steer", { task_id: disconnected, prompt: "emit progress" });
    await readHeartbeat(disconnected);
    await call("steer", { task_id: disconnected, prompt: "disconnect" });
    await call("watch", { task_id: disconnected });
    const partial = await call("status", { task_id: disconnected, report_mode: "summary" });
    assert.equal(partial.state, "dispatch_unknown");
    assert.equal(existsSync(heartbeatFile(disconnected)), false);
    for (const field of ["command_count", "tool_results", "changed_files", "model_reroutes"]) {
      assert.deepEqual(partial[field], receipt[field]);
    }

    const { task_id: interrupted } = await call("submit", { prompt: "interrupt fixture", new_chat: true });
    await call("steer", { task_id: interrupted, prompt: "emit progress" });
    await readHeartbeat(interrupted);
    await call("interrupt", { task_id: interrupted });
    assert.equal((await call("watch", { task_id: interrupted })).state, "interrupted");
    assert.equal(existsSync(heartbeatFile(interrupted)), false);

    const { task_id: blocked } = await call("submit", { prompt: "blocked heartbeat fixture", new_chat: true });
    mkdirSync(heartbeatFile(blocked));
    await call("steer", { task_id: blocked, prompt: "emit progress" });
    await call("steer", { task_id: blocked, prompt: "finish" });
    assert.equal((await call("watch", { task_id: blocked })).state, "no_report");
    assert.ok(statSync(heartbeatFile(blocked)).isDirectory());

    const { task_id: shutdown } = await call("submit", { prompt: "shutdown fixture", new_chat: true });
    await call("steer", { task_id: shutdown, prompt: "emit progress" });
    await readHeartbeat(shutdown);
    shutdownFile = heartbeatFile(shutdown);
  } finally {
    await client.close();
    await waiting?.catch(() => {});
    observed.close();
  }
  assert.equal(existsSync(shutdownFile), false);
});

test("packaged MCP recovers terminal evidence from App and disconnected CLI history", async (t) => {
  const statePath = path.join(scratch, "history-evidence.sqlite");
  const desktopThread = randomUUID();
  const directThread = randomUUID();
  const db = core.openDatabase(statePath);
  const desktop = insertTask(db, "queued", "owner", desktopThread);
  const direct = insertTask(db, "dispatch_unknown", "owner", directThread);
  const desktopTurn = randomUUID();
  core.markAccepted(db, desktop, desktopThread, desktopTurn);
  core.saveBinding(db, "owner", "default", desktopThread, null, scratch, null);
  for (const name of ["docs", "worker", "idle", "review"]) {
    core.saveBinding(db, "owner", name, randomUUID(), null, scratch, null);
  }
  const modelReroutes = {
    entries: [{ from_model: "requested", to_model: "routed", reason: "highRiskCyberActivity" }],
    truncated: true,
  };
  const priorPatch = { path: "observed-before-disconnect.txt", kind: "add" };
  const prior = {
    version: 1,
    tool_results: [],
    changed_files: { source: "codex_file_change", entries: [priorPatch], truncated: false },
    model_reroutes: modelReroutes,
  };
  db.prepare("UPDATE tasks SET execution_mode = 'cli', tool_results_json = ? WHERE id = ?").run(
    JSON.stringify(prior),
    direct,
  );
  db.close();

  const move = { path: "old.txt", kind: { type: "update", move_path: "new.txt" }, diff: "private diff" };
  const successOutput = "success stdout ".repeat(90);
  const wrapper =
    '"C:\\Program Files\\WindowsApps\\OpenAI.Codex_' + "package".repeat(78) + '\\pwsh.exe" -NoProfile -Command ';
  const command = (id, name, exitCode, aggregatedOutput, status = "completed") => ({
    id,
    type: "commandExecution",
    command: name,
    status,
    exitCode,
    aggregatedOutput,
  });
  const report =
    "AGY_SUMMARY_BEGIN\n验证结论与执行结果。\nAGY_SUMMARY_END\n" + "Detailed result and verification.\n".repeat(600);
  const patch = { type: "fileChange", status: "completed", changes: [move, move] };
  const items = [
    command("early-failure", "early failure", 3, "first error " + "失败".repeat(180)),
    ...Array.from({ length: 12 }, (_, index) =>
      command("explore-" + index, wrapper + "git diff -- src/" + index, 0, successOutput),
    ),
    command("verify", wrapper + "npm run verify", 0, "tail verification passed"),
    command("last-failure", "final failure", null, "last error", "failed"),
    { ...patch, id: "move" },
    {
      ...patch,
      id: "many",
      changes: Array.from({ length: 8 }, (_, index) => ({
        path: "证据".repeat(180) + index,
        kind: { type: "add" },
        diff: "patch",
      })),
    },
    {
      id: "failed",
      type: "fileChange",
      status: "failed",
      changes: [{ path: "failed.txt", kind: { type: "add" }, diff: "failed" }],
    },
    { id: "final", type: "agentMessage", phase: "final_answer", text: report },
  ];
  const turns = Object.fromEntries(
    [
      [desktopThread, desktop, desktopTurn],
      [directThread, direct, randomUUID()],
    ].map(([thread, id, turnId]) => [
      thread,
      {
        id: turnId,
        status: "completed",
        completedAt: 123,
        itemsView: "full",
        items: [
          {
            id: "prompt",
            type: "userMessage",
            content: [{ type: "text", text: `[AGY Codex task: ${id}]\n\nDo work` }],
          },
          ...items,
        ],
      },
    ]),
  );
  const turnsPath = path.join(scratch, "history-evidence-turns.json");
  writeFileSync(turnsPath, JSON.stringify(turns));
  const program = `
    const core = require("./core.cjs");
    const turns = JSON.parse(require("node:fs").readFileSync(${JSON.stringify(turnsPath)}, "utf8"));
    core.CodexReader = class { close() {} async read(method, { threadId, itemsView, turnId, cursor }) {
      if (method === "thread/read") return { thread: { id: threadId, cwd: process.cwd() } };
      const turn = turns[threadId];
      if (threadId === ${JSON.stringify(desktopThread)}) {
        if (method === "thread/turns/list" && itemsView === "notLoaded") return { data: [{ ...turn, itemsView, items: [] }] };
        if (method === "thread/items/list" && turnId === turn.id) {
          const items = cursor === "next-item" ? turn.items.slice(10) : turn.items.slice(0, 10);
          return { data: items.map(item => ({ turnId, item })), nextCursor: cursor ? null : "next-item" };
        }
      } else if (method === "thread/turns/list" && itemsView === "full" && turn) {
        return { data: [turn] };
      }
      throw new Error("unexpected history read");
    } };
    process.argv = ["node", "mcp", ${JSON.stringify(scratch)}, ${JSON.stringify(statePath)}, "mock-codex"];
    require("./mcp.cjs");
  `;
  const client = new Client({ name: "history-evidence-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["-e", program], cwd: root }));
  const call = async (name, args) => {
    const result = await client.callTool({
      name,
      arguments: args,
      _meta: { "antigravity.google/root_conversation_id": "owner" },
    });
    assert.ok(!result.isError, JSON.stringify(result.content));
    const bytes = Buffer.byteLength(JSON.stringify(result));
    return { data: JSON.parse(result.content[0].text), bytes };
  };
  try {
    const { data: receipt, bytes: watchBytes } = await call("watch", { task_id: desktop });
    assert.equal(receipt.state, "reported");
    assert.equal(receipt.command_count, 15);
    assert.equal(receipt.tool_results_truncated, true);
    assert.equal(receipt.report_kind, "summary");
    assert.deepEqual(
      receipt.tool_results.find((result) => result.command === "npm run verify"),
      { command: "npm run verify", status: "completed", exit_code: 0 },
    );
    assert.ok(receipt.tool_results.every((result) => result.exit_code !== 0 || !Object.hasOwn(result, "output")));
    assert.ok(receipt.tool_results.every((result) => !result.command.includes("WindowsApps")));
    assert.match(receipt.tool_results.find((result) => result.exit_code === 3).output, /^first error/);
    assert.equal(receipt.tool_results.find((result) => result.status === "failed").output, "last error");
    assert.deepEqual(receipt.changed_files.entries[0], { path: "old.txt", kind: "update", move_path: "new.txt" });
    assert.equal(receipt.changed_files.truncated, true);
    assert.equal(receipt.model_reroutes, undefined);

    const { data: summary, bytes: summaryBytes } = await call("status", { task_id: desktop, report_mode: "summary" });
    assert.deepEqual(summary, receipt);
    assert.ok(watchBytes < 4096 && summaryBytes < 4096);
    const { data: full, bytes: fullBytes } = await call("status", { task_id: desktop, report_mode: "full" });
    assert.equal(full.report_kind, "file");
    assert.equal(full.report, "验证结论与执行结果。");
    assert.equal(readReportFile(full.report_file).body, report);
    for (const field of ["command_count", "tool_results", "changed_files", "model_reroutes", "bindings"]) {
      assert.equal(full[field], undefined);
    }
    const { data: evidence, bytes: evidenceBytes } = await call("status", { task_id: desktop, evidence_mode: "full" });
    assert.equal(evidence.report, undefined);
    assert.equal(evidence.command_count, 15);
    assert.equal(evidence.tool_results.length, 10);
    assert.equal(evidence.tool_results.filter((result) => result.command.includes("WindowsApps")).length, 8);
    assert.ok(
      evidence.tool_results.some((result) => result.output.startsWith("success stdout") && result.output_truncated),
    );
    assert.ok(evidence.tool_results.some((result) => result.output === "tail verification passed"));
    assert.equal(evidence.changed_files.entries.length, 9);
    t.diagnostic(
      `MCP result bytes: watch=${watchBytes}, summary=${summaryBytes}, full report=${fullBytes}, full evidence=${evidenceBytes}`,
    );

    const { data: recovered } = await call("watch", { task_id: direct, evidence_mode: "full" });
    assert.equal(recovered.state, "reported");
    assert.deepEqual(recovered.tool_results, evidence.tool_results);
    assert.deepEqual(recovered.changed_files.entries, [...evidence.changed_files.entries, priorPatch]);
    assert.deepEqual(recovered.model_reroutes, modelReroutes);
  } finally {
    await client.close();
  }
});

test("packaged MCP creates named worktrees and reports read-only acceptance details", async (t) => {
  const workspace = path.join(scratch, process.platform === "win32" ? "worktree-project" : "worktree-project ");
  const statePath = path.join(scratch, "worktree.sqlite");
  mkdirSync(workspace);
  const noHooks = process.platform === "win32" ? "NUL" : "/dev/null";
  const git = (cwd, ...args) =>
    execFileSync("git", ["-c", `core.hooksPath=${noHooks}`, ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git(workspace, "init", "-b", "main");
  writeFileSync(path.join(workspace, "tracked.txt"), "tracked");
  writeFileSync(path.join(workspace, ".gitignore"), ".env.local\nignored-*\n");
  git(workspace, "add", "--", "tracked.txt", ".gitignore");
  function fixtureCommit(directory, message, parent) {
    const tree = git(directory, "write-tree");
    const commit = git(
      directory,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgSign=false",
      "commit-tree",
      tree,
      ...(parent ? ["-p", parent] : []),
      "-m",
      message,
    );
    git(directory, "update-ref", "HEAD", commit);
    return commit;
  }
  const base = fixtureCommit(workspace, "worktree fixture");
  writeFileSync(path.join(workspace, "tracked.txt"), "uncommitted");
  const session_name = "feature-a";
  const blockedId = randomUUID();
  const blocked = await planWorktree(workspace, blockedId, session_name);
  symlinkSync(workspace, blocked.path, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(planWorktree(workspace, blockedId, session_name), /already occupies the worktree target/);
  const legacyBranch = `agy/${randomUUID()}`;
  const legacyPath = path.join(scratch, "legacy-worktree");
  git(workspace, "worktree", "add", "-b", legacyBranch, "--", legacyPath, base);
  const envFile = path.join(workspace, ".env.local");
  writeFileSync(envFile, "private environment contents");
  mkdirSync(path.join(workspace, "node_modules"));
  writeFileSync(path.join(workspace, "node_modules", "dependency.js"), "local dependency");
  const hook = path.join(workspace, ".git", "hooks", "post-checkout");
  writeFileSync(hook, "#!/bin/sh\nprintf ran > setup-ran\n", { mode: 0o755 });
  const threadId = randomUUID();
  const program = `
    const core = require("./core.cjs");
    const fs = require("node:fs");
    for (const method of ["readFileSync", "openSync"]) {
      const original = fs[method];
      fs[method] = function(file, ...args) {
        if (file === ${JSON.stringify(envFile)}) throw new Error("read local environment content");
        return original.call(this, file, ...args);
      };
    }
    require("node:module").syncBuiltinESMExports();
    const workspace = ${JSON.stringify(workspace)};
    let draftWorkspace;
    core.startDesktop = async uri => { draftWorkspace = new URL(uri).searchParams.get("path"); };
    core.CodexReader = class { close() {} async read(method, { threadId }) {
      if (method !== "thread/read" || !draftWorkspace) throw new Error("unexpected Codex read");
      return { thread: { id: threadId, cwd: draftWorkspace } };
    } };
    process.argv = ["node", "mcp", workspace, ${JSON.stringify(statePath)}, "unused"];
    require("./mcp.cjs");
  `;
  const client = new Client({ name: "worktree-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["-e", program], cwd: root }));
  async function call(name, args) {
    const result = await client.callTool({
      name,
      arguments: args,
      _meta: { "antigravity.google/root_conversation_id": "owner" },
    });
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent;
  }
  try {
    const draft = await call("submit", { prompt: "worktree draft", worktree: true, session_name });
    assert.equal(draft.state, "awaiting_send", draft.detail);
    assert.equal(draft.worktree.repo_root, core.workspacePath(workspace));
    assert.equal(draft.worktree.base_commit, base);
    const suffix = `${session_name}-${draft.task_id.slice(0, 8)}`;
    assert.equal(draft.worktree.branch, `agy/${suffix}`);
    assert.equal(draft.worktree.path, path.join(scratch, `${path.basename(workspace)}-agy-${suffix}`));
    await assert.rejects(planWorktree(workspace, draft.task_id, session_name), /outside the repository worktrees/);
    assert.equal(git(draft.worktree.path, "branch", "--show-current"), draft.worktree.branch);
    assert.equal(readFileSync(path.join(draft.worktree.path, "tracked.txt"), "utf8"), "tracked");
    assert.equal(readFileSync(path.join(workspace, "tracked.txt"), "utf8"), "uncommitted");
    assert.deepEqual(draft.worktree_environment, { missing_local_paths: [".env.local", "node_modules"] });
    for (const file of [".env.local", "node_modules", "setup-ran"])
      assert.equal(existsSync(path.join(draft.worktree.path, file)), false);
    const bound = await call("bind", { session: threadId, session_name });
    assert.equal(bound.workspace, draft.worktree.path);
    assert.deepEqual(bound.worktree, draft.worktree);
    writeFileSync(path.join(draft.worktree.path, "committed.txt"), "change");
    git(draft.worktree.path, "add", "--", "committed.txt");
    const tip = fixtureCommit(draft.worktree.path, "feature change", base);
    writeFileSync(path.join(draft.worktree.path, "draft.txt"), "local work");
    writeFileSync(path.join(draft.worktree.path, "tracked.txt"), "local tracked change");
    writeFileSync(path.join(draft.worktree.path, "ignored-sensitive-name.txt"), "private worktree contents");
    for (let n = 0; n < 21; n++) writeFileSync(path.join(draft.worktree.path, `untracked-${n}`), "local work");
    assert.equal((await call("list_tasks", { session_name })).worktrees, undefined);
    const overview = await call("list_tasks", { include_worktrees: true });
    const feature = overview.worktrees.find((tree) => tree.session_name === session_name);
    for (const [field, value] of Object.entries({
      ...draft.worktree,
      session_name,
      exists: true,
      ahead_commits: 1,
      dirty_count: 23,
      dirty_files_truncated: true,
      tracked_change_count: 1,
      untracked_count: 22,
      has_ignored_files: true,
      committed_files: ["committed.txt"],
      committed_files_truncated: false,
      merged_into_head: false,
      cleanup_ready: false,
      active_task_count: 1,
      binding_count: 1,
    }))
      assert.deepEqual(feature[field], value, field);
    assert.equal(feature.dirty_files.length, 20);
    assert.deepEqual(feature.cleanup_blockers, [
      "tracked_changes",
      "untracked_files",
      "ignored_files",
      "unmerged_commits",
      "active_tasks",
      "bindings",
    ]);
    assert.doesNotMatch(JSON.stringify(overview), /ignored-sensitive-name|private worktree contents/);
    const legacy = overview.worktrees.find((tree) => tree.branch === legacyBranch);
    assert.equal(legacy.session_name, null);
    assert.equal(legacy.ahead_commits, null);
    assert.equal(legacy.merged_into_head, true);
    assert.equal(legacy.cleanup_ready, true);
    assert.deepEqual(legacy.cleanup_blockers, []);
    const legacyStatus = async () =>
      (await call("list_tasks", { include_worktrees: true })).worktrees.find((tree) => tree.branch === legacyBranch);
    git(workspace, "worktree", "lock", "--reason", "fixture lock", legacyPath);
    const locked = await legacyStatus();
    assert.equal(locked.cleanup_ready, false);
    assert.equal(locked.locked, true);
    assert.deepEqual(locked.cleanup_blockers, ["locked"]);
    git(workspace, "worktree", "unlock", legacyPath);

    const subdir = path.join(legacyPath, "subdir");
    mkdirSync(subdir);
    const currentTree = (await worktreeOverview(subdir, [], () => [])).worktrees.find(
      (tree) => tree.branch === legacyBranch,
    );
    assert.equal(currentTree.cleanup_ready, false);
    assert.deepEqual(currentTree.cleanup_blockers, ["current_workspace"]);
    const otherThread = randomUUID();
    const tasks = core.openDatabase(statePath);
    t.after(() => tasks.close());
    const foreignTask = insertTask(tasks, "waiting_approval", "foreign-owner", otherThread);
    const staleTask = insertTask(tasks, "running");
    tasks.prepare("UPDATE tasks SET workspace = ?, writer_pid = ? WHERE id = ?").run(workspace, null, foreignTask);
    tasks.prepare("UPDATE tasks SET workspace = ?, writer_pid = ? WHERE id = ?").run(subdir, 2147483647, staleTask);
    core.saveBinding(tasks, "foreign-owner", "private-session", otherThread, null, subdir, null);
    const occupied = await call("list_tasks", { include_worktrees: true });
    const occupiedTree = occupied.worktrees.find((tree) => tree.branch === legacyBranch);
    assert.equal(occupiedTree.cleanup_ready, false);
    assert.deepEqual(occupiedTree.cleanup_blockers, ["active_tasks", "bindings"]);
    assert.equal(occupiedTree.active_task_count, 2);
    assert.equal(occupiedTree.binding_count, 1);
    for (const value of [foreignTask, "foreign-owner", "private-session"])
      assert.ok(!JSON.stringify(occupied).includes(value));
    assert.equal(tasks.prepare("SELECT writer_pid FROM tasks WHERE id = ?").get(staleTask).writer_pid, 2147483647);
    tasks
      .prepare("UPDATE tasks SET state = 'dismissed', writer_pid = NULL WHERE id IN (?, ?)")
      .run(foreignTask, staleTask);
    tasks.prepare("DELETE FROM bindings WHERE owner = 'foreign-owner'").run();

    const gitFile = path.join(legacyPath, ".git");
    const savedPointer = path.join(scratch, "legacy-git-pointer");
    renameSync(gitFile, savedPointer);
    let unavailable;
    try {
      unavailable = await legacyStatus();
    } finally {
      renameSync(savedPointer, gitFile);
    }
    assert.equal(unavailable.cleanup_ready, null);
    assert.ok(unavailable.cleanup_blockers.includes("git_unconfirmed"));
    git(workspace, "update-ref", "HEAD", tip, base);
    const after = await call("list_tasks", { include_worktrees: true });
    assert.equal(after.worktrees.find((tree) => tree.session_name === session_name).merged_into_head, true);
    assert.equal((await call("unbind", { session_name })).state, "unbound");
    assert.ok(existsSync(draft.worktree.path));
  } finally {
    await client.close();
  }
});

test("MCP status and watch keep summaries compact and recent replies stay inside the current binding", async () => {
  const statePath = path.join(scratch, "receipts.sqlite");
  const db = core.openDatabase(statePath);
  const thread = randomUUID();
  const otherThread = randomUUID();
  const summary = "已完成设置更新。\n验证通过。\n待用户确认：无。";
  const markedPrompt = `[AGY Codex task: ${randomUUID()}]\n\nOriginal question${receiptInstruction}`.replaceAll(
    "\n",
    "\r\n",
  );
  const priorPrompt = markedPrompt.replace(/\r\nBlock line 1:.*$/, "");
  const legacyPrompt = priorPrompt.replace("Bridge result summary", "Bridge receipt");
  const withSummary = (text) => `AGY_SUMMARY_BEGIN\n${text}\nAGY_SUMMARY_END\n${"details ".repeat(300)}`;
  const report = withSummary(`Outcome: completed\n${summary}`);
  const oldReport = `结果 ${"old ".repeat(600)} 末尾验证`;
  const task = insertTask(db, "reported", "task-owner", thread);
  const legacy = insertTask(db, "reported", "task-owner", thread);
  db.prepare("UPDATE tasks SET report = ?, session_name = 'legacy' WHERE id = ?").run(oldReport, legacy);
  const header = "AGY_SUMMARY_BEGIN\nOutcome: completed\n";
  const end = "\nAGY_SUMMARY_END";
  const caseReports = [
    ["completed", report, "completed", task],
    ["partial", withSummary(`Outcome: partial\n${"🌱".repeat(1200)}`), "partial"],
    ["blocked", ("Report\n" + withSummary("Outcome: blocked\nMissing input.")).replaceAll("\n", "\r\n"), "blocked"],
    ["absent", withSummary(summary)],
    ["invalid", withSummary("Outcome: success\nUnknown enum.")],
    ["incomplete", "AGY_SUMMARY_BEGIN\nOutcome: completed\nNo end marker."],
    ["truncated", withSummary(`Outcome: completed\n${"🌱".repeat(outcomePrefixLimit)}`)],
    ["truncated-line", header + "x".repeat(outcomePrefixLimit - header.length - end.length) + end + "_extra"],
    ["failed", report, undefined, undefined, "failed"],
  ];
  for (const entry of caseReports) {
    const [name, answer, , existing, state = "reported"] = entry;
    const session = existing ? "default" : name;
    const id = existing ?? insertTask(db, state, "task-owner", thread);
    // The binding overview selects the most recent task in each slot.
    db.prepare("UPDATE tasks SET session_name = ?, report = ? WHERE id = ?").run(session, answer, id);
    core.saveBinding(db, "task-owner", session, thread, null, scratch, null);
    entry[3] = id;
  }
  core.saveBinding(db, "history-owner", "default", thread, null, null, null);
  core.saveBinding(db, "other-owner", "default", otherThread, null, null, null);
  db.close();
  const program = `
    const core = require("./core.cjs");
    core.CodexReader = class { close() {} async read(method, params) {
      if (method !== "thread/turns/list" || params.itemsView !== "summary" || params.limit !== 8) throw new Error("unexpected read");
      if (params.threadId === ${JSON.stringify(otherThread)}) return { data: [] };
      if (params.threadId !== ${JSON.stringify(thread)}) throw new Error("unexpected thread");
      if (!params.cursor) return { nextCursor: "older", data: [{id:"interrupted",status:"interrupted",items:[{type:"agentMessage",phase:"final_answer",text:"partial"}]}] };
      return { data: [
        { id:"newest", status:"completed", items:[{type:"userMessage",content:[{type:"text",text:"question ".repeat(100)}]},
          {type:"commandExecution",text:"private log"},{type:"agentMessage",phase:"commentary",text:"private commentary"},
          {type:"agentMessage",phase:"final_answer",text:"answer ".repeat(200)}]},
        { id:"older", status:"completed", items:[{type:"userMessage",content:[{type:"text",text:${JSON.stringify(markedPrompt)}}]},
          {type:"agentMessage",phase:"final_answer",text:${JSON.stringify(report)}}]},
        { id:"at-limit", status:"completed", items:[{type:"userMessage",content:[{type:"text",text:${JSON.stringify(legacyPrompt)}}]},
          {type:"agentMessage",phase:"final_answer",text:"x".repeat(1200)}]},
        { id:"prior", status:"completed", items:[{type:"userMessage",content:[{type:"text",text:${JSON.stringify(priorPrompt)}}]},
          {type:"agentMessage",phase:"final_answer",text:"Prior format"}]},
      ] };
    } };
    process.argv = ["node", "mcp", process.cwd(), ${JSON.stringify(statePath)}, "unused"];
    import("./src/mcp-entry.mjs");
  `;
  const client = new Client({ name: "receipts-test", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: ["-e", program], cwd: root });
  await client.connect(transport);
  const invoke = (name, args, owner) =>
    client.callTool({ name, arguments: args, _meta: { "antigravity.google/root_conversation_id": owner } });
  const call = async (name, args, owner = "task-owner") => {
    const response = await invoke(name, args, owner);
    assert.ok(!response.isError, JSON.stringify(response.content));
    return JSON.parse(response.content[0].text);
  };
  try {
    const listing = await call("list_tasks", { all_sessions: true });
    for (const [name, answer, outcome, id] of caseReports) {
      const session_name = name === "completed" ? "default" : name;
      const views = [
        await call("watch", { task_id: id }),
        await call("status", { task_id: id, session_name, report_mode: "summary" }),
        listing.tasks.find((row) => row.task_id === id),
        listing.bindings.find((row) => row.session_name === session_name).latest_task,
      ];
      for (const view of views) assert.equal(view.outcome, outcome, name);
      if (outcome) {
        assert.ok(
          views.every((view) => !/Outcome:/.test(view.report ?? view.detail ?? "")),
          name,
        );
        assert.equal((await call("status", { task_id: id, session_name, report_mode: "full" })).report, answer);
      }
    }
    const status = await call("status", { task_id: task });
    assert.equal(status.has_report, true);
    assert.equal(status.report, undefined);
    const watched = await call("watch", { task_id: task });
    assert.equal(watched.report, summary);
    assert.equal(watched.report_kind, "summary");
    assert.equal((await invoke("watch", { task_id: task }, "task-owner")).structuredContent, undefined);
    assert.equal((await call("status", { task_id: task, report_mode: "summary" })).report, summary);
    assert.equal((await call("status", { task_id: task, report_mode: "full" })).report, report);
    const old = await call("watch", { task_id: legacy });
    assert.equal(old.report_kind, "excerpt");
    assert.equal(old.report_truncated, true);
    assert.ok(old.report.length <= 1200 && old.report.endsWith("末尾验证"));
    assert.equal((await call("status", {}, "history-owner")).state, "no_task");
    const history = await call("recent_replies", {}, "history-owner");
    assert.deepEqual(
      history.replies.map((item) => item.turn_id),
      ["newest", "older", "at-limit"],
    );
    assert.ok(history.replies[0].user.length <= 240);
    assert.equal(history.replies[0].reply.length, 1200);
    assert.equal(history.replies[0].reply_truncated, true);
    assert.equal(history.replies[1].reply, summary);
    assert.equal(history.replies[1].user, "Original question");
    assert.equal(history.replies[1].reply_is_summary, true);
    assert.equal(history.replies[2].user, "Original question");
    assert.equal(history.replies[2].reply.length, 1200);
    assert.equal(history.replies[2].reply_truncated, false);
    assert.equal((await call("recent_replies", { limit: 4 }, "history-owner")).replies[3].user, "Original question");
    assert.equal((await call("recent_replies", { limit: 1 }, "history-owner")).replies.length, 1);
    assert.deepEqual((await call("recent_replies", {}, "other-owner")).replies, []);
    assert.equal((await invoke("recent_replies", {}, "unbound")).isError, true);
    assert.equal((await invoke("recent_replies", { thread_id: otherThread }, "history-owner")).isError, true);
  } finally {
    await client.close();
  }
});

test("MCP watches share one terminal receipt per owner and turn while manual status can reread it", async () => {
  const statePath = path.join(scratch, "shared-watches.sqlite");
  const db = core.openDatabase(statePath);
  const thread = randomUUID();
  const turnId = randomUUID();
  const original = insertTask(db, "queued", "owner", thread);
  const steered = insertTask(db, "queued", "owner", thread);
  const laterMarker = insertTask(db, "queued", "owner", thread);
  const otherOwner = insertTask(db, "queued", "other-owner", thread);
  for (const id of [original, steered, otherOwner]) core.markAccepted(db, id, thread, turnId);
  const independent = [insertTask(db, "queued", "owner", thread), insertTask(db, "queued", "owner", thread)];
  const fullFirst = [insertTask(db, "queued", "owner", thread), insertTask(db, "queued", "owner", thread)];
  db.close();

  const summary = "Shared work is complete.";
  const report = `AGY_SUMMARY_BEGIN\nOutcome: completed\n${summary}\nAGY_SUMMARY_END\nDetails for all prompts.`;
  function turn(id, tasks, reportText) {
    const prompts = tasks.map((task) => ({
      id: task,
      type: "userMessage",
      content: [{ type: "text", text: `[AGY Codex task: ${task}]\n\nwork` }],
    }));
    const command = {
      id: "command",
      type: "commandExecution",
      status: "completed",
      command: "git status",
      exitCode: 0,
      aggregatedOutput: "clean",
    };
    return {
      id,
      status: "completed",
      completedAt: 123,
      items: [...prompts, command, { id: "answer", type: "agentMessage", phase: "final_answer", text: reportText }],
    };
  }
  const turns = [
    turn(turnId, [original, steered, laterMarker], report),
    turn(randomUUID(), fullFirst, report),
    ...independent.map((id, index) => turn(randomUUID(), [id], `Independent receipt ${index}`)),
  ];
  const program = `
    const core = require("./core.cjs");
    const turns = ${JSON.stringify(turns)};
    let release;
    const ready = new Promise(resolve => { release = resolve; });
    core.CodexReader = class { close() {} async read(method, params) {
      if (params.threadId !== ${JSON.stringify(thread)}) throw new Error("unexpected thread");
      if (method === "thread/read") { release(); return { thread: { id: params.threadId, cwd: process.cwd() } }; }
      await ready;
      if (method === "thread/items/list") {
        return { data: turns.find(turn => turn.id === params.turnId).items.map(item => ({ turnId: params.turnId, item })) };
      }
      if (method !== "thread/turns/list") throw new Error("unexpected read");
      const data = params.itemsView === "notLoaded" ? turns.map(turn => ({ ...turn, itemsView: "notLoaded", items: [] })) : turns;
      return { data };
    } };
    process.argv = ["node", "mcp", process.cwd(), ${JSON.stringify(statePath)}, "unused"];
    require("./mcp.cjs");
  `;
  const client = new Client({ name: "shared-watches-test", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: ["-e", program], cwd: root });
  await client.connect(transport);
  const call = async (name, args, owner = "owner") => {
    const response = await client.callTool({
      name,
      arguments: args,
      _meta: { "antigravity.google/root_conversation_id": owner },
    });
    assert.ok(!response.isError, JSON.stringify(response.content));
    return JSON.parse(response.content[0].text);
  };

  try {
    const firstWatch = call("watch", { task_id: steered });
    const pending = await call("watch", { task_id: steered });
    assert.equal(pending.watch_state, "already_watching");
    assert.deepEqual(pending.shared_turn_task_ids, [original, steered]);
    const otherWatches = [original, laterMarker].map((task_id) => call("watch", { task_id }));
    await call("bind", { session: thread });
    const results = await Promise.all([firstWatch, ...otherWatches]);
    const delivered = results.filter((result) => result.report !== undefined);
    assert.equal(delivered.length, 1);
    const [first] = delivered;
    const sharedIds = [original, steered, laterMarker];
    assert.equal(first.report_kind, "summary");
    assert.equal(first.report, summary);
    assert.deepEqual(first.tool_results, [{ command: "git status", status: "completed", exit_code: 0 }]);
    for (const result of results) {
      assert.equal(result.state, "reported");
      assert.equal(result.outcome, "completed");
      assert.deepEqual(result.shared_turn_task_ids, sharedIds);
    }
    for (const result of results.filter((result) => result !== first)) {
      assert.equal(result.report, undefined);
      assert.equal(result.has_report, true);
      assert.equal(result.shared_turn_reported_by, first.task_id);
    }
    const upgraded = await call("watch", { task_id: original, report_mode: "full" });
    assert.equal(upgraded.report_kind, "full");
    assert.equal(upgraded.report, report);
    assert.equal(upgraded.tool_results, undefined);
    const repeatFull = await call("watch", { task_id: laterMarker, report_mode: "full" });
    assert.equal(repeatFull.report, undefined);
    assert.equal(repeatFull.shared_turn_reported_by, original);
    for (const [mode, expected] of [
      ["summary", summary],
      ["full", report],
    ]) {
      const status = await call("status", { task_id: original, report_mode: mode });
      assert.equal(status.report, expected);
      assert.deepEqual(status.shared_turn_task_ids, sharedIds);
    }
    const initialFull = await call("watch", { task_id: fullFirst[0], report_mode: "full", evidence_mode: "full" });
    assert.equal(initialFull.report, report);
    assert.equal(initialFull.tool_results[0].output, "clean");
    for (const report_mode of ["summary", "full"]) {
      const duplicate = await call("watch", { task_id: fullFirst[1], report_mode });
      assert.equal(duplicate.report, undefined);
      assert.equal(duplicate.shared_turn_reported_by, fullFirst[0]);
    }
    const sameTurnOtherOwner = await call("watch", { task_id: otherOwner }, "other-owner");
    assert.equal(sameTurnOtherOwner.report, summary);
    assert.equal(sameTurnOtherOwner.shared_turn_task_ids, undefined);
    for (const [index, task_id] of independent.entries()) {
      const result = await call("watch", { task_id });
      assert.equal(result.report, `Independent receipt ${index}`);
      assert.equal(result.shared_turn_task_ids, undefined);
    }
  } finally {
    await client.close();
  }
});
