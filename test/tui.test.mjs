import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { setImmediate, setTimeout } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { after, before, test } from "node:test";
import core from "../core.cjs";
import { encodeDraftSpec } from "../src/draft-specs.mjs";
import { exportReport } from "../src/report-files.mjs";
import { openTuiService } from "../src/tui-service.mjs";
import { clipLine, frameWriter, inputDecoder, textWidth } from "../src/tui-terminal.mjs";
import { defaultSettings, loadSettings, saveSettings, settingsPath } from "../src/tui-settings.mjs";
import { parseTuiCommand, runTui } from "../src/tui-ui.mjs";
import { sampleImage, sampleLogoImage } from "../src/tui-background.mjs";
import { createCanvas } from "../src/tui-frame.mjs";
import { discoverConfig, runCli } from "../tui.mjs";
import { openMonitorData } from "../src/tui-monitor-data.mjs";
import { reportGlowMs } from "../src/tui-monitor.mjs";
import { displayCommand } from "../src/tui-command.mjs";
import { excerpt } from "../src/receipt.mjs";

let scratch;
let workspace;
let linked;
let home;
const scratchRoot = core.workspacePath(tmpdir());
const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" });
const windowsShell = (command) =>
  String.raw`"C:\Program Files\WindowsApps\Microsoft.PowerShell_7.5.1.0_x64__8wekyb3d8bbwe\pwsh.exe" -NoProfile -Command "git-bash -lc '${command}'"`;

before(() => {
  scratch = mkdtempSync(join(scratchRoot, "bridge-tui-test-"));
  workspace = join(scratch, "project");
  linked = join(scratch, "secondary tree");
  home = join(scratch, "home");
  mkdirSync(workspace);
  git(workspace, "init", "-b", "main");
  git(
    workspace,
    "-c",
    "user.name=Bridge Test",
    "-c",
    "user.email=bridge@example.test",
    "commit",
    "--allow-empty",
    "-m",
    "fixture",
  );
  git(workspace, "worktree", "add", "-b", "secondary", linked);
  git(
    linked,
    "-c",
    "user.name=Bridge Test",
    "-c",
    "user.email=bridge@example.test",
    "commit",
    "--allow-empty",
    "-m",
    "one ahead",
  );
  workspace = core.workspacePath(workspace);
  linked = core.workspacePath(linked);
});

after(() => {
  if (!scratch || process.platform !== "win32") return;
  assert.equal(dirname(scratch), scratchRoot);
  execFileSync(
    "pwsh",
    [
      "-NoProfile",
      "-Command",
      "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:BRIDGE_TUI_TEST_DIR,'OnlyErrorDialogs','SendToRecycleBin')",
    ],
    { env: { ...process.env, BRIDGE_TUI_TEST_DIR: scratch } },
  );
});

test("configuration uses the current directory, distinguishes project and global, and respects explicit paths", async () => {
  const projectDb = join(scratch, "project.sqlite");
  const globalDb = join(scratch, "global.sqlite");
  const customDb = join(scratch, "custom.sqlite");
  for (const file of [projectDb, globalDb, customDb]) core.openDatabase(file).close();
  const config = (directory, database, mode, cwd) =>
    "\uFEFF" +
    JSON.stringify({
      mcpServers: {
        codex_bridge: {
          command: "node",
          args: ["--disable-warning=ExperimentalWarning", "mcp.cjs", directory, database, "mock-codex", mode],
          cwd,
        },
      },
    });
  const project = join(workspace, ".agents", "mcp_config.json");
  const global = join(home, ".gemini", "config", "mcp_config.json");
  mkdirSync(dirname(project), { recursive: true });
  mkdirSync(dirname(global), { recursive: true });
  const context = { cwd: workspace, home };
  writeFileSync(project, config(".", "../project.sqlite", "cli"));
  const projectConfig = { workspace, stateDb: projectDb, codex: "mock-codex", defaultMode: "cli", scope: "project" };
  assert.deepEqual(await discoverConfig({}, context), projectConfig);
  writeFileSync(global, config(".", "global.sqlite", "app", scratch));
  assert.deepEqual(await discoverConfig({}, context), projectConfig);
  assert.deepEqual(await discoverConfig({ scope: "project" }, context), projectConfig);
  const globalConfig = { workspace, stateDb: globalDb, codex: "mock-codex", defaultMode: "app", scope: "global" };
  assert.deepEqual(await discoverConfig({ scope: "global" }, context), globalConfig);
  writeFileSync(project, "{}");
  assert.deepEqual(await discoverConfig({}, context), globalConfig);
  writeFileSync(project, config(".", "../project.sqlite", "cli"));
  assert.deepEqual(
    await discoverConfig({ "state-db": "../custom.sqlite", codex: "codex-other", "default-mode": "app" }, context),
    { workspace, stateDb: customDb, codex: "codex-other", defaultMode: "app", scope: "explicit" },
  );
  await assert.rejects(discoverConfig({ "state-db": "absent.sqlite", codex: "codex" }, context), /找不到桥接数据库/u);
});

function addTask(
  database,
  {
    id = randomUUID(),
    owner,
    session = "default",
    thread = null,
    cwd = workspace,
    state = "reported",
    writer = null,
    draft = null,
    report = null,
    evidence = null,
  },
) {
  database
    .prepare(
      `INSERT INTO tasks (id, owner, session_name, workspace, thread_id, state, writer_pid, draft_prompt, report, tool_results_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, owner, session, cwd, thread, state, writer, draft, report, evidence);
  return id;
}

test("worktree prune clears only confirmed missing registrations and preserves branches", async (t) => {
  const stateDb = join(scratch, "prune.sqlite");
  const db = core.openDatabase(stateDb);
  t.after(() => db.close());
  const missing = join(scratch, "stale checkout");
  const moved = join(scratch, "stale checkout contents");
  git(workspace, "worktree", "add", "-b", "stale-branch", missing);
  assert.equal(dirname(core.workspacePath(missing)), scratch);
  assert.equal(dirname(moved), scratch);
  renameSync(missing, moved);
  const entries = () => git(workspace, "worktree", "list", "--porcelain");
  const cli = async (...args) => {
    let output = "";
    await runCli(["--state-db", stateDb, "--codex", "mock-codex", "--json", "worktrees", "--prune", ...args], {
      cwd: workspace,
      home,
      stdout: {
        write(data) {
          output += data;
        },
      },
      openService: (config, options) => openTuiService(config, { ...options, reader: { close() {} } }),
    });
    return JSON.parse(output);
  };

  const task = addTask(db, { owner: randomUUID(), cwd: missing, state: "running" });
  await assert.rejects(cli("--yes"), /请等任务结束后再清理/u);
  assert.match(entries(), /branch refs\/heads\/stale-branch/u);
  db.prepare("UPDATE tasks SET state = 'reported' WHERE id = ?").run(task);

  const preview = await cli();
  assert.deepEqual(
    preview.prune_records.map((row) => row.branch),
    ["stale-branch"],
  );
  assert.equal(preview.prune_records[0].path.replaceAll("\\", "/"), missing.replaceAll("\\", "/"));
  assert.match(entries(), /branch refs\/heads\/stale-branch/u);

  // Git also suggests pruning an existing checkout if its .git backlink is missing.
  const liveBacklink = join(linked, ".git");
  const savedBacklink = join(scratch, "secondary-gitfile");
  renameSync(liveBacklink, savedBacklink);
  try {
    await assert.rejects(cli("--yes"), /清理预检包含无法确认的记录/u);
    assert.match(entries(), /branch refs\/heads\/stale-branch/u);
    assert.match(entries(), /branch refs\/heads\/secondary/u);
  } finally {
    renameSync(savedBacklink, liveBacklink);
  }

  const before = git(workspace, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads");
  const removed = await cli("--yes");
  assert.deepEqual(removed.prune_records, preview.prune_records);
  assert.doesNotMatch(entries(), /branch refs\/heads\/stale-branch/u);
  assert.match(entries(), /branch refs\/heads\/secondary/u);
  assert.ok(existsSync(liveBacklink));
  assert.ok(existsSync(moved));
  assert.equal(git(workspace, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"), before);
  assert.match((await cli("--yes")).message, /没有可清理/u);
});

test("CLI model settings migrate old bindings and require an idle session", async (t) => {
  const stateDb = join(scratch, "cli-model.sqlite");
  const owner = randomUUID();
  const thread = randomUUID();
  const legacy = core.openDatabase(stateDb);
  core.saveBinding(legacy, owner, "default", thread, null, workspace, null);
  const task = addTask(legacy, { owner, thread });
  legacy.exec("ALTER TABLE bindings DROP COLUMN cli_model; ALTER TABLE bindings DROP COLUMN cli_effort;");
  legacy.close();

  const db = core.openDatabase(stateDb);
  t.after(() => db.close());
  const binding = () => core.getBinding(db, owner);
  assert.deepEqual(
    [binding().thread_id, binding().workspace, binding().execution_mode, binding().cli_model, binding().cli_effort],
    [thread, workspace, "app", null, null],
  );
  assert.equal(db.prepare("SELECT thread_id FROM tasks WHERE id = ?").get(task).thread_id, thread);
  const reader = {
    close() {},
    async read(method, params) {
      if (method === "thread/read") return { thread: { id: thread, cwd: workspace } };
      if (method === "config/read") {
        assert.equal(params.cwd, workspace);
        return { config: { model_provider: "local" } };
      }
      assert.equal(method, "model/list");
      assert.equal(params.modelProvider, "local");
      return {
        data: [{ id: "model-id", model: "model-slug", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }],
      };
    },
  };
  const cli = async (...args) => {
    let output = "";
    await runCli(["--state-db", stateDb, "--codex", "mock-codex", "--json", ...args], {
      cwd: workspace,
      home,
      stdout: {
        write(data) {
          output += data;
        },
      },
      openService: (config, options) => openTuiService(config, { ...options, reader }),
    });
    return JSON.parse(output);
  };
  await assert.rejects(cli("model", "model-id", "--effort", "invalid"), /does not support reasoning effort/);
  const saved = await cli("model", "model-id", "--effort", "high");
  assert.deepEqual([saved.cli_model, saved.cli_effort, saved.note], ["model-slug", "high", "仅 CLI 生效。"]);
  const reopened = core.openDatabase(stateDb);
  assert.equal(core.getBinding(reopened, owner).cli_model, "model-slug");
  reopened.close();
  const [row] = (await cli("sessions")).sessions;
  assert.deepEqual([row.cli_model, row.cli_effort], ["model-slug", "high"]);
  await cli("mode", "cli");
  assert.deepEqual(
    [binding().execution_mode, binding().cli_model, binding().cli_effort],
    ["cli", "model-slug", "high"],
  );

  db.prepare("UPDATE tasks SET state = 'running' WHERE id = ?").run(task);
  await assert.rejects(cli("model", "--clear"), /请等会话空闲.*有桥接任务尚未结束/u);
  db.prepare("UPDATE tasks SET state = 'reported', writer_pid = ? WHERE id = ?").run(process.pid, task);
  await assert.rejects(cli("model", "--clear"), /请等会话空闲.*Codex CLI 仍占用会话/u);
  db.prepare("UPDATE tasks SET writer_pid = NULL WHERE id = ?").run(task);
  core.saveBinding(db, owner, "default", thread, task, workspace, null, "cli");
  await assert.rejects(cli("model", "--clear"), /请等会话空闲.*等待发送或确认/u);
  assert.deepEqual([binding().cli_model, binding().cli_effort], ["model-slug", "high"]);

  core.saveBinding(db, owner, "default", thread, null, workspace, null, "cli");
  const defaultEffort = await cli("model", "model-id");
  assert.deepEqual([defaultEffort.cli_model, defaultEffort.cli_effort], ["model-slug", null]);
  const cleared = await cli("model", "--clear");
  assert.deepEqual([cleared.cli_model, cleared.cli_effort], [null, null]);
});

test("CLI JSON routes management commands through SQLite, Codex RPC and Git", async (t) => {
  const stateDb = join(scratch, "commands.sqlite");
  const db = core.openDatabase(stateDb);
  t.after(() => db.close());
  const owner = randomUUID();
  const otherOwner = randomUUID();
  const thread = randomUUID();
  const otherThread = randomUUID();
  const report = "AGY_SUMMARY_BEGIN\nOutcome: completed\n中文任务摘要\nAGY_SUMMARY_END\n\n全文";
  core.saveBinding(db, owner, "default", thread, null, workspace, null);
  core.saveBinding(db, otherOwner, "other", otherThread, null, linked, null);
  const reported = addTask(db, { owner, thread, report });
  const reportTask = db.prepare("SELECT * FROM tasks WHERE id = ?").get(reported);
  const { report_file: file } = exportReport(db, scratch, reportTask, "completed");
  const draftId = addTask(db, {
    owner,
    session: "draft",
    state: "awaiting_send",
    draft: encodeDraftSpec("原始长草稿"),
  });
  core.saveBinding(db, owner, "draft", null, draftId, workspace, null);
  const queued = addTask(db, { owner, session: "queued", thread, state: "queued" });
  const opened = [];
  const reader = {
    close() {},
    async read(method, params) {
      switch (method) {
        case "thread/read":
          return {
            thread: {
              id: params.threadId,
              name: params.threadId === thread ? "原会话" : "执行会话",
              cwd: params.threadId === thread ? workspace : linked,
            },
          };
        case "thread/list":
          if (!params.useStateDbOnly) return { data: [] }; // Draft history has not seen the task marker.
          assert.equal(params.cwd, linked);
          assert.ok(params.sourceKinds.includes("exec"));
          return {
            data: [{ id: otherThread, name: "执行会话", cwd: linked, source: "exec", updatedAt: 1700000000 }],
            nextCursor: "next",
          };
        case "config/read":
          assert.equal(params.cwd, workspace);
          return { config: { model_provider: "fake", model: "mock" } };
        case "model/list":
          assert.equal(params.modelProvider, "fake");
          return {
            data: [
              {
                id: "mock-id",
                model: "mock",
                isDefault: true,
                supportedReasoningEfforts: [{ reasoningEffort: "high" }],
              },
            ],
          };
        case "thread/turns/list":
          return { data: [{ id: "turn", status: "completed", items: [{ type: "agentMessage", text: report }] }] };
        default:
          throw new Error(`Unexpected RPC ${method}`);
      }
    },
  };
  const cli = async (...args) => {
    let output = "";
    await runCli(["--state-db", stateDb, "--codex", "mock-codex", "--json", ...args], {
      cwd: workspace,
      home,
      stdout: {
        write(data) {
          output += data;
        },
      },
      openService(config, options) {
        return openTuiService(config, {
          ...options,
          reader,
          async openDesktop(uri) {
            opened.push(uri);
          },
        });
      },
    });
    return JSON.parse(output);
  };
  const sessions = (await cli("sessions")).sessions;
  const session = sessions.find((row) => row.session_name === "default");
  assert.deepEqual([session.name, session.owner_short, session.busy], ["原会话", owner.slice(0, 8), true]);
  assert.ok(session.recent_tasks.some((task) => task.summary === "中文任务摘要"));
  assert.ok(sessions.some((row) => row.workspace === linked));
  const tasks = (await cli("tasks")).tasks;
  assert.equal(tasks.find((task) => task.id === reported).report_file, file);
  assert.equal(tasks.find((task) => task.id === draftId).state, "awaiting_send");
  assert.equal(
    (await cli("threads", "--directory", linked, "--query", "执行")).threads[0].thread_url,
    `codex://threads/${otherThread}`,
  );
  assert.equal(
    (await cli("threads", "--directory", linked, "--query", "不存在", "--cursor", "next")).next_cursor,
    "next",
  );
  const { configured, models } = await cli("models");
  assert.equal(configured.model_provider, "fake");
  assert.deepEqual(models[0].supported_reasoning_efforts, ["high"]);
  assert.equal((await cli("replies", thread)).replies[0].reply, "中文任务摘要");
  const trees = (await cli("worktrees")).worktrees;
  assert.equal(trees.length, 2);
  const other = trees.find((row) => row.path === linked);
  assert.equal(other.ahead_commits, 1);
  assert.equal(other.binding_count, 1);
  assert.equal(other.cleanup_ready, false);
  assert.ok(other.cleanup_blockers.includes("bindings"));

  await assert.rejects(cli("dismiss", queued), /--yes/u);
  assert.equal((await cli("dismiss", queued, "--yes")).state, "dismissed");
  const reopened = await cli("resume", draftId);
  assert.equal(reopened.state, "awaiting_send");
  assert.equal((await cli("resume", draftId)).draft_spec_file, reopened.draft_spec_file);
  assert.equal(opened[0], opened[1]);
  assert.ok(new URL(opened[0]).searchParams.get("prompt").includes(draftId));
  assert.match(reopened.message, /一个窗口/u);
  assert.equal((await cli("dismiss", draftId, "--yes")).state, "cancelled");
  await assert.rejects(cli("resume", draftId), /等待发送/u);
  const target = ["--owner", session.owner_short, "--session", "default"];
  assert.equal((await cli("bind", `codex://threads/${otherThread}`, ...target)).thread_id, otherThread);
  assert.match((await cli("mode", "cli", ...target)).note, /App 队列/u);
  assert.equal((await cli("bind", thread, ...target)).execution_mode, "cli");
  await assert.rejects(cli("unbind", ...target), /--yes/u);
  assert.equal((await cli("unbind", ...target, "--yes")).thread_id, null);
  assert.equal(core.getBinding(db, owner, "default"), undefined);
  assert.equal(core.getBinding(db, otherOwner, "other").thread_id, otherThread);

  const executable = fileURLToPath(new URL("../tui.mjs", import.meta.url));
  const processResult = execFileSync(
    process.execPath,
    [executable, "--state-db", stateDb, "--codex", "mock-codex", "tasks", "--json", "--limit", "1"],
    { cwd: workspace, stdio: "pipe", encoding: "utf8" },
  );
  assert.equal(JSON.parse(processResult).tasks[0].id, queued);
});

