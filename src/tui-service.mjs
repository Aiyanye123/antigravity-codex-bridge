import { execFile } from "node:child_process";
import { lstatSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import core from "../core.cjs";
import { listCodexModels, listCodexThreads, readCodexModel, validateModelOverrides } from "./codex-discovery.mjs";
import { prepareAppDraft } from "./draft-specs.mjs";
import { hasStagedAttachments } from "./attachments.mjs";
import {
  managedChild,
  managedDirectory,
  readTaskFileIdentity,
  sameTaskFileIdentity,
  taskFileIdentity,
  taskFileLocation,
} from "./managed-files.mjs";
import { excerpt, outcomePrefixLimit, parseOutcome, recentReplies } from "./receipt.mjs";
import { decodeTurnEvidence } from "./turn-evidence.mjs";
import { ambiguousTaskMatchDetail, dismissTask, ongoing, refreshTask, worktreeOccupancy } from "./task-state.mjs";
import {
  assertMissingWorktreePruneIdle,
  inspectWorktree,
  planMissingWorktreePrune,
  pruneMissingWorktreeRecords,
  repository,
  worktreeOverview,
} from "./worktree.mjs";
import { displayCommand } from "./tui-command.mjs";
import { assertConversationClosed, isOpenCodeOwner, ownerCodes } from "./tui-owner.mjs";

const {
  bindingWorktree,
  defaultSession,
  getBinding,
  migrateBindingCliSettings,
  sameWorkspace,
  saveBinding,
  saveBindingCliSettings,
  threadIdFrom,
  transaction,
  workspacePath,
} = core;
const busyStates = [...ongoing];
const stateParams = busyStates.map(() => "?").join(", ");
const taskColumns = `id, owner, session_name, workspace, thread_id, execution_mode, state, created_at, updated_at,
  substr(detail, 1, 500) AS detail, substr(report, 1, ${outcomePrefixLimit + 1}) AS report_prefix`;
export const cliFallbackNote = "如果 Codex App 仍占用此会话，下次符合条件的派单会自动回退到 App 队列。";
export const draftNote = "已重开原草稿，请仅在一个窗口点发送。";
export const dismissNote = "已停止跟踪。已派出的任务可能仍在 Codex 中运行。";
const changed = "绑定已变更，请刷新列表后重试。";
const run = promisify(execFile);

function inside(root, directory) {
  const path = relative(root, directory);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function knownPath(directory) {
  if (!directory || !isAbsolute(directory)) return null;
  try {
    return workspacePath(directory);
  } catch {
    return resolve(directory);
  }
}

function parseThread(value) {
  try {
    return threadIdFrom(value);
  } catch {
    throw new Error("请输入完整的 Codex 会话链接或 UUID。");
  }
}

function compact(text, limit = 240) {
  return excerpt((text ?? "").replace(/\s+/gu, " ").trim(), limit).replaceAll("\n", " ");
}

async function listAntigravityConversations(cwd) {
  const conversations = new Map();
  try {
    const executable = process.platform === "win32" ? "agy.exe" : "agy";
    const { stdout } = await run(executable, ["conversations", "list", "--limit", "0"], {
      cwd,
      windowsHide: true,
      timeout: 3000,
      maxBuffer: 4 * 1024 * 1024,
    });
    for (const line of stdout.split(/\r?\n/u)) {
      const match =
        /^\s*([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})\s+\S+\s+\S+\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+(active|idle)(?:\s+(.*))?$/iu.exec(
          line,
        );
      if (!match) continue;
      const [, id, status, title] = match;
      conversations.set(id.toLowerCase(), {
        status: status.toLowerCase(),
        title: title === "(untitled)" ? "" : compact(title, 120),
      });
    }
  } catch {
    // Unknown conversation status keeps the session visible and blocks archiving.
  }
  return conversations;
}

function conversationWorkspace(workspaceUris, scope) {
  let uris;
  try {
    uris = JSON.parse(workspaceUris);
  } catch {
    return null;
  }
  if (!Array.isArray(uris)) return null;
  for (const uri of uris) {
    if (typeof uri !== "string" || !uri.startsWith("file:")) continue;
    let directory;
    try {
      directory = fileURLToPath(uri);
    } catch {
      continue;
    }
    if (scope.includes({ workspace: directory })) return directory;
  }
  return null;
}

function agydexConversations(indexPath, conversations, scope) {
  if (!conversations.size) return [];

  let index;
  try {
    index = new DatabaseSync(indexPath, { readOnly: true });
    const rows = index
      .prepare(
        `SELECT conversation_id, workspace_uris FROM conversation_summaries
      WHERE agent_name COLLATE BINARY = 'agydex' AND coalesce(parent_conversation_id, '') = ''
      ORDER BY last_modified_time DESC`,
      )
      .iterate();
    const eligible = [];
    for (const row of rows) {
      const owner = row.conversation_id?.toLowerCase();
      if (isOpenCodeOwner(owner) || !conversations.has(owner)) continue;
      const directory = conversationWorkspace(row.workspace_uris, scope);
      if (directory) eligible.push({ owner, workspace: directory });
    }
    return eligible;
  } catch {
    // Only a confirmed agent match may add a first-time binding candidate.
    return [];
  } finally {
    index?.close();
  }
}

function reportPath(stateRoot, task) {
  const { bucket, short, full } = taskFileLocation(task);
  const directory = managedDirectory(stateRoot, ["reports", bucket]);
  if (!directory) return null;
  for (const name of [full, short]) {
    const file = managedChild(directory, name);
    const identity = readTaskFileIdentity(file, lstatSync(file, { throwIfNoEntry: false }), bucket, name);
    if (sameTaskFileIdentity(identity, taskFileIdentity(task))) return file;
  }
  return null;
}

function taskSummary(
  stateRoot,
  { report_prefix: report, detail, tool_results_json: json, ...task },
  findReport = reportPath,
) {
  const result = parseOutcome(task.state, report);
  return {
    ...task,
    detail: compact(detail),
    outcome: result?.outcome ?? null,
    summary: compact(result?.summary || detail || report),
    report_file: findReport(stateRoot, task),
    ...(json !== undefined && { evidence: taskEvidence(json) }),
  };
}

function taskEvidence(json) {
  try {
    const stored = decodeTurnEvidence(json);
    if (!stored) return null;
    return {
      commands: (stored.tool_results ?? [])
        .filter((item) => typeof item?.command === "string")
        .map((item) => ({
          command: compact(displayCommand(item.display_command || item.command), 160),
          exit_code: item.exit_code,
        })),
      files: (stored.changed_files?.entries ?? []).filter((item) => typeof item?.path === "string"),
      truncated: stored.command_count > stored.tool_results?.length || Boolean(stored.changed_files?.truncated),
    };
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) return { unreadable: true };
    throw error;
  }
}

function relatedBindings(database, threadIds) {
  return database
    .prepare(
      `
    SELECT * FROM bindings WHERE thread_id IN (SELECT value FROM json_each(?)) ORDER BY owner, session_name
  `,
    )
    .all(threadIds);
}

function busyReasons(database, owner, sessionName, threadIds) {
  const inScope = "((owner = ? AND session_name = ?) OR thread_id IN (SELECT value FROM json_each(?)))";
  const inputs = [owner, sessionName, threadIds];
  const blockers = database
    .prepare(
      `
    SELECT
      EXISTS(SELECT 1 FROM bindings WHERE pending_task_id IS NOT NULL AND ${inScope}) AS pending,
      EXISTS(SELECT 1 FROM tasks WHERE writer_pid IS NOT NULL AND ${inScope}) AS writer,
      EXISTS(SELECT 1 FROM tasks WHERE ${inScope} AND state IN (${stateParams})) AS active
  `,
    )
    .get(...inputs, ...inputs, ...inputs, ...busyStates);
  const reasons = [];
  if (blockers.pending) reasons.push("有首个任务等待发送或确认");
  if (blockers.writer) reasons.push("Codex CLI 仍占用会话，请回到原桥接会话处理");
  if (blockers.active) reasons.push("有桥接任务尚未结束");
  return reasons;
}

function assertIdle(database, owner, sessionName, threadIds, message) {
  const reasons = busyReasons(database, owner, sessionName, threadIds);
  if (reasons.length) throw new Error(`${message} ${reasons.join("。")}。`);
}

export function openTuiService(
  config,
  {
    readOnly = false,
    reader,
    openDesktop = core.startDesktop,
    readConversations = listAntigravityConversations,
    conversationIndex = join(homedir(), ".gemini", "antigravity-cli", "conversation_summaries.db"),
  } = {},
) {
  if (!statSync(config.stateDb, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`找不到桥接数据库 ${config.stateDb}`);
  }
  const database = new DatabaseSync(config.stateDb, { readOnly });
  try {
    database.exec("PRAGMA busy_timeout = 1000");
    database.prepare("SELECT execution_mode, workspace, worktree_path FROM bindings LIMIT 0");
    database.prepare(`SELECT ${taskColumns}, writer_pid, draft_prompt FROM tasks LIMIT 0`);
  } catch (error) {
    database.close();
    throw new Error("无法读取桥接数据库。请确认所选数据库由当前版本的桥接器使用。", { cause: error });
  }
  try {
    if (!readOnly) migrateBindingCliSettings(database);
  } catch (error) {
    database.close();
    throw error;
  }
  reader ??= new core.CodexReader(config.codex, { cwd: config.workspace });
  const stateRoot = dirname(config.stateDb);
  let cachedScope;
  let threadNames = new Map();
  let conversations = new Map();
  let hasAntigravitySessions = false;
  let pollDb;
  let dataVersion;
  let lastPoll;

  async function workspaceScope() {
    const repo = await repository(config.workspace).catch((error) => {
      if (error.code === "ENOENT" && error.path === "git") return null;
      throw error;
    });
    const roots = [config.workspace];
    const branches = [];
    for (const tree of repo?.trees ?? []) {
      const directory = knownPath(tree.path);
      if (!directory || tree.bare) continue;
      branches.push({ directory, branch: tree.branch });
      if (!inside(directory, config.workspace)) roots.push(directory);
    }
    branches.sort((a, b) => b.directory.length - a.directory.length);
    const paths = new Map();
    const locate = (directory, local) => {
      if (!directory || !isAbsolute(directory)) return null;
      if (paths.has(directory)) return paths.get(directory);
      if (local) return resolve(directory);
      const path = knownPath(directory);
      paths.set(directory, path);
      return path;
    };
    cachedScope = {
      roots,
      branch(directory, local) {
        const path = locate(directory, local);
        if (!path) return null;
        return branches.find((tree) => inside(tree.directory, path))?.branch ?? null;
      },
      includes(row, local) {
        return [row.workspace, row.worktree_path].some((path) => {
          const directory = locate(path, local);
          return directory && roots.some((root) => inside(root, directory));
        });
      },
    };
    return cachedScope;
  }

  async function readThread(threadId) {
    const { thread } = await reader.read("thread/read", { threadId, includeTurns: false });
    if (thread?.id !== threadId || !thread.cwd) throw new Error("找不到带本地工作目录的 Codex 会话。");
    return { directory: workspacePath(thread.cwd), title: compact(thread.name, 120) };
  }

  function bindingRows(db = database, onlyBound = false) {
    return db
      .prepare(
        `
      SELECT binding.*, coalesce(binding.workspace, draft.workspace, (
        SELECT workspace FROM tasks WHERE owner = binding.owner AND session_name = binding.session_name
        ORDER BY rowid DESC LIMIT 1
      )) AS known_workspace
      FROM bindings AS binding LEFT JOIN tasks AS draft ON draft.id = binding.pending_task_id AND draft.owner = binding.owner
      ${onlyBound ? "WHERE binding.thread_id IS NOT NULL" : ""}
      ORDER BY owner, session_name
    `,
      )
      .all();
  }

  function slots(scope, { db = database, includeDetails = false, local = false, discovered = [] } = {}) {
    const result = [];
    const seen = new Set();
    const add = (owner, sessionName, binding, directory) => {
      const ids = JSON.stringify(binding?.thread_id ? [binding.thread_id] : []);
      const reasons = busyReasons(db, owner, sessionName, ids);
      result.push({
        owner,
        session_name: sessionName,
        binding,
        workspace: directory,
        thread_id: binding?.thread_id ?? null,
        execution_mode: binding?.execution_mode ?? config.defaultMode,
        cli_model: binding?.cli_model ?? null,
        cli_effort: binding?.cli_effort ?? null,
        busy: reasons.length > 0,
        busy_reasons: reasons,
        ...(includeDetails && { branch: scope.branch(directory, local) ?? binding?.worktree_branch }),
      });
    };
    for (const { known_workspace: directory, ...binding } of bindingRows(db)) {
      seen.add(JSON.stringify([binding.owner, binding.session_name]));
      if (!scope.includes({ ...binding, workspace: directory }, local)) continue;
      add(binding.owner, binding.session_name, binding, directory);
    }
    const history = db.prepare("SELECT owner, session_name, workspace FROM tasks ORDER BY rowid DESC").iterate();
    for (const task of history) {
      const key = JSON.stringify([task.owner, task.session_name]);
      if (!seen.has(key) && scope.includes(task, local)) {
        seen.add(key);
        add(task.owner, task.session_name, null, task.workspace);
      }
    }
    for (const { owner, workspace } of discovered) {
      if (!seen.has(JSON.stringify([owner, defaultSession]))) add(owner, defaultSession, null, workspace);
    }
    const codes = ownerCodes(result);
    for (const row of result) row.owner_short = codes.get(row.owner);
    return result;
  }

  function sessionRows(scope, { db = database, includeDetails = false, local = false, findReport, discovered } = {}) {
    const recent = db.prepare(`
      SELECT ${taskColumns}${includeDetails ? ", tool_results_json" : ""}
      FROM tasks WHERE owner = ? AND session_name = ? ORDER BY rowid DESC LIMIT 3
    `);
    const rows = slots(scope, { db, includeDetails, local, discovered });
    hasAntigravitySessions = rows.some((row) => !isOpenCodeOwner(row.owner));
    return rows.map((row) => ({
      ...row,
      recent_tasks: recent.all(row.owner, row.session_name).map((task) => taskSummary(stateRoot, task, findReport)),
    }));
  }

  function withSessionNames(rows) {
    return rows.map((row) => {
      const antigravity = !isOpenCodeOwner(row.owner) && conversations.get(row.owner.toLowerCase());
      return {
        ...row,
        ...(antigravity && { antigravity }),
        name:
          threadNames.get(row.thread_id) ||
          row.recent_tasks.find((task) => task.summary)?.summary ||
          basename(row.workspace ?? config.workspace),
      };
    });
  }

  async function sessions({
    includeDetails = false,
    includeAntigravity = false,
    includeNew = false,
    refreshScope = true,
  } = {}) {
    // Only explicit first-time binding discovery needs agy before we know the owners.
    const [scope, candidates] = await Promise.all([
      refreshScope || !cachedScope ? workspaceScope() : cachedScope,
      includeNew ? readConversations(config.workspace) : null,
    ]);
    const discovered = includeNew ? agydexConversations(conversationIndex, candidates, scope) : [];
    const rows = sessionRows(scope, { includeDetails, discovered });
    const latestConversations =
      candidates ??
      (includeAntigravity && hasAntigravitySessions ? await readConversations(config.workspace) : conversations);
    const ids = [...new Set(rows.map((row) => row.thread_id).filter(Boolean))];
    threadNames = new Map(
      await Promise.all(
        ids.map(async (id) => [
          id,
          await readThread(id).then(
            (thread) => thread.title,
            () => "",
          ),
        ]),
      ),
    );
    conversations = latestConversations;
    return withSessionNames(rows);
  }

  async function refreshAntigravity() {
    if (!hasAntigravitySessions) return;
    const previous = conversations;
    const latest = await readConversations(config.workspace);
    if (conversations !== previous || isDeepStrictEqual(previous, latest)) return;
    conversations = latest;
    lastPoll = undefined;
  }

  async function checkSessionArchive(slot) {
    const latest = isOpenCodeOwner(slot.owner) ? null : await readConversations(config.workspace);
    assertConversationClosed(slot.owner, latest?.get(slot.owner.toLowerCase())?.status);
    const current = getBinding(database, slot.owner, slot.session_name);
    if (!isDeepStrictEqual(current ? { ...current } : null, slot.binding)) throw new Error(changed);
    const threadIds = JSON.stringify(current?.thread_id ? [current.thread_id] : []);
    if (busyReasons(database, slot.owner, slot.session_name, threadIds).length) {
      throw new Error("桥接会话仍有任务、草稿或占用，无法归档。");
    }
  }

  async function selectSlot(owner, sessionName, { allowNew = false } = {}) {
    const rows = slots(await workspaceScope());
    const owners = [...new Set(rows.map((row) => row.owner))];
    const matches = owners.includes(owner) ? [owner] : owners.filter((id) => !owner || id.startsWith(owner));
    if (matches.length === 1) {
      const slot = rows.find((row) => row.owner === matches[0] && row.session_name === sessionName);
      if (slot) return slot;
    }
    // A known full conversation UUID can also bind an empty slot with no task history.
    const id = matches.length === 1 ? matches[0] : owner;
    if (
      allowNew &&
      matches.length <= 1 &&
      id &&
      (matches.length === 1 || /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) &&
      !getBinding(database, id, sessionName)
    ) {
      return { owner: id, session_name: sessionName, binding: null };
    }
    if (matches.length > 1)
      throw new Error("有多个宿主对话匹配，请用 --owner 指定会话列表中的短码或完整 ID。");
    throw new Error("在当前工作区找不到这个会话。请先运行 sessions 确认会话名和短码。");
  }

  async function withSessionCatalog(slot, operation) {
    const { owner, session_name: sessionName, binding } = slot;
    if (!binding?.thread_id) throw new Error("这个会话还没有绑定 Codex 会话。");
    if (!isDeepStrictEqual({ ...getBinding(database, owner, sessionName) }, binding)) throw new Error(changed);
    assertIdle(database, owner, sessionName, JSON.stringify([binding.thread_id]), "请等会话空闲后再切换模型。");
    const { directory } = await readThread(binding.thread_id);
    const scope = await workspaceScope();
    if (!scope.includes({ workspace: directory })) throw new Error("目标 Codex 会话不在当前工作区或关联工作树下。");
    const catalogReader =
      directory === config.workspace ? reader : new core.CodexReader(config.codex, { cwd: directory });
    try {
      return await operation(catalogReader, directory);
    } catch (error) {
      throw new Error(`无法验证模型设置。 ${error.message}`, { cause: error });
    } finally {
      if (catalogReader !== reader) await catalogReader.close();
    }
  }

  async function changeBinding(slot, action, value) {
    const { owner, session_name: sessionName, binding } = slot;
    const threadId = action === "bind" ? parseThread(value) : binding?.thread_id;
    if (action === "mode" && !["app", "cli"].includes(value)) throw new Error("模式只能选 app 或 cli。");
    const threadIds = JSON.stringify([...new Set([binding?.thread_id, threadId].filter(Boolean))]);
    const current = () => {
      const row = getBinding(database, owner, sessionName);
      return row ? { ...row } : null;
    };
    const checkIdle = () =>
      assertIdle(
        database,
        owner,
        sessionName,
        threadIds,
        action === "model" ? "请等会话空闲后再切换模型。" : "会话暂时无法变更。",
      );
    if (!isDeepStrictEqual(current(), binding)) throw new Error(changed);
    checkIdle();
    if (action !== "bind" && !threadId) throw new Error("这个会话还没有绑定 Codex 会话。");
    const related = relatedBindings(database, threadIds);
    let thread, worktree, model, effort;
    if (action === "bind") {
      thread = await readThread(threadId);
      const scope = await workspaceScope();
      if (!scope.includes({ workspace: thread.directory }))
        throw new Error("目标 Codex 会话不在当前工作区或关联工作树下。");
      worktree = await inspectWorktree(thread.directory);
      const previous = bindingWorktree(binding);
      if (worktree && previous && sameWorkspace(worktree.path, previous.path))
        worktree.base_commit = previous.base_commit;
    }
    if (action === "model") {
      model = value.model?.trim();
      effort = value.effort?.trim();
      if (model === "" || effort === "" || (effort && !model)) throw new Error("请选择模型后再指定推理强度。");
      if (model) {
        model = await withSessionCatalog(slot, (catalogReader, directory) =>
          validateModelOverrides(catalogReader, directory, { model, effort }),
        );
      }
    }
    return transaction(database, () => {
      if (!isDeepStrictEqual(current(), binding) || !isDeepStrictEqual(relatedBindings(database, threadIds), related)) {
        throw new Error(changed);
      }
      checkIdle();
      if (action === "bind") {
        saveBinding(
          database,
          owner,
          sessionName,
          threadId,
          null,
          thread.directory,
          worktree,
          binding?.execution_mode ?? config.defaultMode,
        );
      } else if (action === "unbind") {
        database.prepare("DELETE FROM bindings WHERE owner = ? AND session_name = ?").run(owner, sessionName);
      } else if (action === "model") {
        saveBindingCliSettings(database, owner, sessionName, threadId, model, effort);
      } else {
        database
          .prepare("UPDATE bindings SET execution_mode = ? WHERE owner = ? AND session_name = ?")
          .run(value, owner, sessionName);
      }
      const result = current();
      const messages = {
        bind: "已绑定 Codex 会话。",
        unbind: "已解绑。",
        mode: `已切换为 ${value === "cli" ? "CLI" : "App"} 模式。`,
        model: model ? "CLI 模型设置已保存。" : "已恢复为跟随 Codex 默认。",
      };
      return {
        owner,
        session_name: sessionName,
        thread_id: result?.thread_id ?? null,
        execution_mode: result?.execution_mode ?? null,
        message: messages[action],
        ...(action === "model" && {
          cli_model: result.cli_model,
          cli_effort: result.cli_effort,
          ...(result.execution_mode === "app" && { note: "仅 CLI 生效。" }),
        }),
        ...(action === "mode" &&
          value === "cli" && {
            note:
              result.cli_model || result.cli_effort
                ? "使用已保存的 CLI 模型设置派单时，会话被占用则需等待空闲。"
                : cliFallbackNote,
          }),
      };
    });
  }

  function taskRows(scope, limit, { db = database, includeDetails = false, local = false, findReport } = {}) {
    const result = [];
    const columns = taskColumns + (includeDetails ? ", tool_results_json" : "");
    for (const task of db.prepare(`SELECT ${columns} FROM tasks ORDER BY rowid DESC`).iterate()) {
      if (!scope.includes(task, local)) continue;
      result.push(taskSummary(stateRoot, task, findReport));
      if (result.length === limit) break;
    }
    return result;
  }

  async function tasks(limit, options) {
    return taskRows(await workspaceScope(), limit, options);
  }

  function poll(view, previousRows, taskLimit) {
    const scope = cachedScope;
    if (!scope) return null;
    // Keep polling read-only with a zero busy timeout so writers never block the TUI.
    pollDb ??= new DatabaseSync(config.stateDb, { readOnly: true });
    dataVersion ??= pollDb.prepare("PRAGMA data_version");
    const { data_version: version } = dataVersion.get();
    if (lastPoll?.version === version && lastPoll.scope === scope && lastPoll.view === view) return null;

    let rows;
    if (view !== "home") {
      const previousTasks = view === "sessions" ? previousRows.flatMap((row) => row.recent_tasks) : previousRows;
      // Report exports live on disk. Retain paths checked by a full refresh.
      const reports = new Map(previousTasks.map((task) => [task.id, task.report_file]));
      const options = {
        db: pollDb,
        includeDetails: true,
        local: true,
        findReport: (_, task) => reports.get(task.id) ?? null,
      };
      rows = view === "sessions" ? withSessionNames(sessionRows(scope, options)) : taskRows(scope, taskLimit, options);
    }
    const boundCount =
      view === "sessions"
        ? rows.filter((row) => row.thread_id).length
        : bindingRows(pollDb, true).filter((row) => scope.includes({ ...row, workspace: row.known_workspace }, true))
            .length;
    lastPoll = { version, scope, view };
    return { boundCount, rows };
  }

  async function scopedTask(id) {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) throw new Error("请输入完整的任务 ID。");
    const scope = await workspaceScope();
    const task = database.prepare("SELECT * FROM tasks WHERE id = ?").get(id.toLowerCase());
    if (!task || !scope.includes(task)) throw new Error("在当前工作区找不到这个任务。");
    return task;
  }

  async function resume(id) {
    const { id: taskId } = await scopedTask(id);
    const readPending = () =>
      database
        .prepare(
          `
      SELECT task.* FROM tasks AS task JOIN bindings AS binding
        ON binding.owner = task.owner AND binding.session_name = task.session_name AND binding.pending_task_id = task.id
      WHERE task.id = ? AND task.state = 'awaiting_send' AND task.execution_mode = 'app'
        AND task.thread_id IS NULL AND task.writer_pid IS NULL AND binding.thread_id IS NULL
    `,
        )
        .get(taskId);
    const task = readPending();
    if (!task) throw new Error("只能重开仍在等待发送的 App 草稿。");
    await refreshTask(database, reader, task, new Set());
    const pending = readPending();
    if (!pending) throw new Error("原草稿已发送或状态已变更。请查看原任务。");
    if (pending.detail === ambiguousTaskMatchDetail || pending.detail?.includes("无法唯一匹配")) {
      throw new Error("多个 Codex 会话匹配这个任务，请先确认原草稿。");
    }
    if (!pending.draft_prompt) throw new Error("找不到原草稿内容，请检查 Codex App 中原先打开的窗口。");
    const { uri, ...spec } = prepareAppDraft(database, stateRoot, pending);
    if (!readPending()) throw new Error("草稿状态已变更。请查看原任务。");
    let state = "awaiting_send";
    let message = draftNote;
    try {
      await openDesktop(uri);
    } catch (error) {
      if (error.code !== "APP_OPEN_UNCONFIRMED")
        throw new Error(`无法打开 Codex App。 ${error.message}`, { cause: error });
      state = "dispatch_unknown";
      message = "无法确认草稿窗口已打开。请检查 Codex App，并仅在一个窗口点发送。";
    }
    const update = database
      .prepare(
        `
      UPDATE tasks SET state = ?, detail = ? WHERE id = ? AND state = 'awaiting_send' AND thread_id IS NULL
        AND writer_pid IS NULL AND EXISTS (SELECT 1 FROM bindings WHERE owner = tasks.owner
        AND session_name = tasks.session_name AND pending_task_id = tasks.id AND thread_id IS NULL)
    `,
      )
      .run(state, message, task.id);
    if (!update.changes) message += " 原任务状态已变更，请刷新任务列表。";
    return {
      task_id: task.id,
      state: database.prepare("SELECT state FROM tasks WHERE id = ?").get(task.id)?.state,
      ...spec,
      message,
    };
  }

  return {
    sessions,
    selectSlot,
    changeBinding,
    checkSessionArchive,
    tasks,
    resume,
    poll,
    refreshAntigravity,
    async dismiss(id) {
      const task = await scopedTask(id);
      if (task.state === "awaiting_send" && hasStagedAttachments(task)) {
        await refreshTask(database, reader, task, new Set());
      }
      dismissTask(database, task.owner, task.id, { preserveWriter: true });
      const { state } = database.prepare("SELECT state FROM tasks WHERE id = ?").get(task.id);
      const message =
        state === "cancelled"
          ? "已放弃草稿，请在 Codex App 中关闭预填窗口。"
          : state === "dismissed"
            ? dismissNote
            : "任务已结束，可查看已有记录。";
      return { task_id: task.id, state, message };
    },
    async replies(value, limit = 3) {
      const threadId = parseThread(value);
      const scope = await workspaceScope();
      const thread = await readThread(threadId);
      if (!scope.includes({ workspace: thread.directory }))
        throw new Error("这个 Codex 会话不在当前工作区或关联工作树下。");
      const replies = await recentReplies(reader, threadId, limit, new AbortController().signal);
      return { thread_id: threadId, replies: replies.map((reply) => ({ ...reply, reply: compact(reply.reply, 400) })) };
    },
    async threadDirectories() {
      const scope = await workspaceScope();
      return scope.roots.filter((path) => statSync(path, { throwIfNoEntry: false })?.isDirectory());
    },
    async threads({ directory = config.workspace, limit = 20, cursor, query = "", refreshScope = true } = {}) {
      const scope = refreshScope || !cachedScope ? await workspaceScope() : cachedScope;
      if (!scope.includes({ workspace: directory })) throw new Error("只能浏览当前工作区及关联工作树。");
      const page = await listCodexThreads(reader, workspacePath(directory), { cursor, limit });
      const filter = query.toLowerCase();
      return {
        ...page,
        threads: page.threads.filter((row) => `${row.name ?? ""} ${row.thread_id}`.toLowerCase().includes(filter)),
      };
    },
    models: ({ cursor, limit = 30 } = {}) => listCodexModels(reader, config.workspace, { cursor, limit }),
    sessionModels: (slot, { cursor, limit = 30 } = {}) =>
      withSessionCatalog(slot, (catalogReader, directory) =>
        listCodexModels(catalogReader, directory, { cursor, limit }),
      ),
    sessionModel: (slot, model) =>
      withSessionCatalog(slot, (catalogReader, directory) => readCodexModel(catalogReader, directory, model)),
    async worktrees({ includeDetails = false } = {}) {
      const scope = await workspaceScope();
      const bindings = bindingRows()
        .filter((row) => scope.includes({ ...row, workspace: row.known_workspace }))
        .map((row) => ({ ...row, workspace: row.known_workspace, worktree: bindingWorktree(row) }));
      return worktreeOverview(config.workspace, bindings, () => worktreeOccupancy(database), {
        includeAll: true,
        includeOccupants: includeDetails,
      });
    },
    async worktreePrunePlan() {
      const plan = await planMissingWorktreePrune(config.workspace);
      if (plan.records.length)
        assertMissingWorktreePruneIdle(config.workspace, plan.records, worktreeOccupancy(database));
      return plan;
    },
    async pruneWorktrees(confirmed) {
      const plan = await planMissingWorktreePrune(config.workspace);
      if (!isDeepStrictEqual(confirmed, plan)) throw new Error("可清理的失效记录已变更，请重新检查后确认。");
      if (!plan.records.length) return [];
      return transaction(database, () => {
        assertMissingWorktreePruneIdle(config.workspace, plan.records, worktreeOccupancy(database));
        pruneMissingWorktreeRecords(plan);
        return plan.records;
      });
    },
    stopReading: () => reader.close(),
    async close() {
      try {
        await reader.close();
      } finally {
        pollDb?.close();
        database.close();
      }
    },
  };
}