test("binding mutations recheck occupancy and snapshots across SQLite connections", async (t) => {
  const stateDb = join(scratch, "races.sqlite");
  const db = core.openDatabase(stateDb);
  t.after(() => db.close());
  const owner = randomUUID();
  const otherOwner = randomUUID();
  const first = randomUUID();
  const target = randomUUID();
  core.saveBinding(db, owner, "default", first, null, workspace, null);
  const saveOther = (pending) => core.saveBinding(db, otherOwner, "other", target, pending, linked, null);
  saveOther(null);
  let duringRead;
  const service = openTuiService(
    { stateDb, workspace, codex: "unused", defaultMode: "app" },
    {
      reader: {
        close() {},
        async read(method, { threadId }) {
          assert.equal(method, "thread/read");
          duringRead?.();
          return { thread: { id: threadId, cwd: linked } };
        },
      },
    },
  );
  t.after(() => service.close());
  const slot = () => service.selectSlot(owner, "default");
  const write = async (name, value) => service.changeBinding(await slot(), name, value);

  const writer = addTask(db, {
    owner: otherOwner,
    session: "other",
    cwd: linked,
    thread: first,
    writer: 999999,
    state: "failed",
  });
  await assert.rejects(write("mode", "cli"), /CLI 仍占用/u);
  assert.equal(db.prepare("SELECT writer_pid FROM tasks WHERE id = ?").get(writer).writer_pid, 999999);
  await assert.rejects(service.dismiss(writer), /CLI 仍占用/u);
  db.prepare("UPDATE tasks SET writer_pid = NULL WHERE id = ?").run(writer);

  saveOther(randomUUID());
  await assert.rejects(write("bind", target), /等待发送或确认/u);
  saveOther(null);
  const localTask = addTask(db, { owner, state: "running" });
  await assert.rejects(write("unbind"), /尚未结束/u);
  db.prepare("UPDATE tasks SET state = 'reported' WHERE id = ?").run(localTask);

  let active;
  duringRead = () => {
    active = addTask(db, { owner: otherOwner, session: "other", cwd: linked, thread: target, state: "running" });
  };
  await assert.rejects(write("bind", target), /尚未结束/u);
  db.prepare("UPDATE tasks SET state = 'reported' WHERE id = ?").run(active);
  duringRead = () => {
    db.prepare("UPDATE bindings SET execution_mode = 'cli' WHERE owner = ?").run(otherOwner);
  };
  await assert.rejects(write("bind", target), /绑定已变更/u);
  const stale = await slot();
  db.prepare("UPDATE bindings SET execution_mode = 'cli' WHERE owner = ?").run(owner);
  await assert.rejects(service.changeBinding(stale, "unbind"), /绑定已变更/u);
  assert.equal(core.getBinding(db, owner).thread_id, first);

  duringRead = undefined;
  assert.equal((await write("bind", target)).thread_id, target);
  assert.equal((await write("mode", "app")).execution_mode, "app");
  assert.equal((await write("unbind")).thread_id, null);
});

test("first-time binding candidates require a saved agydex conversation in scope", async (t) => {
  const stateDb = join(scratch, "first-bind.sqlite");
  const db = core.openDatabase(stateDb);
  t.after(() => db.close());

  const conversationIndex = join(scratch, "conversation-index.sqlite");
  const index = new DatabaseSync(conversationIndex);
  const conversations = new Map();
  const rootOwner = randomUUID();
  const linkedOwner = randomUUID();
  const closedOwner = randomUUID();
  try {
    index.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, agent_name TEXT, parent_conversation_id TEXT,
      last_modified_time INTEGER
    )`);
    const insert = index.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)");
    for (const [owner, directory, agent, status, parent] of [
      [rootOwner, workspace, "agydex", "active", null],
      [linkedOwner, linked, "agydex", "active", null],
      [randomUUID(), workspace, "other-agent", "active", null],
      [randomUUID(), workspace, null, "active", null],
      ["opencode:ses_forged", workspace, "agydex", "idle", null],
      [closedOwner, workspace, "agydex", "idle", null],
      [randomUUID(), scratch, "agydex", "active", null],
      [randomUUID(), workspace, "agydex", "active", rootOwner],
    ]) {
      insert.run(owner, JSON.stringify([pathToFileURL(directory).href]), agent, parent, -conversations.size);
      conversations.set(owner, { status, title: "agydex" });
    }
  } finally {
    index.close();
  }

  const service = openTuiService(
    { stateDb, workspace, codex: "unused", defaultMode: "app" },
    {
      conversationIndex,
      readConversations: async () => conversations,
      reader: { close() {} },
    },
  );
  t.after(() => service.close());
  const candidates = await service.sessions({ includeNew: true });
  assert.deepEqual(
    candidates.map((row) => [row.owner, row.session_name, row.binding]),
    [
      [rootOwner, "default", null],
      [linkedOwner, "default", null],
      [closedOwner, "default", null],
    ],
  );
  assert.deepEqual(await service.sessions(), []);
  assert.equal(db.prepare("SELECT COUNT(*) AS total FROM bindings").get().total, 0);
});

test("OpenCode owners stay case-sensitive and never inherit Antigravity status or archive permission", async (t) => {
  const stateDb = join(scratch, "mixed-hosts.sqlite");
  const db = core.openDatabase(stateDb);
  t.after(() => db.close());
  const owner = "opencode:ses_AbCdE123";
  const other = "opencode:ses_AbCde123";
  const agy = randomUUID();
  const thread = randomUUID();
  core.saveBinding(db, owner, "default", thread, null, workspace, null);
  let probes = 0;
  let status = "idle";
  const service = openTuiService(
    { stateDb, workspace, codex: "unused", defaultMode: "app" },
    {
      readOnly: true,
      reader: {
        close() {},
        async read(_, { threadId }) {
          return { thread: { id: threadId, cwd: workspace, name: "Shared thread" } };
        },
      },
      async readConversations() {
        probes++;
        return new Map([
          [agy, { status, title: "AGY" }],
          [owner.toLowerCase(), { status: "idle", title: "Not an OpenCode conversation" }],
        ]);
      },
    },
  );
  t.after(() => service.close());
  const list = () => service.sessions({ includeAntigravity: true });
  const [only] = await list();
  assert.equal(only.owner_short, "opencode:ses_AbCd");
  await service.refreshAntigravity();
  await assert.rejects(service.checkSessionArchive(only), /OpenCode/u);
  assert.equal(probes, 0);
  await assert.rejects(service.selectSlot("opencode:ses_unknown", "default", { allowNew: true }), /找不到/u);

  core.saveBinding(db, other, "default", randomUUID(), null, workspace, null);
  core.saveBinding(db, agy, "default", thread, null, workspace, null);
  const mixed = await list();
  const legacy = mixed.find((row) => row.owner === agy);
  assert.equal(legacy.antigravity.status, "idle");
  assert.equal(legacy.owner_short, agy.slice(0, 8));
  const openCode = mixed.filter((row) => row.owner !== agy);
  assert.deepEqual(openCode.map((row) => row.owner_short), ["opencode:ses_AbCdE", "opencode:ses_AbCde"]);
  for (const row of openCode) {
    assert.equal(row.antigravity, undefined);
    assert.equal((await service.selectSlot(row.owner_short, "default")).owner, row.owner);
    await assert.rejects(service.checkSessionArchive(row), /OpenCode/u);
  }
  await assert.rejects(service.selectSlot(only.owner_short, "default"), /多个/u);
  assert.equal(probes, 1);
  await service.checkSessionArchive(legacy);
  status = "active";
  await assert.rejects(service.checkSessionArchive(legacy), /Antigravity 对话仍打开/u);
  status = "idle";
  addTask(db, { owner, thread, state: "running" });
  await assert.rejects(service.checkSessionArchive(legacy), /仍有任务/u);
  const snapshot = service.poll("sessions", mixed, 50);
  assert.equal(snapshot.rows.find((row) => row.owner === agy).busy, true);
  assert.equal(snapshot.rows.find((row) => row.owner === owner).antigravity, undefined);

  const monitor = openMonitorData({ workspace, stateDb });
  t.after(() => monitor.close());
  assert.deepEqual(
    monitor.read().managers.map((manager) => manager.label).sort(),
    [`Antigravity · ${agy.slice(0, 8)}`, "OpenCode · ses_AbCdE", "OpenCode · ses_AbCde"],
  );
  const io = terminal(140, 36);
  const ui = runTui(baseUi, { workspace, stateDb }, { ...io, startupView: "monitor", openMonitor: () => monitor });
  t.after(async () => {
    await io.send("\x03");
    await ui;
  });
  await waitFrame(io, /OpenCode · ses_AbCdE/u);
  assert.doesNotMatch(io.frame(), /Antigravity · OpenCode/u);
});

const csiPrefix = "\x1b\\[";
const rowStart = new RegExp(csiPrefix + "(\\d+);1H", "gu");
const cursor = new RegExp(csiPrefix + "(?:(\\d+);1H|(\\d+)G)", "gu");
const csi = new RegExp(csiPrefix + "[0-?]*[ -/]*[@-~]", "gu");

function terminal(columns = 80, rows = 24, settingsFile = join(scratch, "settings", `${randomUUID()}.json`)) {
  const input = new PassThrough();
  input.isTTY = true;
  input.isRaw = false;
  input.setRawMode = (value) => {
    input.isRaw = value;
  };
  const output = new EventEmitter();
  output.isTTY = true;
  output.columns = columns;
  output.rows = rows;
  let screen = "";
  const terminalRows = [];
  const frames = [];
  output.write = (value) => {
    screen += value;
    if (!value.startsWith("\x1b[?2026h")) return;
    frames.push(value);
    const matches = [...value.matchAll(rowStart)];
    for (const [i, match] of matches.entries()) {
      terminalRows[Number(match[1]) - 1] = value.slice(
        match.index,
        matches[i + 1]?.index ?? -"\x1b[0m\x1b[?2026l".length,
      );
    }
    terminalRows.length = output.rows;
  };
  return {
    input,
    output,
    lifecycle: new EventEmitter(),
    settingsFile,
    screen: () => screen,
    frame: () => terminalRows.join(""),
    frames,
    async send(keys) {
      input.write(keys);
      if (keys === "\x1b") await setTimeout(55);
      else await setImmediate();
    },
  };
}

function frameSpans(io) {
  const bytes = io.frame();
  const matches = [...bytes.matchAll(cursor)];
  let row = 1;
  return matches.map(([sequence, y, x], index) => {
    if (y) row = Number(y);
    return {
      x: x ? Number(x) : 1,
      y: row,
      text: bytes.slice(matches[index].index + sequence.length, matches[index + 1]?.index).replace(csi, ""),
    };
  });
}

function pointOn(io, label, inArea = () => true) {
  const spans = frameSpans(io).filter(inArea);
  const span =
    spans.findLast((item) => item.text.trim() === label) ?? spans.findLast((item) => item.text.includes(label));
  assert.ok(span, `可点击文本不存在: ${label}`);
  return { x: span.x + textWidth(span.text.slice(0, span.text.indexOf(label))), y: span.y };
}

async function click(io, label, button = 0, inArea) {
  const { x, y } = pointOn(io, label, inArea);
  await io.send(`\x1b[<${button};${x};${y}M`);
}

function restored(io) {
  assert.equal(io.input.isRaw, false);
  assert.ok(io.screen().includes("\x1b[?2004l\x1b[?1003l\x1b[?1006l\x1b[?25h\x1b[?1049l"));
  assert.equal(io.lifecycle.listenerCount("SIGTERM"), 0);
  assert.equal(io.output.listenerCount("resize"), 0);
}

const baseUi = { sessions: async () => [], stopReading: async () => {} };
function openUi(io, service = baseUi, clipboard, sampleBackground, sampleLogo) {
  return runTui(
    service,
    { workspace, defaultMode: "app" },
    { ...io, clipboard, sampleBackground, sampleLogo, pollInterval: 0 },
  );
}

test("an archived OpenCode row with unknown status stays visible and cannot be hidden", async (t) => {
  const io = terminal(140, 36);
  const stateDb = join(scratch, "archived-opencode.sqlite");
  const owner = "opencode:ses_AbCd123";
  const archivedBridgeSessions = [JSON.stringify([stateDb, owner, "default"])];
  saveSettings(io.settingsFile, { ...defaultSettings, language: "en", startup: "sessions", archivedBridgeSessions });
  const row = {
    owner,
    owner_short: "opencode:ses_AbCd",
    session_name: "default",
    thread_id: randomUUID(),
    name: "OpenCode fixture",
    execution_mode: "cli",
    recent_tasks: [],
    antigravity: { status: "idle" }, // A stale host annotation must not grant archive permission.
    workspace,
  };
  const ui = runTui(
    { ...baseUi, sessions: async () => [row] },
    { workspace, stateDb, defaultMode: "cli" },
    { ...io, pollInterval: 0 },
  );
  t.after(async () => {
    await io.send("\x03");
    await ui;
  });
  await waitFrame(io, /OpenCode fixture/u);
  assert.match(io.frame(), /OpenCode · Open status unknown/u);
  await click(io, "Archive session");
  assert.match(io.frame(), /Could not verify the OpenCode chat is closed/u);
  assert.deepEqual(loadSettings(io.settingsFile).settings.archivedBridgeSessions, archivedBridgeSessions);
});

test("terminal input handles wide graphemes, split SGR reports and command parsing", () => {
  const text = "中Ａa\u0301𠀀👩‍💻";
  assert.equal(textWidth(text), 9);
  assert.equal(clipLine(text, 6), "中Ａa\u0301…");
  assert.equal(clipLine("甲ABC", 1), "…");
  assert.equal(clipLine("\x1b[2J\nA", 20), " [2J A");
  const decoder = inputDecoder();
  assert.deepEqual(decoder.feed(Buffer.from("\x1b[<64;3;")), []);
  assert.deepEqual(decoder.feed(Buffer.from("5M\x1b[A\x1b[<0;3;5m")), [
    { type: "mouse", x: 3, y: 5, button: 64 },
    { type: "key", key: "up" },
    { type: "mouse", x: 3, y: 5, button: 0, release: true },
  ]);
  assert.deepEqual(decoder.feed(Buffer.from("\x1b[M q")), []);
  assert.deepEqual(decoder.feed(Buffer.from("2\x1b[B")), [{ type: "key", key: "down" }]);
  assert.deepEqual(parseTuiCommand("  mode cli  "), { command: "mode", value: "cli" });
  assert.deepEqual(parseTuiCommand("/mode"), { command: "mode", value: undefined });
  assert.deepEqual(parseTuiCommand("/monitor demo"), { command: "monitor", value: "demo" });
  assert.throws(() => parseTuiCommand("/monitor anything"), /参数无效/u);
  assert.throws(() => parseTuiCommand("mode forever"), /mode app/u);
});

test("terminal routes keyboard and SGR events and restores state on quit, signals and uncaught exceptions", async () => {
  const io = terminal();
  const copies = [];
  let sessionsLoaded = 0;
  const ids = Array.from({ length: 8 }, (_, index) => `codex://threads/${index}`);
  const ui = openUi(
    io,
    {
      ...baseUi,
      async sessions() {
        sessionsLoaded++;
        return [];
      },
      async threads() {
        return { threads: ids.map((id, index) => ({ thread_url: id, thread_id: id, name: `中文 ${index}` })) };
      },
      async models() {
        return {
          configured: { model_provider: "mock" },
          models: [{ id: "catalog-id", model: "model-slug", supported_reasoning_efforts: ["high"] }],
        };
      },
    },
    async (value) => {
      copies.push(value);
      return true;
    },
  );
  await setImmediate();
  await io.send("/threads\r");
  await click(io, "中文 1");
  await io.send("\x1b[B");
  await click(io, "复制链接");
  await click(io, "中文 2", 65, (span) => span.y < 9);
  await click(io, "复制链接");
  await io.send("/models\r");
  await click(io, "复制模型 ID");
  await click(io, "复制强度");
  await io.send("\r");
  assert.deepEqual(copies, [ids[2], ids[5], "catalog-id", "model-slug / high"]);
  // Click the first header tab, then exit through the command bar.
  await click(io, "查看会话");
  assert.equal(sessionsLoaded, 2);
  io.input.write("/quit\r");
  await ui;
  restored(io);

  for (const event of ["\x03", "SIGINT", "SIGTERM", "uncaughtExceptionMonitor"]) {
    const terminalIo = terminal();
    const result = openUi(terminalIo);
    await setImmediate();
    if (event === "uncaughtExceptionMonitor") {
      const [signalHandler] = terminalIo.lifecycle.listeners("SIGTERM");
      terminalIo.lifecycle.emit(event, new Error("fatal"));
      restored(terminalIo);
      // Real Node terminates after notifying the monitor. Resolve the fake lifecycle via its captured signal handler.
      signalHandler();
    } else if (event.startsWith("SIG")) {
      terminalIo.lifecycle.emit(event);
    } else {
      terminalIo.input.write(event);
    }
    await result;
    restored(terminalIo);
  }
});

test("all eight palettes paint the viewport correctly, including ANSI and transparent themes", async () => {
  const samples = [
    ["mist-blue", "48;2;11;16;24"],
    ["pink-night", "48;2;23;15;28"],
    ["codex-obsidian", "48;2;11;11;12"],
    ["tokyo-night", "48;2;16;20;35"],
    ["claude-warm", "48;2;28;25;23"],
    ["clean-light", "48;2;247;248;250"],
    ["minimal-ansi", "40"],
    ["transparent", "49", "#123456"],
    ["minimal-ansi", "41", "#aa0000"],
  ];
  for (const [theme, sgr, background = ""] of samples) {
    const io = terminal();
    saveSettings(io.settingsFile, { ...defaultSettings, theme, background });
    const ui = openUi(io);
    await setImmediate();
    for (let row = 1; row <= io.output.rows; row++) {
      assert.ok(io.frame().includes(`\x1b[${row};1H\x1b[0;${sgr}m\x1b[2K`), `${theme} row ${row}`);
    }
    assert.ok(!io.frame().includes("\x1b[7m"));
    if (theme === "transparent") assert.doesNotMatch(io.frame(), /(?:;48;2;|;4[0-7]m)/u);
    if (theme === "minimal-ansi") assert.doesNotMatch(io.frame(), /;[34]8;2;/u);
    await io.send("/quit\r");
    await ui;
    restored(io);
  }
});

test("home renders all six logos and falls back for invalid files and small windows", async () => {
  const custom = join(scratch, "logo.txt");
  const tooLarge = join(scratch, "large-logo.txt");
  const tooTall = join(scratch, "tall-logo.txt");
  writeFileSync(custom, "桥接徽标\n工作区");
  writeFileSync(tooLarge, "x".repeat(8193));
  writeFileSync(tooTall, "x\n".repeat(9));
  for (const { logo, logoFile = "", rows = 34, expected, fallback } of [
    { logo: "braille", expected: /[\u2801-\u28ff]/u },
    { logo: "pixel", expected: /[▀▄█]/u },
    { logo: "block", expected: /AGY × CODEX/u },
    { logo: "minimal", expected: />_ AGY Bridge/u },
    { logo: "hidden" },
    { logo: "custom", logoFile: custom, expected: /桥接徽标/u },
    ...[tooLarge, tooTall, join(scratch, "missing-logo.txt")].map((logoFile) => ({
      logo: "custom",
      logoFile,
      expected: /[\u2801-\u28ff]/u,
      fallback: true,
    })),
    { logo: "braille", rows: 16, expected: />_ AGY Bridge/u },
  ]) {
    const io = terminal(120, rows);
    saveSettings(io.settingsFile, { ...defaultSettings, logo, logoFile });
    const ui = openUi(io);
    await setImmediate();
    const visible = frameSpans(io)
      .filter(({ y }) => y > 2)
      .map((span) => span.text)
      .join("\n");
    if (expected) assert.match(visible, expected);
    else assert.doesNotMatch(visible, /[\u2801-\u28ff]|AGY × CODEX|>_ AGY Bridge/u);
    if (fallback) assert.match(visible, /无法加载自定义徽标/u);
    if (rows < 22) assert.doesNotMatch(visible, /[\u2801-\u28ff]/u);
    await io.send("/quit\r");
    await ui;
  }
});

test("slash menu filters, completes, clicks and routes commands, and themes preview before saving", async () => {
  const io = terminal();
  let modelLoads = 0;
  const ui = openUi(io, {
    ...baseUi,
    async models() {
      modelLoads++;
      return { models: [], configured: { model_provider: "catalog" } };
    },
  });
  await setImmediate();
  const commands =
    "home sessions bind unbind mode threads models worktrees tasks theme settings monitor refresh help quit".split(" ");
  const menu = new Set();
  await io.send("/");
  for (const command of commands) {
    assert.equal(parseTuiCommand(`/${command}`).command, command);
    for (const { text } of frameSpans(io)) if (/^\/[a-z]+$/u.test(text)) menu.add(text.slice(1));
    await io.send("\x1b[B");
  }
  assert.deepEqual([...menu], commands);
  for (const removed of ["filter", "copy", "resume", "dismiss"])
    assert.throws(() => parseTuiCommand(`/${removed}`), /找不到/u);
  await io.send("\x1b");
  await io.send("/mod");
  assert.match(io.frame(), /斜杠命令/u);
  assert.match(io.frame(), /\/models/u);
  assert.doesNotMatch(io.frame(), /\/threads/u);
  await io.send("\x1b[B\t");
  assert.match(io.frame(), /› \/models▏/u);
  await io.send("\r");
  assert.equal(modelLoads, 1);
  assert.match(io.frame(), /提供方 catalog/u);
  await io.send("/sess");
  await click(io, "/sessions");
  assert.match(io.frame(), /切换模式/u);
  await io.send("/theme\r\x1b[B\x1b[B\x1b[B");
  assert.match(io.frame(), /实时预览/u);
  assert.ok(io.frame().includes("\x1b[1;1H\x1b[0;49m"));
  await io.send("\x1b");
  assert.ok(io.frame().includes("\x1b[0;48;2;11;16;24m"));
  assert.equal(existsSync(io.settingsFile), false);
  await io.send("/theme\r\x1b[B\x1b[B\x1b[B\x1b[B\r");
  assert.ok(io.frame().includes("\x1b[0;48;2;16;20;35m"));
  assert.equal(loadSettings(io.settingsFile).settings.theme, "tokyo-night");
  await io.send("/quit\r");
  await ui;
  restored(io);
});

test("settings recover damaged JSON, preview a Hex color, persist options, and update mouse reporting", async () => {
  const io = terminal(120, 34);
  mkdirSync(dirname(io.settingsFile), { recursive: true });
  writeFileSync(io.settingsFile, "{");
  const previous = process.env.AGY_BRIDGE_TUI_CONFIG;
  try {
    process.env.AGY_BRIDGE_TUI_CONFIG = io.settingsFile;
    assert.equal(settingsPath(home), io.settingsFile);
  } finally {
    if (previous === undefined) delete process.env.AGY_BRIDGE_TUI_CONFIG;
    else process.env.AGY_BRIDGE_TUI_CONFIG = previous;
  }
  const ui = openUi(io);
  await setImmediate();
  assert.match(io.frame(), /已使用默认设置/u);
  await io.send("/settings\r");
  await click(io, "背景底色");
  await io.send("#12abef");
  assert.ok(io.frame().includes("\x1b[0;48;2;18;171;239m"));
  assert.equal(readFileSync(io.settingsFile, "utf8"), "{");
  await io.send("\x1b");
  assert.ok(io.frame().includes("\x1b[0;48;2;11;16;24m"));
  await click(io, "背景底色");
  await io.send("#12abef\r");
  await click(io, "界面与语言");
  await click(io, "启动视图");
  await io.send("\x1b[B\r");
  await click(io, "首页快捷按钮");
  await click(io, "列表密度");
  await io.send("\x1b[B\r");
  const before = io.screen().length;
  await click(io, "终端鼠标");
  assert.ok(io.screen().slice(before).includes("\x1b[?1003l\x1b[?1006l"));
  assert.equal(loadSettings(io.settingsFile).settings.mouse, false);
  await click(io, "终端鼠标");
  assert.equal(loadSettings(io.settingsFile).settings.mouse, false);
  await io.send("\r");
  assert.ok(io.screen().slice(before).includes("\x1b[?1006h\x1b[?1003h"));
  assert.deepEqual(JSON.parse(readFileSync(io.settingsFile, "utf8")), {
    ...defaultSettings,
    background: "#12abef",
    startup: "sessions",
    homeButtons: false,
    density: "compact",
  });
  await io.send("/quit\r");
  await ui;
  const again = terminal(120, 34, io.settingsFile);
  const restarted = openUi(again);
  await setImmediate();
  assert.ok(again.frame().includes("\x1b[0;48;2;18;171;239m"));
  assert.match(again.frame(), /切换模式/u);
  await again.send("/settings\r");
  await click(again, "重置与关于");
  await click(again, "恢复默认设置");
  assert.deepEqual(loadSettings(again.settingsFile).settings, defaultSettings);
  await again.send("/quit\r");
  await restarted;
  restored(again);
});

function assertFrameFits(io) {
  const spans = frameSpans(io);
  assert.deepEqual(
    [...new Set(spans.map((row) => row.y))],
    Array.from({ length: io.output.rows }, (_, i) => i + 1),
  );
  for (const { x, y, text } of spans) {
    assert.ok(x >= 1 && x + textWidth(text) - 1 < io.output.columns, `越界 ${y}:${x} ${text}`);
  }
}

test("home, slash menu, settings and all business views stay within 80×24 and 120×36 terminals", async () => {
  const session = {
    name: "**项目会话** " + "汉Ａ𠀀a\u0301👩‍💻".repeat(20),
    thread_id: randomUUID(),
    execution_mode: "cli",
    session_name: "default",
    owner_short: "abcdefgh",
    busy: false,
    recent_tasks: [],
    workspace,
  };
  for (const [columns, rows] of [
    [80, 24],
    [120, 36],
  ]) {
    const io = terminal(columns, rows);
    const ui = openUi(io, {
      ...baseUi,
      async sessions() {
        return [session];
      },
      async tasks() {
        return [];
      },
      async worktrees() {
        return { worktrees: [] };
      },
      async threads() {
        return { threads: [] };
      },
      async models() {
        return { configured: {}, models: [] };
      },
    });
    await setImmediate();
    assert.match(io.frame(), /已绑定 1/u);
    const composer = pointOn(io, "› 输入 / 查看命令，或点击顶部入口…");
    assert.equal(composer.y, rows - 3);
    const art = frameSpans(io).filter(
      (span) => /^[ █]+$/u.test(span.text) && span.text.includes("█") && textWidth(span.text) === 35,
    );
    assert.equal(art.length, 7);
    assert.ok(Math.abs(art[0].x - 36 + 35 - (columns + 1) / 2) <= 1);
    assert.ok(Math.abs((art[0].y + art.at(-1).y) / 2 - (rows - 9) / 2) <= 1);
    assert.equal(pointOn(io, "+ agydex").x, 3);
    assert.equal(pointOn(io, "绑定会话").x, 5);
    assert.ok(pointOn(io, "Tips:").y > art.at(-1).y + 1);
    const composerLeft = frameSpans(io).find((span) => span.y === rows - 4 && span.text.startsWith("╭"));
    assert.ok(Math.abs(composerLeft.x + (textWidth(composerLeft.text) - 1) / 2 - (columns + 1) / 2) <= 1);
    assertFrameFits(io);
    await io.send("/");
    assertFrameFits(io);
    await io.send("settings\r");
    assert.match(io.frame(), /徽标预览/u);
    assertFrameFits(io);
    await click(io, "查看会话");
    assert.match(io.frame(), /项目会话/u);
    assert.doesNotMatch(io.frame(), /\*\*项目会话\*\*/u);
    const chip = pointOn(io, "[CLI]");
    const status = pointOn(io, "空闲");
    assert.equal(chip.y, status.y);
    assert.ok(chip.x < status.x);
    assert.ok(frameSpans(io).some((span) => span.y === 4 && span.x === 3 && span.text.startsWith("╭")));
    assertFrameFits(io);
    for (const view of ["tasks", "threads", "models", "worktrees", "help"]) {
      await io.send(`/${view}\r`);
      assertFrameFits(io);
    }
    await io.send("\x03");
    await ui;
    restored(io);
  }
});

test("command previews unwrap known launch shells and preserve the inner command", () => {
  for (const [raw, expected] of [
    [windowsShell("npm run build"), "npm run build"],
    [excerpt(windowsShell("npm run build"), 80), "npm run build"],
    [
      String.raw`"C:\Program Files\PowerShell\7\pwsh.exe" -NoLogo -Command "cmd.exe /d /s /c npm run build"`,
      "npm run build",
    ],
    ["powershell -NoProfile -Command 'git status --short'", "git status --short"],
    ["pwsh -NoProfile -c 'git status'", "git status"],
    ['bash -lc \'printf "%s" "two words"\'', 'printf "%s" "two words"'],
    ["cmd.exe /c git-bash -lc 'npm run build'", "npm run build"],
    [
      String.raw`cmd.exe /s /c ""C:\Program Files\tool.exe" "two words""`,
      String.raw`"C:\Program Files\tool.exe" "two words"`,
    ],
    ['pwsh -NoProfile -Command ""', 'pwsh -NoProfile -Command ""'],
    ["bash -lc ' '", "bash -lc ' '"],
    ["bash verify.sh --format json", "bash verify.sh --format json"],
    ['node -c "two words.mjs"', 'node -c "two words.mjs"'],
  ])
    assert.equal(displayCommand(raw), expected, raw);
});

test("workbench shows cleaned saved task evidence, keeping the CLI output shape", async (t) => {
  const stateDb = join(scratch, "overview.sqlite");
  const db = core.openDatabase(stateDb);
  const owner = randomUUID();
  const thread = randomUUID();
  core.saveBinding(db, owner, "default", thread, null, workspace, null);
  const addHistory = (summary, evidence) =>
    addTask(db, {
      owner,
      thread,
      evidence,
      report: `AGY_SUMMARY_BEGIN\nOutcome: completed\n${summary}\nAGY_SUMMARY_END\n\nFull text.`,
    });
  addHistory("OldTask");
  addHistory("Damaged", "{invalid json");
  addHistory("Legacy", JSON.stringify([{ command: "git status", exit_code: 0 }]));
  const id = addHistory(
    "Newest",
    JSON.stringify({
      version: 1,
      command_count: 1,
      tool_results: [{ command: windowsShell("node --check app.mjs"), exit_code: 7, output: "large output omitted" }],
      changed_files: {
        entries: [
          { path: "src/app.mjs", kind: "update" },
          { path: "src/old.mjs", move_path: "src/new.mjs" },
        ],
      },
    }),
  );
  const { report_file: reportFile } = exportReport(
    db,
    scratch,
    db.prepare("SELECT * FROM tasks WHERE id = ?").get(id),
    "completed",
  );
  writeFileSync(join(workspace, "overview-dirty.txt"), "fixture");
  db.close();
  const service = openTuiService(
    { workspace, defaultMode: "app", stateDb, codex: "mock" },
    {
      readOnly: true,
      reader: {
        close() {},
        async read(method, params) {
          assert.equal(method, "thread/read");
          assert.equal(params.includeTurns, false);
          return { thread: { id: thread, cwd: workspace, name: "Working chat" } };
        },
      },
    },
  );
  t.after(() => service.close());
  const [cliSession] = await service.sessions();
  assert.equal(cliSession.branch, undefined);
  assert.equal(cliSession.recent_tasks[0].evidence, undefined);
  assert.equal((await service.tasks(1))[0].evidence, undefined);
  const io = terminal(120, 36);
  saveSettings(io.settingsFile, { ...defaultSettings, language: "en" });
  const ui = openUi(io, service);
  await io.send("/sessions\r");
  await waitFrame(io, /node --check app\.mjs/u);
  for (const expected of [
    "Working chat",
    "codex://threads/",
    " · main",
    "[App] · Idle",
    "Recent tasks",
    "Newest",
    "Legacy",
    "Damaged",
    "[exit 7] node --check app.mjs",
    "[exit 0] git status",
    "src/app.mjs",
    "src/old.mjs → src/new.mjs",
    "Some tool records could not be read",
  ]) {
    assert.ok(io.frame().includes(expected), `Missing ${expected}`);
  }
  assert.doesNotMatch(io.frame(), /OldTask|large output omitted|WindowsApps|git-bash/u);
  const labels = frameSpans(io).map((span) => span.text.trim());
  assert.deepEqual(
    labels.filter((label) => ["Change binding", "Switch mode", "Unbind"].includes(label)),
    ["Change binding", "Switch mode", "Unbind"],
  );
  assert.ok(!labels.some((label) => ["Details", "Recent", "Actions", "Paste link", "Replies"].includes(label)));
  await io.send("/tasks\r");
  await waitFrame(io, /Summary Newest/u);
  assert.match(io.frame(), /Bridge session default/u);
  assert.match(io.frame(), /Reported · .*\[App\]/u);
  assert.ok(io.frame().includes(reportFile.slice(0, 30)));
  assert.match(io.frame(), /\[exit 7\] node --check app\.mjs/u);
  assert.doesNotMatch(io.frame(), /WindowsApps|git-bash/u);
  assert.match(io.frame(), /src\/app\.mjs/u);
  io.output.columns = 80;
  io.output.rows = 24;
  io.output.emit("resize");
  await waitFrame(io, /Scroll information/u);
  await click(io, "Scroll information", 65);
  assert.match(io.frame(), /src\/app\.mjs/u);
  assertFrameFits(io);
  await io.send("/worktrees\r");
  await waitFrame(io, /Scroll information/u);
  await click(io, "Scroll information", 65);
  assert.match(io.frame(), /Dirty files/u);
  assert.match(io.frame(), /overview-dirty\.txt/u);
  assert.match(io.frame(), /1 bound/u);
  assert.match(io.frame(), /Occupants/u);
  assert.ok(io.frame().includes(owner.slice(0, 8)));
  await io.send("/quit\r");
  await ui;
  restored(io);
});

test("idle panels poll SQLite only, preserve input and selection, and clear the unrefed timer on exit", async (t) => {
  const stateDb = join(scratch, "polling.sqlite");
  const writer = core.openDatabase(stateDb);
  const owner = randomUUID();
  const thread = randomUUID();
  core.saveBinding(writer, owner, "main", thread, null, workspace, null);
  const task = addTask(writer, { owner, session: "main", thread, report: "Ledger task" });
  let rpcReads = 0;
  let ticks = 0;
  const config = { workspace, stateDb, defaultMode: "app", codex: "mock", scope: "project" };
  const service = openTuiService(config, {
    readOnly: true,
    reader: {
      close() {},
      async read(_, { threadId }) {
        rpcReads++;
        return { thread: { id: threadId, cwd: workspace, name: threadId === thread ? "Ledger chat" : "Second chat" } };
      },
    },
  });
  let stopUi;
  t.after(async () => {
    try {
      await stopUi?.();
    } finally {
      await service.close();
      writer.close();
    }
  });
  const poll = service.poll;
  service.poll = (...args) => {
    ticks++;
    return poll(...args);
  };

  const trace = join(scratch, "poll-git-events.jsonl");
  const gitTrace = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  t.after(() => {
    if (gitTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = gitTrace;
  });
  const pollInterval = 25;
  const schedule = globalThis.setInterval;
  const cancel = globalThis.clearInterval;
  let timer;
  let cleared = false;
  t.mock.method(globalThis, "setInterval", (callback, delay, ...args) => {
    const handle = schedule(callback, delay, ...args);
    if (delay === pollInterval) timer = handle;
    return handle;
  });
  t.mock.method(globalThis, "clearInterval", (handle) => {
    if (timer && handle === timer) cleared = true;
    return cancel(handle);
  });

  const io = terminal(120, 36);
  const ui = runTui(service, config, { ...io, pollInterval });
  stopUi = async () => {
    await io.send("\x03");
    await ui;
  };
  await waitFrame(io, /project \/ main · 项目配置/u);
  await waitFrame(io, /已绑定 1/u);
  assert.equal(timer.hasRef(), false);
  const frames = io.frames.length;
  const initialTicks = ticks;
  const initialReads = rpcReads;
  const initialTrace = readFileSync(trace, "utf8");
  await setTimeout(4 * pollInterval);
  assert.ok(ticks > initialTicks);
  assert.equal(io.frames.length, frames);

  await io.send("/");
  const modalTicks = ticks;
  core.saveBinding(writer, owner, "second", randomUUID(), null, workspace, null);
  await setTimeout(4 * pollInterval);
  assert.equal(ticks, modalTicks);
  assert.match(io.frame(), /斜杠命令/u);
  assert.match(io.frame(), /已绑定 1/u);
  await io.send("\x1b");
  await waitFrame(io, /已绑定 2/u);
  assert.equal(rpcReads, initialReads);
  assert.equal(readFileSync(trace, "utf8"), initialTrace);

  await io.send("/sessions\r");
  await waitFrame(io, /Ledger chat/u);
  await click(io, "Ledger chat", 0, (span) => span.x < 64);
  const sessionReads = rpcReads;
  const sessionTrace = readFileSync(trace, "utf8");
  const saveEvidence = (command) =>
    writer.prepare("UPDATE tasks SET tool_results_json = ? WHERE id = ?").run(
      JSON.stringify({
        version: 1,
        tool_results: [{ command, exit_code: 0 }],
        changed_files: { entries: [{ path: "src/polled.mjs", kind: "update" }] },
      }),
      task,
    );
  await io.send("Ledger");
  const editingTicks = ticks;
  saveEvidence("node --check polled.mjs");
  core.saveBinding(writer, owner, "aaa", randomUUID(), null, workspace, null);
  await setTimeout(4 * pollInterval);
  assert.equal(ticks, editingTicks);
  assert.match(io.frame(), /› Ledger▏/u);
  assert.doesNotMatch(io.frame(), /polled\.mjs/u);
  await io.send("\x1b");
  await waitFrame(io, /node --check polled\.mjs/u);
  assert.match(io.frame(), /src\/polled\.mjs/u);
  assert.match(io.frame(), /m2\/3/u);
  assert.ok(paintedRows(io.frames.at(-1)).length < io.output.rows);
  const sessionFrames = io.frames.length;
  addTask(writer, { owner: randomUUID(), cwd: join(scratch, "other project") });
  await setTimeout(4 * pollInterval);
  assert.equal(io.frames.length, sessionFrames);
  assert.equal(rpcReads, sessionReads);
  assert.equal(readFileSync(trace, "utf8"), sessionTrace);

  await io.send("/tasks\r");
  await waitFrame(io, /node --check polled\.mjs/u);
  const tasksTrace = readFileSync(trace, "utf8");
  saveEvidence("node --test polling.mjs");
  await waitFrame(io, /node --test polling\.mjs/u);
  assert.equal(readFileSync(trace, "utf8"), tasksTrace);
  assert.equal(rpcReads, sessionReads);
  await io.send("\x03");
  await ui;
  assert.ok(cleared);
  restored(io);
});

function paintedRows(bytes) {
  return [...bytes.matchAll(rowStart)].map((match) => Number(match[1]));
}

test("monitor reads SQLite and valid heartbeats, and emits each transition without changing the database", async (t) => {
  const stateDb = join(scratch, "star-tree.sqlite");
  const db = core.openDatabase(stateDb);
  t.after(() => db.close());
  const owner = randomUUID();
  const thread = randomUUID();
  core.saveBinding(
    db,
    owner,
    "star",
    thread,
    null,
    linked,
    { repo_root: workspace, path: linked, branch: "feature/star" },
    "cli",
  );
  const id = addTask(db, { owner, session: "star", thread, cwd: linked, state: "dispatching", writer: process.pid });
  addTask(db, { owner: randomUUID(), session: "outside", cwd: join(scratch, "unrelated"), state: "running" });
  db.prepare("UPDATE tasks SET execution_mode = 'cli' WHERE id = ?").run(id);
  const readVersion = db.prepare("PRAGMA data_version");
  const version = readVersion.get().data_version;
  const data = openMonitorData({ workspace, stateDb });
  t.after(() => data.close());
  const now = Date.now();
  const selected = () => data.read(now).managers[0].workers[0];
  assert.equal(data.read(now).managers.length, 1);
  assert.equal(selected().branch, "feature/star");
  assert.equal(selected().threadCode, thread.slice(0, 8));
  assert.equal(data.read(now).events.at(-1).type, "dispatch");

  const directory = join(scratch, "live-progress");
  mkdirSync(directory, { recursive: true });
  const file = join(directory, `${id}.json`);
  const progress = {
    plan: { steps: [{ step: "Build", status: "inProgress" }] },
    active_operations: [{ type: "commandExecution", summary: excerpt(windowsShell("npm run build"), 80) }],
    command_count: 1,
    changed_files: { entries: [{ path: "src/star.mjs" }] },
  };
  const writeHeartbeat = (pid, timestamp) =>
    writeFileSync(
      file,
      JSON.stringify({
        task_id: id,
        owner,
        session_name: "star",
        thread_id: thread,
        writer_pid: pid,
        updated_at: new Date(timestamp).toISOString(),
        progress,
      }),
    );
  db.prepare("UPDATE tasks SET state = 'running' WHERE id = ?").run(id);
  writeHeartbeat(process.pid, now - 60_000);
  assert.equal(selected().progress, null);
  assert.equal(data.read(now).events.at(-1).type, "working");
  writeHeartbeat(process.pid + 1, now);
  assert.equal(selected().progress, null);

  const worker = spawn(process.execPath, ["-e", ""], { windowsHide: true });
  await once(worker, "exit");
  const setWriter = db.prepare("UPDATE tasks SET writer_pid = ? WHERE id = ?");
  setWriter.run(worker.pid, id);
  writeHeartbeat(worker.pid, now);
  assert.equal(selected().progress, null);
  setWriter.run(process.pid, id);
  writeHeartbeat(process.pid, now);
  assert.equal(selected().progress.operations[0].summary, "npm run build");
  assert.deepEqual(selected().progress.files, ["src/star.mjs"]);
  assert.ok(data.read(now).events.some((event) => event.type === "operation" && event.label === "npm run build"));
  const stable = data.read(now);
  writeHeartbeat(process.pid, now + 100);
  assert.equal(data.read(now + 100), stable);

  db.prepare("UPDATE tasks SET state = 'waiting_approval', approvals_json = ? WHERE id = ?").run(
    '[{"type":"command"}]',
    id,
  );
  assert.equal(selected().attention, "等待批准命令");
  assert.equal(data.read(now).events.at(-1).type, "attention");
  db.prepare(
    "UPDATE tasks SET state = 'reported', writer_pid = NULL, report = ?, tool_results_json = ? WHERE id = ?",
  ).run(
    "AGY_SUMMARY_BEGIN\nOutcome: completed\nStar verified\nAGY_SUMMARY_END\n\nFull report",
    JSON.stringify({
      version: 1,
      command_count: 4,
      tool_results: [{ command: windowsShell("npm run build"), exit_code: 0, output: "Private output" }],
      changed_files: { entries: [{ path: "src/star.mjs" }] },
    }),
    id,
  );
  assert.equal(data.read(now).events.at(-1).type, "report");
  assert.equal(selected().progress, null);
  assert.equal(selected().report.summary, "Star verified");
  assert.equal(selected().report.commandCount, 4);
  assert.equal(selected().report.commands[0].command, "npm run build");
  assert.doesNotMatch(JSON.stringify(data.read(now)), /Private output|WindowsApps|git-bash/u);
  assert.equal(readVersion.get().data_version, version);
});

test("star tree animates both directions, shows live bubbles, and sleeps at idle in the terminal", async (t) => {
  const timers = new Map();
  const interval = globalThis.setInterval;
  const clear = globalThis.clearInterval;
  t.mock.method(globalThis, "setInterval", (job, delay, ...args) => {
    if (![41, 17].includes(delay)) return interval(job, delay, ...args);
    const handle = {
      job,
      unref() {
        this.unrefed = true;
        return this;
      },
    };
    timers.set(delay, handle);
    return handle;
  });
  t.mock.method(globalThis, "clearInterval", (handle) => {
    for (const [delay, timer] of timers) {
      if (timer === handle) {
        timers.delete(delay);
        return;
      }
    }
    if (handle?.unrefed !== true) clear(handle);
  });

  let now = Date.now();
  let opens = 0;
  let closes = 0;
  let reads = 0;
  let snapshot;
  const sample = (state, fields = {}, event) => {
    const worker = {
      id: "star",
      label: "star-map",
      branch: "feature/star",
      directory: workspace,
      session: "star",
      mode: "cli",
      state,
      startedAt: now - 84000,
      ...fields,
    };
    snapshot = {
      managers: [
        {
          id: "manager",
          label: "Antigravity · fixture",
          workspace: "project",
          workers: [worker],
          runningCount: Number(state === "running"),
          attentionCount: Number(Boolean(worker.attention)),
        },
      ],
      events: event ? [{ id: event, type: event, workerId: "star", managerId: "manager", time: now }] : [],
    };
  };
  const io = terminal(120, 36);
  saveSettings(io.settingsFile, { ...defaultSettings, theme: "transparent" });
  sample("idle");
  const ui = runTui(
    baseUi,
    { workspace, defaultMode: "app" },
    {
      ...io,
      pollInterval: 0,
      monitorPollInterval: 41,
      animationInterval: 17,
      monitorClock: () => now,
      openMonitor() {
        opens++;
        return {
          read() {
            reads++;
            return snapshot;
          },
          close() {
            closes++;
          },
        };
      },
    },
  );
  t.after(async () => {
    await io.send("\x03");
    await ui;
  });
  await setImmediate();
  await click(io, "实时监控", 0, (span) => span.y === 2);
  await waitFrame(io, /star-map/u);
  assert.match(io.frame(), /1 个对话 · 1 个会话 · 0 运行中 · 0 待确认/u);
  assert.match(io.frame(), /会话详情/u);
  assert.ok(timers.get(41).unrefed);
  assert.equal(timers.has(17), false);
  const before = io.frames.length;
  timers.get(41).job();
  assert.equal(io.frames.length, before);

  sample("dispatching", {}, "dispatch");
  timers.get(41).job();
  assert.match(io.frame(), /派发任务至 star-map/u);
  const row = () => pointOn(io, "star-map", (span) => span.x < 50).y;
  const particle = (direction) => pointOn(io, direction, (span) => span.y === row() && span.x > 5 && span.x < 15);
  const first = particle("▶").x;
  now += 700;
  timers.get(17).job();
  assert.ok(particle("▶").x > first);
  assert.ok(timers.get(17).unrefed);
  assert.ok(io.frames.at(-1).startsWith("\x1b[?2026h"));
  assert.ok(paintedRows(io.frames.at(-1)).length < io.output.rows);

  sample(
    "running",
    {
      progress: {
        plan: { steps: [{ step: "核对改动", status: "inProgress" }] },
        operations: [
          { type: "commandExecution", summary: "npm run build" },
          { type: "fileChange", summary: "Files changed: 3" },
        ],
        commandCount: 6,
        files: ["src/star.mjs"],
      },
    },
    "operation",
  );
  timers.get(41).job();
  assert.match(io.frame(), /❯ npm run build/u);
  assert.match(io.frame(), /修改 3 个文件/u);
  assert.match(io.frame(), /01:24/u);
  assert.match(io.frame(), /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);
  assertFrameFits(io);
  const grip = pointOn(io, "↔");
  await io.send(`\x1b[<0;${grip.x};${grip.y}M\x1b[<32;115;${grip.y}M\x1b[<0;115;${grip.y}m`);
  assert.ok(pointOn(io, "↔").x > grip.x);
  io.output.columns = 80;
  io.output.rows = 24;
  io.output.emit("resize");
  await setImmediate();
  assert.match(io.frame(), /❯ npm run build/u);
  assertFrameFits(io);

  sample("waiting_approval", { attention: "等待批准命令" }, "attention");
  timers.get(41).job();
  assert.match(io.frame(), /等待批准命令/u);
  sample(
    "reported",
    { report: { summary: "验证通过", commandCount: 6, fileCount: 4, commands: [], files: [] } },
    "report",
  );
  timers.get(41).job();
  assert.match(io.frame(), /最近结果/u);
  assert.match(io.frame(), /已回报结果/u);
  const returning = particle("◀").x;
  now += 750;
  timers.get(17).job();
  assert.ok(particle("◀").x < returning);
  now += reportGlowMs;
  timers.get(17).job();
  assert.equal(timers.has(17), false);
  assert.match(io.frame(), /空闲/u);

  await click(io, "演示回放");
  assert.equal(closes, 1);
  assert.equal(timers.has(41), false);
  assert.equal(timers.has(17), true);
  const beforeDemo = reads;
  now += 5500;
  timers.get(17).job();
  assert.match(io.frame(), /等待批准命令/u);
  assert.equal(reads, beforeDemo);
  assertFrameFits(io);
  await click(io, "暂停动画");
  assert.equal(timers.has(17), false);
  assert.match(io.frame(), /动画已暂停/u);
  await click(io, "返回实时");
  await waitFrame(io, /star-map/u);
  assert.equal(opens, 2);
  await io.send("/monitor demo\r");
  assert.match(io.frame(), /调度星图 · 演示回放/u);
  assert.equal(timers.has(17), true);
  await io.send("/quit\r");
  await ui;
  assert.doesNotMatch(io.screen(), /经理|员工|老板|拍板|战报/u);
  assert.equal(timers.size, 0);
  assert.equal(closes, 2);
  restored(io);
});

test("synchronized frame writer sends only changed rows and invalidates on theme, wallpaper or width changes", () => {
  const writes = [];
  const present = frameWriter({ write: (bytes) => writes.push(bytes) });
  const frame = { columns: 120, surface: "mist-blue", rows: ["line one", "line two", "line three"] };
  present(frame);
  present({ ...frame, rows: [...frame.rows] });
  assert.equal(writes.length, 1);
  assert.deepEqual(paintedRows(writes[0]), [1, 2, 3]);
  const difference = { ...frame, rows: ["line one", "new text", "line three"] };
  present(difference);
  assert.deepEqual(paintedRows(writes[1]), [2]);
  assert.ok(writes[1].startsWith("\x1b[?2026h"));
  assert.ok(writes[1].endsWith("\x1b[?2026l"));
  const theme = { ...difference, surface: "pink-night" };
  present(theme);
  assert.deepEqual(paintedRows(writes[2]), [1, 2, 3]);
  const wallpaper = { ...theme, image: {} };
  present(wallpaper);
  assert.deepEqual(paintedRows(writes[3]), [1, 2, 3]);
  present({ ...wallpaper, columns: 80, rows: ["first", "second"] });
  assert.deepEqual(paintedRows(writes[4]), [1, 2]);
});

test("home composer changes one row and resizing or choosing a theme paints the full viewport", async () => {
  const io = terminal(120, 36);
  const ui = openUi(io);
  await waitFrame(io, /project \/ main/u);
  await io.send("拼音");
  assert.equal(paintedRows(io.frames.at(-1)).length, 1);
  assert.match(io.frames.at(-1), /拼音/u);
  await io.send("\x1b");
  io.output.columns = 80;
  io.output.rows = 24;
  io.output.emit("resize");
  await setImmediate();
  assert.deepEqual(
    paintedRows(io.frames.at(-1)),
    Array.from({ length: 24 }, (_, index) => index + 1),
  );
  await io.send("/theme\r");
  await io.send("\x1b[B");
  assert.deepEqual(
    paintedRows(io.frames.at(-1)),
    Array.from({ length: 24 }, (_, index) => index + 1),
  );
  assert.match(io.frame(), /48;2;23;15;28/u);
  await io.send("\x03");
  await ui;
  restored(io);
});

test("settings renders real theme swatches, live preview, toggles and slider controls", async () => {
  const io = terminal(120, 36);
  const ui = openUi(io);
  await setImmediate();
  await click(io, "设置");
  assert.match(io.frame(), /设置中心 \/SETTINGS/u);
  assert.match(io.frame(), /实时预览/u);
  assert.match(io.frame(), /38;2;155;213;255;[^m]*m█/u);
  assert.match(io.frame(), /✓/u);
  assert.match(io.frame(), /− timeout: 30/u);
  assert.match(io.frame(), /\+ timeout: 60/u);
  assert.match(io.frame(), /徽标预览/u);
  assert.match(io.frame(), /▀/u);
  await click(io, "樱粉夜色");
  assert.match(io.frame(), /48;2;23;15;28/u);
  assert.equal(existsSync(io.settingsFile), false);
  await click(io, "保存主题");
  assert.equal(loadSettings(io.settingsFile).settings.theme, "pink-night");
  await click(io, "背景壁纸");
  const slider = frameSpans(io).filter((span) => span.text === "━" || span.text === "●");
  const endpoint = slider.filter((span) => span.y === pointOn(io, "图片亮度").y).at(-1);
  assert.ok(endpoint);
  await io.send(`\x1b[<0;${endpoint.x};${endpoint.y}M`);
  assert.equal(loadSettings(io.settingsFile).settings.brightness, 40);
  await io.send("\x1b[D");
  assert.equal(loadSettings(io.settingsFile).settings.brightness, 28);
  await click(io, "界面与语言");
  assert.match(io.frame(), /\[● 开启\]/u);
  await click(io, "首页快捷按钮");
  assert.match(io.frame(), /\[○ 关闭\]/u);
  assert.equal(loadSettings(io.settingsFile).settings.homeButtons, false);
  assertFrameFits(io);
  await io.send("/quit\r");
  await ui;
});

test("wide workbench drags, clamps, persists and double-clicks to reset the split", async () => {
  const io = terminal(120, 36);
  const session = {
    name: "桌面工作台",
    thread_id: randomUUID(),
    execution_mode: "app",
    session_name: "default",
    owner_short: "abcdef12",
    recent_tasks: [{ state: "reported", summary: "记录可查" }],
    workspace,
    busy: false,
  };
  const service = {
    ...baseUi,
    async sessions() {
      return [session];
    },
  };
  const ui = openUi(io, service);
  await setImmediate();
  await click(io, "查看会话");
  assert.match(io.frame(), /主列表 55% · 详情面板 45%/u);
  assert.match(io.frame(), new RegExp(csiPrefix + "0;1?;?38;2;155;213;255;48;2;32;53;75;1m 查看会话 ", "u"));
  assert.match(io.frame(), /记录可查/u);
  const grip = pointOn(io, "↔");
  await io.send(`\x1b[<0;${grip.x};${grip.y}M\x1b[<32;117;${grip.y}M`);
  assert.match(io.frame(), /主列表 70% · 详情面板 30%/u);
  assert.equal(existsSync(io.settingsFile), false);
  await io.send(`\x1b[<0;117;${grip.y}m`);
  assert.equal(loadSettings(io.settingsFile).settings.splitRatio, 70);
  const right = pointOn(io, "↔");
  await io.send(`\x1b[<0;${right.x};${right.y}M\x1b[<32;3;${right.y}M\x1b[<0;3;${right.y}m`);
  assert.match(io.frame(), /主列表 30% · 详情面板 70%/u);
  assert.equal(loadSettings(io.settingsFile).settings.splitRatio, 30);
  await io.send("/quit\r");
  await ui;
  const again = terminal(120, 36, io.settingsFile);
  const restarted = openUi(again, service);
  await setImmediate();
  await click(again, "查看会话");
  assert.match(again.frame(), /主列表 30% · 详情面板 70%/u);
  const left = pointOn(again, "↔");
  const tap = `\x1b[<0;${left.x};${left.y}M\x1b[<0;${left.x};${left.y}m`;
  await again.send(tap + tap);
  assert.match(again.frame(), /主列表 55% · 详情面板 45%/u);
  assert.equal(loadSettings(again.settingsFile).settings.splitRatio, 55);
  assertFrameFits(again);
  await again.send("\x03");
  await restarted;
  restored(again);
});

test("binding wizard pastes or selects a Codex thread and shows mode and unbind confirmations", async () => {
  const io = terminal();
  saveSettings(io.settingsFile, { ...defaultSettings, theme: "transparent" });
  const existing = randomUUID();
  const target = randomUUID();
  const slot = {
    name: "空闲对话",
    owner_short: "abcdefgh",
    session_name: "default",
    busy: false,
    thread_id: existing,
    execution_mode: "app",
    recent_tasks: [],
    workspace,
  };
  const blocked = { ...slot, name: "忙碌对话", busy: true, session_name: "other" };
  const unbound = { ...slot, name: "未配置会话", thread_id: null, session_name: "fresh" };
  const writes = [];
  const ui = openUi(io, {
    ...baseUi,
    async sessions() {
      return [slot, blocked, unbound];
    },
    async threads() {
      return { threads: [{ name: "目标 Codex 会话", thread_id: target, thread_url: `codex://threads/${target}` }] };
    },
    async changeBinding(chosen, action, value) {
      assert.equal(chosen, slot);
      writes.push([action, value]);
      return { message: "保存完成", note: action === "mode" ? "下次会回退到 App 队列。" : undefined };
    },
  });
  await setImmediate();
  await click(io, "查看会话");
  assert.match(io.frame(), /已绑定 2/u);
  assert.match(io.frame(), /m1\/2/u);
  assert.doesNotMatch(io.frame(), /未配置会话/u);
  assert.match(io.frame(), /38;2;237;245;255;49m忙碌对话/u);
  assert.match(io.frame(), /38;2;173;194;220;49m1\/2/u);
  assert.match(io.frame(), /38;2;98;124;154;49m╭/u);
  assert.match(io.frame(), /48;2;28;49;72m +/u);
  await click(io, "绑定会话", 0, (span) => span.y === 2);
  assert.match(io.frame(), /目标 Codex 会话/u);
  await click(io, "目标 Codex 会话", 0, (span) => span.y < 9);
  await io.send("\r");
  assert.match(io.frame(), /选择未绑定的桥接会话/u);
  assert.match(io.frame(), /fresh +· +abcdefgh/u);
  assert.doesNotMatch(io.frame(), /空闲对话|忙碌对话|未配置会话/u);
  await io.send("\x1b");
  await click(io, "查看会话");
  await click(io, "更换绑定");
  assert.match(io.frame(), /更换绑定 · default/u);
  assert.match(io.frame(), /48;2;16;25;37m│ {64}│/u);
  assert.match(io.frame(), /48;2;32;53;75m {64}/u);
  assert.match(io.frame(), /浏览 Codex 会话/u);
  assertFrameFits(io);
  await click(io, "粘贴链接或 UUID");
  const link = `codex://threads/${target}`;
  await io.send(`\x1b[200~${link}\x1b[201~\r`);
  await click(io, "更换绑定");
  await click(io, "浏览 Codex 会话");
  await click(io, "目标 Codex 会话", 0, (span) => span.y < 9);
  await io.send("\r");
  await click(io, "查看会话");
  await click(io, "显示未绑定 (1)");
  assert.match(io.frame(), /隐藏未绑定/u);
  await click(io, "fresh", 0, (span) => span.y < 10);
  await click(io, "绑定会话", 0, (span) => span.y > 2);
  assert.match(io.frame(), /绑定 fresh/u);
  assert.match(io.frame(), /浏览 Codex 会话/u);
  assert.match(io.frame(), /粘贴链接或 UUID/u);
  await io.send("\x1b");
  await click(io, "隐藏未绑定");
  assert.doesNotMatch(io.frame(), /fresh/u);
  await io.send("/");
  assert.match(io.frame(), /斜杠命令/u);
  assert.match(io.frame(), /48;2;16;25;37m│ {64}│/u);
  assertFrameFits(io);
  await io.send("\x1b");
  await io.send("/home\r");
  await io.send("/mode\r");
  await io.send("\r\x1b[B\r");
  assert.match(io.frame(), /回退到 App 队列/u);
  await io.send("/unbind\r");
  await io.send("\r");
  assert.match(io.frame(), /解绑 default/u);
  assert.equal(writes.length, 3);
  await io.send("\x1b[B\r");
  assert.deepEqual(writes, [
    ["bind", link],
    ["bind", target],
    ["mode", "cli"],
    ["unbind", undefined],
  ]);
  await io.send("/quit\r");
  await ui;
});

test("ordinary input never dispatches shortcuts and Tab reaches the persistent top buttons", async () => {
  const io = terminal();
  const session = {
    name: "中文会话",
    thread_id: randomUUID(),
    execution_mode: "app",
    session_name: "default",
    owner_short: "abcd1234",
    busy: false,
    recent_tasks: [],
    workspace,
  };
  let writes = 0;
  const ui = openUi(io, {
    ...baseUi,
    async sessions() {
      return [session];
    },
    async worktrees() {
      return { worktrees: [] };
    },
    async changeBinding() {
      writes++;
    },
  });
  await setImmediate();
  for (const label of ["绑定会话", "查看会话", "Worktree", "设置", "实时监控"]) assert.equal(pointOn(io, label).y, 2);
  await io.send("qumbjk123F中文");
  assert.match(io.frame(), /› qumbjk123F中文▏/u);
  await io.send("\r");
  assert.match(io.frame(), /输入 \/ 打开命令菜单/u);
  assert.equal(io.input.isRaw, true);
  await io.send("\x1b");
  await io.send("\t\x1b[C\r");
  assert.match(io.frame(), /中文会话/u);
  await io.send("qumbjk2026中文");
  assert.match(io.frame(), /› qumbjk2026中文▏/u);
  assert.match(io.frame(), /没有匹配记录/u);
  await io.send("\x1b");
  await io.send("中文");
  await io.send("\x1b[D\x1b[3~");
  assert.match(io.frame(), /› 中▏/u);
  assert.match(io.frame(), /中文会话/u);
  assert.equal(writes, 0);
  await click(io, "Worktree");
  assert.match(io.frame(), /工作树检查与失效记录/u);
  await click(io, "设置");
  assert.match(io.frame(), /徽标预览/u);
  await io.send("/q\r");
  assert.equal(io.input.isRaw, true);
  assert.match(io.frame(), /› \/quit▏/u);
  await io.send("\r");
  await ui;
  restored(io);
});

test("language switches live, localizes actions and confirmations, and persists on restart", async () => {
  const io = terminal();
  const session = {
    name: "Test chat",
    thread_id: randomUUID(),
    execution_mode: "cli",
    session_name: "default",
    owner_short: "abcd1234",
    busy: false,
    recent_tasks: [],
    workspace,
  };
  const service = {
    ...baseUi,
    async sessions() {
      return [session];
    },
  };
  const ui = openUi(io, service);
  await setImmediate();
  await click(io, "设置");
  await click(io, "界面");
  await click(io, "语言 / Language");
  await io.send("\x1b[B");
  assert.match(io.frame(), /Language \/ 语言/u);
  assert.equal(pointOn(io, "Bind").y, 2);
  assert.equal(existsSync(io.settingsFile), false);
  await io.send("\r");
  assert.equal(loadSettings(io.settingsFile).settings.language, "en");
  await click(io, "Sessions");
  assert.match(io.frame(), /Idle/u);
  await click(io, "Unbind");
  assert.match(io.frame(), /Unbind default/u);
  await io.send("\r");
  assert.match(io.frame(), /Cancelled/u);
  await io.send("/hel");
  assert.match(io.frame(), /Show keyboard shortcuts/u);
  await io.send("\r");
  assert.match(io.frame(), /Type \/quit or press Ctrl\+C to quit/u);
  await io.send("\x1b");
  await io.send("/monitor demo\r");
  assert.match(io.frame(), /Dispatch map · Demo playback/u);
  assert.match(io.frame(), /1 Chat · 3 Sessions · 0 Running · 0 Pending/u);
  assert.match(io.frame(), /Session Details/u);
  assert.doesNotMatch(io.frame(), /\b(?:managers?|workers?)\b|latest report|needs attention/iu);
  assert.match(io.frame(), /Pause animation/u);
  await io.send("/quit\r");
  await ui;
  const again = terminal(80, 24, io.settingsFile);
  const restarted = openUi(again);
  await setImmediate();
  assert.equal(pointOn(again, "Settings").y, 2);
  await again.send("\x03");
  await restarted;
  restored(again);
});

function writeBmp(file) {
  const bmp = Buffer.alloc(70);
  bmp.write("BM");
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(2, 18);
  bmp.writeInt32LE(2, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  for (const offset of [54, 57, 62, 65]) Buffer.from([50, 100, 200]).copy(bmp, offset);
  writeFileSync(file, bmp);
}

async function waitFrame(io, match) {
  const deadline = Date.now() + 8000;
  while (!match.test(io.frame()) && Date.now() < deadline) await setTimeout(25);
  assert.ok(match.test(io.frame()), `Missing frame pattern: ${match}`);
}

function writeRgbaPng(file, width, height, bytes) {
  const chunk = (name, body) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(body.length);
    const data = Buffer.concat([Buffer.from(name), body]);
    const check = Buffer.alloc(4);
    check.writeUInt32BE(crc32(data));
    return Buffer.concat([length, data, check]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const rows = Buffer.alloc(height * (width * 4 + 1));
  const pixels = Buffer.from(bytes);
  for (let row = 0; row < height; row++) {
    pixels.copy(rows, row * (width * 4 + 1) + 1, row * width * 4, (row + 1) * width * 4);
  }
  writeFileSync(
    file,
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", header),
      chunk("IDAT", deflateSync(rows)),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

function assertLogoHalves(io) {
  const lines = io.frame().split(new RegExp("(?=" + csiPrefix + "\\d+;1H)", "u"));
  const row = lines.find((line) => line.includes("38;2;255;0;0;49m▀"));
  assert.ok(row, "上实下透：用 ▀ 保留透明下半格");
  const topOnly = new RegExp(csiPrefix + "(\\d+)G" + csiPrefix + "0;38;2;255;0;0;49m▀", "u").exec(row);
  assert.ok(topOnly);
  const x = Number(topOnly[1]);
  assert.ok(!row.includes(`\x1b[${x - 1}G`), "全透：不写入该单元格");
  assert.ok(row.includes(`\x1b[${x + 1}G\x1b[0;38;2;0;255;0;49m▄`), "上透下实：用 ▄ 保留透明上半格");
  assert.ok(row.includes(`\x1b[${x + 2}G\x1b[0;38;2;0;0;255;48;2;255;255;0m▀`), "上下皆实：分别写入前景和背景");
}

test("custom RGBA logo paints all four half-block states in settings and Home and caches by file version and size", async () => {
  const file = join(scratch, "桥 $() & [透明].png");
  const pixels = [
    201, 31, 73, 127, 255, 0, 0, 255, 215, 99, 11, 0, 0, 0, 255, 255, 201, 31, 73, 0, 20, 50, 100, 0, 0, 255, 0, 128,
    255, 255, 0, 255,
  ];
  writeRgbaPng(file, 4, 2, pixels);
  const scaled = await sampleLogoImage(file, 2, 2);
  assert.deepEqual([scaled.width, scaled.height, scaled.pixels.length], [2, 1, 8]);
  assert.ok([scaled.pixels[3], scaled.pixels[7]].some((alpha) => alpha > 0 && alpha < 255));
  const io = terminal(120, 36);
  saveSettings(io.settingsFile, { ...defaultSettings, theme: "transparent" });
  const samples = [];
  const ui = openUi(io, baseUi, undefined, undefined, async (path, width, height, options) => {
    samples.push([path, width, height]);
    return sampleLogoImage(path, width, height, options);
  });
  await setImmediate();
  await click(io, "设置");
  await click(io, "徽标样式");
  await click(io, "自定义徽标");
  await io.send(`\x1b[200~${file}\x1b[201~\r`);
  await waitFrame(io, /38;2;255;0;0;49m▀/u);
  assertLogoHalves(io);
  assert.equal(loadSettings(io.settingsFile).settings.logoFile, file);
  assertFrameFits(io);
  await io.send("\x1b");
  assertLogoHalves(io);
  assert.match(io.frame(), /█/u);
  assertFrameFits(io);
  assert.deepEqual(samples, [[file, 28, 20]]);

  await setTimeout(275);
  pixels[6] = 255;
  writeRgbaPng(file, 4, 2, pixels);
  await io.send("x");
  await waitFrame(io, /38;2;255;0;255;49m▀/u);
  assert.equal(samples.length, 2);
  io.output.columns = 80;
  io.output.rows = 24;
  io.output.emit("resize");
  await setImmediate();
  await waitFrame(io, /38;2;255;0;255;49m▀/u);
  assert.deepEqual(samples.at(-1), [file, 28, 18]);
  assertFrameFits(io);
  await io.send("\x03");
  await ui;
  restored(io);
});

test("one opaque logo half preserves the adjacent wallpaper pixel", () => {
  const image = { width: 1, height: 2, colors: Uint32Array.of(0x123456, 0x654321) };
  const frame = createCanvas(5, 1, defaultSettings, image);
  frame.halfBlock(1, 2, "#ff0000", undefined, "base");
  frame.halfBlock(1, 3, undefined, "#00ff00", "base");
  const [row] = frame.finish().rows;
  assert.ok(row.includes("\x1b[2G\x1b[0;38;2;255;0;0;48;2;101;67;33m▀"));
  assert.ok(row.includes("\x1b[3G\x1b[0;38;2;0;255;0;48;2;18;52;86m▄"));
});

test("missing, damaged and oversized logo images fall back, and ANSI mode skips the decoder", async () => {
  const broken = join(scratch, "broken-logo.png");
  const oversized = join(scratch, "oversized-logo.png");
  writeFileSync(broken, "Not a PNG");
  writeFileSync(oversized, "");
  truncateSync(oversized, 20 * 1024 * 1024 + 1);
  for (const [logoFile, theme, message] of [
    [join(scratch, "missing-logo.png"), "mist-blue", /找不到徽标图片/u],
    [broken, "mist-blue", /徽标图片格式无效/u],
    [oversized, "mist-blue", /徽标图片超过 20 MiB/u],
    [broken, "minimal-ansi", /ANSI compatibility mode uses the Braille logo/u],
  ]) {
    const io = terminal(120, 36);
    saveSettings(io.settingsFile, {
      ...defaultSettings,
      theme,
      logo: "custom",
      logoFile,
      language: theme === "minimal-ansi" ? "en" : "zh-CN",
    });
    let calls = 0;
    const ui = openUi(io, baseUi, undefined, undefined, (...args) => {
      calls++;
      return sampleLogoImage(...args);
    });
    await waitFrame(io, message);
    assert.match(io.frame(), /[\u2801-\u28ff]/u);
    if (theme === "minimal-ansi") assert.equal(calls, 0);
    assertFrameFits(io);
    await io.send("/quit\r");
    await ui;
    restored(io);
  }
});

test("background decodes a local image, caches samples and makes a copyable transparent terminal snippet", async () => {
  const file = join(scratch, "图片 $() & [本地].bmp");
  writeBmp(file);
  const io = terminal(120, 36);
  const copies = [];
  const samples = [];
  const ui = openUi(
    io,
    baseUi,
    async (value) => {
      copies.push(value);
      return true;
    },
    async (path, width, height, options) => {
      samples.push([path, width, height]);
      return sampleImage(path, width, height, options);
    },
  );
  await setImmediate();
  await click(io, "设置");
  await click(io, "背景壁纸");
  await click(io, "背景图片路径");
  await io.send(`\x1b[200~${file}\x1b[201~\r`);
  await waitFrame(io, /48;2;36;18;9m/u);
  assert.match(io.frame(), /38;2;36;18;9;48;2;36;18;9m▀/u);
  assert.deepEqual(samples.at(-1), [file, 120, 72]);
  assertFrameFits(io);
  await io.send("/home\r");
  await click(io, "设置");
  await click(io, "背景壁纸");
  assert.equal(samples.length, 1);
  await click(io, "图片亮度");
  await io.send("\x1b[C");
  await waitFrame(io, /48;2;56;28;14m/u);
  assert.equal(samples.length, 2);
  io.output.columns = 80;
  io.output.rows = 24;
  io.output.emit("resize");
  await setImmediate();
  await waitFrame(io, /48;2;56;28;14m/u);
  assert.deepEqual(samples.at(-1), [file, 80, 48]);
  assertFrameFits(io);
  await click(io, "高清终端背景配置");
  await io.send("\r");
  await waitFrame(io, /backgroundImageStretchMode/u);
  assert.match(io.frame(), /48;2;16;25;37m│ {64}│/u);
  assert.doesNotMatch(io.frame(), /48;2;56;28;14m/u);
  await click(io, "复制配置片段");
  assert.deepEqual(JSON.parse(copies[0]), {
    backgroundImage: file,
    backgroundImageOpacity: 0.28,
    backgroundImageStretchMode: "uniformToFill",
  });
  assert.equal(loadSettings(io.settingsFile).settings.theme, "transparent");
  await io.send("\x1b");
  assert.ok(io.frame().includes("\x1b[1;1H\x1b[0;49m"));
  assert.match(io.frame(), /38;2;98;124;154;49m│ +│/u);
  assert.doesNotMatch(io.frame(), /48;2;16;25;37m/u);
  await io.send("/theme\r\x1b[A\r");
  await click(io, "清除背景图片");
  assert.doesNotMatch(io.frame(), /48;2;56;28;14m/u);
  await click(io, "背景图片路径");
  await io.send(`\x1b[200~${join(scratch, "missing.bmp")}\x1b[201~\r`);
  await waitFrame(io, /找不到背景图片/u);
  assert.equal(io.input.isRaw, true);
  await io.send("/quit\r");
  await ui;
  restored(io);
});

test("agydex and its alias point at the same entry, and a zero-argument launch discovers the caller's project", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
  assert.equal(pkg.bin.agydex, "./tui.mjs");
  assert.equal(pkg.bin["agy-bridge"], pkg.bin.agydex);
  assert.equal(lock.packages[""].bin.agydex, "tui.mjs");
  const caller = join(scratch, "agydex zero args");
  const currentState = join(scratch, "agydex.sqlite");
  core.openDatabase(currentState).close();
  mkdirSync(join(caller, ".agents"), { recursive: true });
  writeFileSync(
    join(caller, ".agents", "mcp_config.json"),
    JSON.stringify({
      mcpServers: { codex_bridge: { args: ["mcp.cjs", ".", currentState, "unused"] } },
    }),
  );
  const preload = join(scratch, "terminal-preload.mjs");
  const isolated = join(scratch, "agydex-settings.json");
  const isolatedHome = join(scratch, "launcher-home");
  const globalConfig = join(isolatedHome, ".gemini", "config", "mcp_config.json");
  const globalState = join(scratch, "launcher-global.sqlite");
  core.openDatabase(globalState).close();
  mkdirSync(dirname(globalConfig), { recursive: true });
  writeFileSync(
    globalConfig,
    JSON.stringify({
      mcpServers: { codex_bridge: { args: ["mcp.cjs", ".", globalState, "unused", "cli"] } },
    }),
  );
  writeFileSync(
    preload,
    `
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
os.homedir = () => ${JSON.stringify(isolatedHome)};
syncBuiltinESMExports();
process.env.AGY_BRIDGE_TUI_CONFIG = ${JSON.stringify(isolated)};
process.stdout.isTTY = true;
process.stdin.isTTY = true;
process.stdin.isRaw = false;
process.stdin.setRawMode = enabled => { process.stdin.isRaw = enabled; };
process.stdin.resume = () => {
  setImmediate(() => process.stdin.emit("data", Buffer.from("/quit\\r")));
  return process.stdin;
};
`,
  );
  const launcher = fileURLToPath(new URL("../" + pkg.bin.agydex, import.meta.url));
  const bytes = execFileSync(process.execPath, ["--import", pathToFileURL(preload).href, launcher], {
    cwd: caller,
    stdio: "pipe",
    encoding: "utf8",
    timeout: 8000,
  });
  assert.match(bytes, /agydex zero args/u);
  assert.match(bytes, /项目配置/u);
  assert.match(bytes, /查看会话/u);
  assert.ok(bytes.includes("\x1b[?1049l"));
  const monitor = execFileSync(process.execPath, ["--import", pathToFileURL(preload).href, launcher, "monitor"], {
    cwd: caller,
    stdio: "pipe",
    encoding: "utf8",
    timeout: 8000,
  });
  assert.match(monitor, /调度星图 · 本地实时/u);
  assert.ok(monitor.includes("\x1b[?1049l"));
  const absent = join(scratch, "monitor-demo-no-database.sqlite");
  const demo = execFileSync(
    process.execPath,
    ["--import", pathToFileURL(preload).href, launcher, "monitor", "--demo", "--state-db", absent],
    { cwd: caller, stdio: "pipe", encoding: "utf8", timeout: 8000 },
  );
  assert.match(demo, /调度星图 · 演示回放/u);
  assert.ok(demo.includes("\x1b[?1049l"));
  assert.equal(existsSync(absent), false);
  for (const path of ["../monitor.mjs", "../monitor/", "../src/live-monitor.mjs"]) {
    assert.equal(existsSync(new URL(path, import.meta.url)), false);
  }
});
