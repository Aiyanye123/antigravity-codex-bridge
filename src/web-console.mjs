import { lstatSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import core from "../core.cjs";
import { listCodexModels, listCodexThreads } from "./codex-discovery.mjs";
import { decodeDraftSpec } from "./draft-specs.mjs";
import { managedChild, managedDirectory, ordinaryFile, readManagedFile, readTaskFileIdentity,
  sameTaskFileIdentity, taskFileIdentity, taskFileLocation } from "./managed-files.mjs";
import { excerpt, finalMessage, outcomePrefixLimit, parseOutcome, reportFields } from "./receipt.mjs";
import { findTurn, hasCompletedAt, markedTaskIds, ongoing, readTurnItems, worktreeOccupancy } from "./task-state.mjs";
import { encodeRecoveredEvidence, evidenceFields, TurnEvidence } from "./turn-evidence.mjs";
import { inspectWorktree, readOnlyGit, repository, worktreeOverview } from "./worktree.mjs";

const { bindingWorktree, getBinding, sameWorkspace, saveBinding, threadIdFrom, transaction, workspacePath } = core;
const activeStates = [...ongoing];
const pageSize = 25;
const conversationPageSize = 6;
const taskColumns = `id, owner, session_name, workspace, thread_id, turn_id, state, execution_mode, created_at, updated_at,
  substr(detail, 1, 240) AS detail, substr(report, 1, ${outcomePrefixLimit + 1}) AS report_prefix`;
const occupancySql = `
  SELECT writer_pid, state FROM tasks
  WHERE ((owner = ? AND session_name = ?) OR thread_id IN (SELECT value FROM json_each(?)))
    AND (writer_pid IS NOT NULL OR state IN (${activeStates.map(() => "?").join(", ")}))
`;

export class HttpError extends Error {
  constructor(status, message, options) {
    super(message, options);
    this.status = status;
  }
}

function checkSchema(database) {
  const expected = {
    bindings: "owner session_name thread_id pending_task_id workspace repo_root worktree_path worktree_branch worktree_base_commit execution_mode",
    tasks: "id owner session_name workspace thread_id turn_id state report detail draft_prompt execution_mode writer_pid tool_results_json created_at updated_at",
  };
  for (const [table, columns] of Object.entries(expected)) {
    const actual = new Set(database.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
    if (columns.split(" ").some(column => !actual.has(column))) {
      throw new Error(`数据库缺少兼容的 ${table} 表。请确认选中了当前版本桥接器使用的数据库。`);
    }
  }
}

function connect(file, readOnly) {
  if (!lstatSync(file, { throwIfNoEntry: false })) throw new Error("找不到桥接数据库。");
  const database = new DatabaseSync(file, { readOnly });
  try {
    database.exec("PRAGMA busy_timeout = 1000");
    checkSchema(database);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

function inside(root, path) {
  const offset = relative(root, path);
  return offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
}

function knownPath(value) {
  if (!value || !isAbsolute(value)) return null;
  try { return workspacePath(value); }
  catch { return resolve(value); }
}

async function workspaceScope(workspace) {
  let repo;
  try { repo = await repository(workspace); }
  catch { /* The selected directory remains usable even if Git cannot enumerate related worktrees. */ }
  const roots = [workspace];
  for (const tree of repo?.trees ?? []) {
    if (!tree.bare && !inside(tree.path, workspace)) roots.push(knownPath(tree.path));
  }
  const contains = directory => Boolean(directory && roots.some(root => root && inside(root, directory)));
  const includes = row => contains(knownPath(row.workspace)) || (
    repo && sameWorkspace(row.repo_root, repo.repoRoot) && row.worktree_path &&
    (!row.workspace || inside(row.worktree_path, row.workspace)) && !lstatSync(row.worktree_path, { throwIfNoEntry: false })
  );
  return { roots: roots.filter(Boolean), contains, includes };
}

function numberParam(value, fallback, minimum = 1) {
  if (value === null) return fallback;
  const result = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(result) || result < minimum) throw new HttpError(400, "分页参数无效。");
  return result;
}

function idParam(value) {
  try { return threadIdFrom(typeof value === "string" ? value : ""); }
  catch { throw new HttpError(400, "请输入完整的 Codex 会话链接或 UUID。"); }
}

function turnIdParam(value) {
  if (!/^[a-z0-9][a-z0-9_.:-]{0,199}$/i.test(value ?? "")) throw new HttpError(400, "轮次标识无效。");
  return value;
}

function snapshot(binding) {
  return {
    thread_id: binding?.thread_id ?? null,
    execution_mode: binding?.execution_mode ?? null,
    pending_task_id: binding?.pending_task_id ?? null,
  };
}

function busyReasons(database, owner, name, ...ids) {
  const threads = JSON.stringify([...new Set(ids.filter(Boolean))]);
  const pending = database.prepare(`
    SELECT 1 FROM bindings WHERE pending_task_id IS NOT NULL
      AND ((owner = ? AND session_name = ?) OR thread_id IN (SELECT value FROM json_each(?))) LIMIT 1
  `).get(owner, name, threads);
  const tasks = database.prepare(occupancySql).all(owner, name, threads, ...activeStates);
  const reasons = [];
  if (pending) reasons.push("有首个任务等待发送或确认。");
  if (tasks.some(task => task.writer_pid !== null)) reasons.push("Codex CLI 仍占用会话，请在原桥接会话处理。");
  if (tasks.some(task => ongoing.has(task.state))) reasons.push("有桥接任务尚未结束。");
  return reasons;
}

function taskSummary(task) {
  const { id, owner, session_name, workspace, thread_id, turn_id, state, execution_mode, created_at, updated_at, detail } = task;
  const prefix = task.report_prefix ?? task.report;
  const result = parseOutcome(state, prefix);
  return { id, owner, session_name, workspace, thread_id, turn_id, state, execution_mode, created_at, updated_at,
    detail: detail && excerpt(detail, 240), outcome: result?.outcome ?? null,
    summary: excerpt(result?.summary || detail || prefix || "", 240) };
}

function readDraft(stateDb, task) {
  if (!task.draft_prompt) return null;
  let spec;
  try {
    spec = decodeDraftSpec(task.draft_prompt);
    if (!spec) return { text: task.draft_prompt, source: "bridge" };
    if (!spec.filename) return { text: spec.body, source: "bridge" };
    const location = taskFileLocation(task);
    if (![location.short, location.full].includes(spec.filename)) throw new Error("invalid draft filename");
    const directory = managedDirectory(dirname(stateDb), ["draft-specs", location.bucket]);
    if (!directory) throw new Error("missing draft directory");
    const path = managedChild(directory, spec.filename);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    const identity = readTaskFileIdentity(path, stat, location.bucket, spec.filename);
    if (!sameTaskFileIdentity(identity, taskFileIdentity(task))) throw new Error("draft identity mismatch");
    const text = readManagedFile(path, stat, 2_000_001)?.toString("utf8");
    const headerEnd = text?.indexOf("\n---\n\n", 4) ?? -1;
    if (headerEnd < 0 || stat.size > 2_000_000) throw new Error("invalid draft contents");
    return { text: text.slice(headerEnd + 6), source: "specification" };
  } catch {
    return { text: spec?.body ?? null, source: "bridge", warning: "原规格文件缺失或无法安全读取。" };
  }
}

function turnSummary(turn) {
  return {
    id: turn.id, status: turn.status, started_at: turn.startedAt ?? null, completed_at: turn.completedAt ?? null,
    terminal: ["completed", "failed"].includes(turn.status) || (turn.status === "interrupted" && hasCompletedAt(turn)),
    error: turn.error?.message ?? null,
  };
}

function unsupportedHistory(error) {
  const message = error.message?.split(" (stderr:", 1)[0] ?? "";
  return [-32601, -32602].includes(error.code) ||
    (error.code === -32600 && /thread not loaded|itemsView|turnId|cursor|invalid request/i.test(message)) ||
    (typeof error.code === "number" && /(?:unsupported|not supported|not implemented|does not support)/i.test(message));
}

function historyProblem(error, context) {
  const failure = error.cause ?? error;
  const message = failure.message ?? String(failure);
  const [rpc, stderr = ""] = message.split(" (stderr:");
  const thread = /thread (?:not loaded|not found):\s*([a-f0-9-]{36})/i.exec(rpc)?.[1];
  const diagnostic = message.replace(/[\x00-\x1f\x7f]+/g, " ");
  process.stderr.write(`[bridge-console] ${context} ${failure.operation ?? ""} ${failure.code ?? ""} ${excerpt(diagnostic, 1400)}\n`);
  if (/stale rollout path|stale_db_path|(?:rollout|session file).*(?:not found|missing|no such file)/i.test(rpc) ||
      (thread && stderr.toLowerCase().includes(`stale rollout path for thread ${thread.toLowerCase()}`))) {
    return "Codex 索引中仍有这个会话，但原始历史记录文件已缺失。";
  }
  if (/thread (?:not loaded|not found)|no rollout found|no persisted history/i.test(rpc)) {
    return "Codex 找不到这个会话的本地历史记录。";
  }
  if (/timed out|timeout/i.test(rpc)) return "本机 Codex 读取历史超时，可以刷新重试。";
  if (/ENOENT|process (?:exited|disconnected)|connection is closed/i.test(rpc)) {
    return "本机 Codex 历史进程未能启动或已断开。";
  }
  if (unsupportedHistory(failure)) return "当前 Codex 无法通过分页接口或兼容接口读取这些历史记录。";
  return "本机 Codex 读取历史失败，详细原因已记录在控制台终端。";
}

function itemPage(result, turn) {
  if (!Array.isArray(result?.data) || !result.data.length || result.data.some(entry =>
    entry?.turnId !== turn || entry.outputDeferred || !entry.item?.id || !entry.item.type ||
    (entry.item.type === "userMessage" && !Array.isArray(entry.item.content)))) return null;
  return result.data.map(entry => entry.item);
}

function timelineItem(item) {
  const { id, type, status } = item;
  if (type === "userMessage") {
    return { id, type, text: item.content.filter(input => input.type === "text").map(input => input.text).join("\n"),
      attachments: item.content.filter(input => ["localImage", "image"].includes(input.type)).length,
      task_id: [...markedTaskIds({ items: [item] })][0] ?? null };
  }
  if (type === "commandExecution") return { id, type, status, text: item.command, output: item.aggregatedOutput, exit_code: item.exitCode };
  if (type === "fileChange") return { id, type, status, files: item.changes?.map(change => ({
    path: change.path, kind: change.kind?.type, move_path: change.kind?.move_path,
  })) ?? [] };
  if (type === "agentMessage" || type === "plan") return { id, type, text: item.text };
  if (type === "reasoning") return { id, type, text: [...(item.summary ?? []), ...(item.content ?? [])].join("\n") };
  const text = [item.text ?? item.tool ?? item.query ?? item.review ?? item.action?.type,
    item.error?.message].filter(Boolean).join("\n");
  const result = item.result?.content ?? item.contentItems;
  const output = Array.isArray(result) ? result.filter(entry => entry.type === "text" || entry.type === "inputText")
    .map(entry => entry.text).join("\n") : null;
  return { id, type, status, text, output };
}

function unique(entries) {
  return [...new Map(entries.map(entry => [JSON.stringify(entry), entry])).values()];
}

function turnEvidence(tasks, turn) {
  const history = new TurnEvidence();
  for (const item of turn?.items ?? []) history.record(item);
  const stored = tasks.length ? tasks.map(task => task.tool_results_json) : [null];
  const records = stored.map(previous => {
    const json = turn ? encodeRecoveredEvidence(history, previous) : null;
    return evidenceFields(json ?? previous, "full");
  });
  return {
    command_count: Math.max(history.commandCount, ...records.map(record => record.command_count ?? record.tool_results?.length ?? 0)),
    commands: unique(records.flatMap(record => record.tool_results ?? [])),
    files: unique(records.flatMap(record => record.changed_files?.entries ?? [])),
    reroutes: unique(records.flatMap(record => record.model_reroutes?.entries ?? [])),
    truncated: records.some(record => record.tool_results_truncated || record.changed_files?.truncated || record.model_reroutes?.truncated),
  };
}

function reports(tasks, turn) {
  const saved = new Map();
  const bridgeReports = tasks.filter(task => task.report);
  const reply = !bridgeReports.length && turn && turnSummary(turn).terminal && finalMessage(turn)?.text;
  for (const task of bridgeReports.length ? bridgeReports : tasks) {
    const text = task.report || reply;
    if (!text) continue;
    const source = task.report ? "bridge" : "codex";
    const existing = saved.get(text);
    if (existing) { existing.task_ids.push(task.id); continue; }
    const outcome = parseOutcome(task.report ? task.state : "reported", text);
    saved.set(text, { task_ids: [task.id], source, outcome: outcome?.outcome ?? null,
      summary: reportFields(text, "summary", outcome?.summary).report, full: reportFields(text, "full").report });
  }
  if (saved.size === 1) saved.values().next().value.task_ids = tasks.map(task => task.id);
  return [...saved.values()];
}

function conversation({ task, related = [], thread, turn, drafts = [], evidence, saved = [] }) {
  const inputs = (turn?.items ?? []).filter(item => item.type === "userMessage").map(timelineItem);
  const messages = inputs.map(item => ({ id: item.id, text: item.text, attachments: item.attachments, source: "sent",
      time: related.find(row => row.id === item.task_id)?.created_at ?? turn.startedAt ?? null }));
  const sent = new Set(inputs.map(item => item.task_id));
  const linkedDrafts = drafts.filter(draft => !sent.has(draft.task_id)).map(draft => ({ id: draft.task_id, text: draft.text, source: "draft",
    time: related.find(row => row.id === draft.task_id)?.created_at ?? null, warning: draft.warning }));
  const report = saved.find(entry => entry.task_ids.includes(task?.id)) ?? saved[0];
  const final = turn && finalMessage(turn)?.text;
  const latest = !turn || turnSummary(turn).terminal ? final :
    (final || turn.items.findLast(item => item.type === "agentMessage" && item.text?.trim())?.text);
  const reply = report ?? (latest ? {
    source: "codex", summary: reportFields(latest, "summary").report, full: latest,
  } : null);
  const identity = turn?.id ?? task?.turn_id;
  return {
    id: thread && identity ? `${thread}/${identity}` : task?.id,
    target: task ? { task_id: task.id } : { thread_id: thread, turn_id: identity },
    time: turn?.startedAt ?? task?.created_at ?? null,
    task_state: task?.state ?? null, turn: turn ? turnSummary(turn) : null,
    linked_count: related.length, prompts: [...messages, ...linkedDrafts], reply, evidence,
    tools: (turn?.items ?? []).filter(item => ["mcpToolCall", "dynamicToolCall", "webSearch", "collabAgentToolCall",
      "imageView", "imageGeneration"].includes(item.type)).map(timelineItem),
  };
}

function encodeCursor(cursor) {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeCursor(input) {
  if (input === null) return {};
  try {
    if (!/^[a-z0-9_-]{1,8192}$/i.test(input)) throw new Error();
    const value = JSON.parse(Buffer.from(input, "base64url").toString());
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch { /* Pass one consistent error to the caller. */ }
  throw new HttpError(400, "分页参数无效。");
}

function literalFile(root, saved) {
  if (typeof saved !== "string") return null;
  const local = isAbsolute(saved) ? relative(root, saved) : saved;
  const parts = local.split(process.platform === "win32" ? /[/\\]/ : /\//);
  if (parts.some(part => !part || [".", ".."].includes(part) || /^\.git$/i.test(part) || /[:\\\p{Cc}]/u.test(part))) return null;
  return parts.join("/");
}

function safeFilePath(root, path) {
  let current = root;
  const parts = path.split("/");
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return true;
    if (index === parts.length - 1) return ordinaryFile(stat);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
  }
  return true;
}

async function gitDiff(directory, scope, file, evidence, baseCommit) {
  try {
    const repo = await repository(directory);
    if (!repo || !scope.contains(workspacePath(directory)) || !inside(repo.root, directory)) {
      throw new HttpError(404, "找不到可读取的 Git 工作区。");
    }
    const cwd = repo.root;
    const offset = relative(cwd, directory).split(sep).join("/");
    const scopedPath = path => isAbsolute(path) ? path : offset ? `${offset}/${path}` : path;
    const allowed = new Set(evidence.filter(Boolean).map(path => literalFile(cwd, scopedPath(path))).filter(Boolean));
    const path = file === null ? null : literalFile(cwd, scopedPath(file));
    if (file !== null && (!path || !allowed.has(path) || !inside(directory, resolve(cwd, path)) || !safeFilePath(cwd, path))) {
      throw new HttpError(403, "所选文件没有可核对的任务记录，或超出当前工作目录。");
    }
    const inspect = await readOnlyGit(cwd);
    const gitRoot = (await inspect(["rev-parse", "--show-toplevel"])).replace(/\r?\n$/, "");
    if (!sameWorkspace(cwd, gitRoot)) throw new HttpError(403, "Git 返回的工作目录与任务记录不一致。");
    const paths = path ? [path] : offset ? [offset] : [];
    const status = await inspect(["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=dirty", "-z", "--", ...paths]);
    const records = status.split("\0");
    const changes = [];
    for (let index = 0; records[index]; index++) {
      const record = records[index];
      const state = record.slice(0, 2);
      const path = record.slice(3);
      const previous = /[RC]/.test(state) ? records[++index] : null;
      changes.push({ status: state, path, from_path: previous });
    }
    let revision = null;
    if (/^[0-9a-f]{40,64}$/i.test(baseCommit ?? "")) {
      revision = await inspect(["rev-parse", "--verify", "--end-of-options", `${baseCommit}^{commit}`])
        .then(value => value.trim()).catch(error => { if (error.code === 128) return null; throw error; });
    }
    const diff = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=dirty"];
    if (path && changes.some(change => change.path === path && change.status === "??")) {
      const newFile = args => inspect([...diff, "--no-index", ...args, "--", "/dev/null", path])
        .catch(error => { if (error.code === 1 && typeof error.stdout === "string") return error.stdout; throw error; });
      const [summary, patch] = await Promise.all([newFile(["--stat"]), newFile([])]);
      return { status: changes, summary, patch, basis: "untracked" };
    }
    const summary = await inspect([...diff, "--stat", revision ?? "HEAD", "--", ...paths])
      .catch(error => { if (!revision && error.code === 128) return inspect([...diff, "--stat", "--cached", "--", ...paths]); throw error; });
    const patch = path ? await inspect([...diff, revision ?? "HEAD", "--", path])
      .catch(error => { if (!revision && error.code === 128) return inspect([...diff, "--cached", "--", path]); throw error; }) : null;
    return { status: path ? changes.filter(change => change.path === path || change.from_path === path) : changes,
      summary, patch, basis: revision ? "worktree_base" : "head" };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, "无法读取 Git 差异，仓库可能已不可用，或输出超出上限。", { cause: error });
  }
}

export function createConsoleApi({ workspace, source, defaultMode, stateDb }, reader) {
  const database = connect(stateDb, true);
  const read = async (method, params) => {
    try { return await reader.read(method, params); }
    catch (error) { throw Object.assign(error, { operation: method }); }
  };
  const threadLocations = new Map();
  const bindingRows = () => database.prepare("SELECT * FROM bindings ORDER BY session_name, owner").all();
  const taskById = id => database.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
  const latest = database.prepare(`
    SELECT ${taskColumns} FROM tasks WHERE owner = ? AND session_name = ?
      AND workspace IN (SELECT value FROM json_each(?)) ORDER BY rowid DESC LIMIT 1
  `);
  const taskWorkspaceNames = scope => database.prepare("SELECT DISTINCT workspace FROM tasks").all()
    .map(row => row.workspace).filter(directory => scope.contains(knownPath(directory)));

  async function threadInfo(id, scope, { recorded = false } = {}) {
    let found;
    try {
      const { thread } = await read("thread/read", { threadId: id, includeTurns: false });
      if (thread?.id === id && thread.cwd) found = { directory: knownPath(thread.cwd), title: thread.name ?? null };
    } catch (error) {
      // The state index can identify a chat that this reader has not loaded.
      if (error.code === -32600 && /^(?:thread not loaded|thread not found):/i.test(error.message)) {
        found = threadLocations.get(id);
        if (!found && recorded) {
          const rows = database.prepare(`
            SELECT workspace, worktree_path FROM bindings WHERE thread_id = ?
            UNION ALL SELECT workspace, NULL FROM tasks WHERE thread_id = ? GROUP BY workspace
          `).all(id, id);
          const directory = rows.map(row => knownPath(row.workspace ?? row.worktree_path)).find(scope.contains);
          if (directory) found = { directory, title: null };
        }
      }
      if (!found) throw new HttpError(502, historyProblem(error, "thread metadata"), { cause: error });
    }
    if (!scope.contains(found?.directory)) throw new HttpError(404, "当前工作区没有这个 Codex 会话。");
    return found;
  }

  async function sessions(scope) {
    const workspaces = JSON.stringify(taskWorkspaceNames(scope));
    const rows = bindingRows();
    const occupiedSlots = new Set(rows.map(row => JSON.stringify([row.owner, row.session_name])));
    const past = database.prepare(`
      SELECT DISTINCT owner, session_name FROM tasks WHERE workspace IN (SELECT value FROM json_each(?))
      ORDER BY session_name, owner
    `).all(workspaces).filter(row => !occupiedSlots.has(JSON.stringify([row.owner, row.session_name])));
    const entries = [...rows, ...past];
    // Read each distinct chat once and limit concurrent requests to the history reader.
    const chats = new Map();
    const ids = [...new Set(rows.filter(row => row.thread_id && (scope.includes(row) || !row.workspace && !row.worktree_path))
      .map(row => row.thread_id))];
    for (let index = 0; index < ids.length; index += 8) {
      await Promise.all(ids.slice(index, index + 8).map(async id => {
        try { chats.set(id, await threadInfo(id, scope, { recorded: true })); }
        catch (error) { chats.set(id, { outside: error.status === 404, error: error.status === 404 ? null : error.message }); }
      }));
    }
    return { sessions: entries.flatMap(row => {
      const chat = chats.get(row.thread_id);
      const task = latest.get(row.owner, row.session_name, workspaces);
      if (occupiedSlots.has(JSON.stringify([row.owner, row.session_name])) &&
          !scope.includes(row) && !chat?.directory && !(!chat?.outside && !row.workspace && !row.worktree_path && task)) return [];
      return [{
        owner: row.owner, owner_short: row.owner.slice(0, 8), session_name: row.session_name,
        workspace: chat?.directory ?? row.workspace ?? task?.workspace ?? null, worktree: bindingWorktree(row),
        snapshot: snapshot(row), busy_reasons: busyReasons(database, row.owner, row.session_name, row.thread_id),
        thread_title: chat?.title ?? null, history_error: chat?.error ?? null,
        latest_task: task ? taskSummary(task) : null,
      }];
    }) };
  }

  async function threadPage(scope, search) {
    const directories = [...new Set([...scope.roots, ...taskWorkspaceNames(scope).map(knownPath),
      ...bindingRows().filter(scope.includes).map(row => knownPath(row.workspace))])]
      .filter(directory => directory && lstatSync(directory, { throwIfNoEntry: false })?.isDirectory());
    const selection = numberParam(search.get("directory"), 0, 0);
    if (!directories[selection]) throw new HttpError(400, "工作目录选项已过期，请刷新。");
    const result = await listCodexThreads(reader, directories[selection], {
      cursor: search.get("cursor") ?? undefined, limit: pageSize, includeExec: true,
    });
    for (const thread of result.threads) {
      if (threadLocations.size >= 512) threadLocations.delete(threadLocations.keys().next().value);
      threadLocations.set(thread.thread_id, { directory: result.workspace, title: thread.name });
    }
    return { ...result, directories, directory: selection };
  }

  async function listedTurns(threadId, cursor, itemsView, limit = 20) {
    const result = await read("thread/turns/list", { threadId, cursor, limit, sortDirection: "desc", itemsView });
    if (!Array.isArray(result?.data)) {
      if (itemsView === "notLoaded") return null;
      throw Object.assign(new Error("Codex returned an invalid turn page"), { code: -32602, operation: "thread/turns/list" });
    }
    return result;
  }

  async function turnsPage(threadId, cursor, itemsView, limit = 20) {
    const legacy = typeof cursor === "string" && /^read:\d+$/.test(cursor);
    let original;
    if (!legacy) {
      try {
        const page = await listedTurns(threadId, cursor, itemsView, limit);
        if (page) return page;
        return await listedTurns(threadId, cursor, "full", limit);
      } catch (error) {
        if (!unsupportedHistory(error)) throw error;
        original = error;
        if (itemsView !== "full") {
          try { return await listedTurns(threadId, cursor, "full", limit); }
          catch (fallback) { if (!unsupportedHistory(fallback) || cursor) throw fallback; }
        }
        if (cursor) throw original;
      }
    }
    // Older/archived stores can expose persisted turns only through a read with turns included.
    let thread;
    try { ({ thread } = await read("thread/read", { threadId, includeTurns: true })); }
    catch (error) {
      if (original && /stale rollout path|stale_db_path/i.test(original.message)) throw original;
      throw error;
    }
    if (thread?.id !== threadId || !Array.isArray(thread.turns)) throw original ?? new Error("Codex returned invalid thread history");
    const offset = legacy ? Number(cursor.slice(5)) : 0;
    const page = thread.turns.toReversed().slice(offset, offset + limit);
    const nextCursor = offset + page.length < thread.turns.length ? `read:${offset + page.length}` : null;
    return { data: page, nextCursor };
  }

  async function fullTurn(threadId, turnId) {
    const visited = new Set();
    let cursor;
    do {
      const page = await turnsPage(threadId, cursor, "full");
      const turn = page.data.find(item => item.id === turnId);
      if (turn) return turn;
      cursor = page.nextCursor;
      if (cursor && visited.has(cursor)) throw new Error("Repeated Codex turn cursor");
      visited.add(cursor);
    } while (cursor);
    return null;
  }

  async function markedTurn(thread, task) {
    let cursor;
    for (let page = 0; page < 5; page++) {
      const result = await turnsPage(thread, cursor, "full");
      const turn = result.data.find(entry => Array.isArray(entry.items) && markedTaskIds(entry).has(task.id.toLowerCase()));
      if (turn) return turn;
      if (!result.nextCursor || result.nextCursor === cursor) return null;
      cursor = result.nextCursor;
    }
    return null;
  }

  async function turnItems(threadId, turnId, input) {
    const position = decodeCursor(input);
    const offset = Number.isSafeInteger(position.offset) && position.offset >= 0 ? position.offset : 0;
    if (!position.full) {
      try {
        const page = await read("thread/items/list", { threadId, turnId, limit: pageSize, sortDirection: "asc", cursor: position.cursor });
        const items = itemPage(page, turnId);
        if (items && (!page.nextCursor || page.nextCursor !== position.cursor)) {
          return { items: items.map(timelineItem), next_cursor: page.nextCursor ?
            encodeCursor({ cursor: page.nextCursor, offset: offset + items.length }) : null };
        }
      } catch (error) { if (!unsupportedHistory(error)) throw error; }
    }
    const turn = await fullTurn(threadId, turnId);
    if (!turn) throw new HttpError(404, "找不到这个 Codex 轮次。");
    const end = offset + pageSize;
    return { items: turn.items.slice(offset, end).map(timelineItem), next_cursor: end < turn.items.length ?
      encodeCursor({ full: true, offset: end }) : null };
  }

  async function observe(task, scope) {
    let thread = task.thread_id;
    if (!thread) {
      const candidates = new Set();
      const nearby = new Set();
      let cursor;
      const visited = new Set();
      const since = Date.parse(task.created_at) / 1000;
      do {
        const page = await read("thread/list", { cwd: task.workspace, limit: 20, cursor,
          sourceKinds: ["cli", "vscode", "appServer", "unknown", "exec"], modelProviders: [], useStateDbOnly: true });
        for (const entry of page.data) {
          if (!scope.contains(knownPath(entry.cwd)) || !sameWorkspace(entry.cwd, task.workspace)) continue;
          if (entry.preview?.toLowerCase().startsWith(`[agy codex task: ${task.id.toLowerCase()}]`)) candidates.add(entry.id);
          else if (nearby.size < 5 && (!Number.isFinite(since) || entry.updatedAt >= since - 60)) nearby.add(entry.id);
        }
        if (candidates.size > 1) return null;
        cursor = page.nextCursor;
        if (cursor && visited.has(cursor)) throw new Error("Repeated Codex chat cursor");
        visited.add(cursor);
      } while (cursor && visited.size < 5);
      if (cursor) return null;
      if (!candidates.size) {
        const matches = [];
        for (const id of nearby) {
          let turn;
          try { turn = await markedTurn(id, task); }
          catch (error) {
            if (!unsupportedHistory(error)) throw error;
            historyProblem(error, `pending task ${task.id} candidate ${id}`);
          }
          if (turn) matches.push({ thread: id, turn });
          if (matches.length > 1) return null;
        }
        return matches[0] ?? null;
      }
      [thread] = candidates;
    }
    if (task.turn_id) {
      try {
        const known = await findTurn(read, { ...task, thread_id: thread }, "notLoaded");
        if (known?.itemsView === "notLoaded") {
          const items = await readTurnItems(read, thread, known.id);
          if (items) {
            const turn = { ...known, items };
            if (turn.status !== "completed" || finalMessage(turn)) return { thread, turn };
          }
        } else if (known?.itemsView === "full" && Array.isArray(known.items)) return { thread, turn: known };
      } catch (error) { if (!unsupportedHistory(error)) throw error; }
      const exact = await fullTurn(thread, task.turn_id);
      if (exact) return { thread, turn: exact };
    }
    const marked = await markedTurn(thread, task);
    return marked ? { thread, turn: marked } : null;
  }

  async function taskDetail(task, scope, evidenceWorkspace = null) {
    let history, error;
    try { history = await observe(task, scope); }
    catch (failure) { error = historyProblem(failure, `task ${task.id}`); }
    if (!history && !error && task.turn_id) {
      process.stderr.write(`[bridge-console] task ${task.id} did not find recorded Codex turn ${task.turn_id}\n`);
      error = "Codex 没有返回这轮历史，仍可查看桥接保留的内容。";
    }
    const turn = history?.turn;
    const ids = new Set();
    if (turn) {
      for (const { id } of database.prepare("SELECT id FROM tasks WHERE thread_id = ? AND turn_id = ? ORDER BY rowid")
        .all(history.thread, turn.id)) ids.add(id);
      for (const id of markedTaskIds(turn)) {
        const other = taskById(id);
        if (other && (!other.turn_id || !other.thread_id) && (!other.thread_id || other.thread_id === history.thread) &&
            (!other.turn_id || other.turn_id === turn.id) && sameWorkspace(other.workspace, task.workspace)) ids.add(id);
      }
    } else if (task.thread_id && task.turn_id) {
      for (const { id } of database.prepare("SELECT id FROM tasks WHERE thread_id = ? AND turn_id = ? ORDER BY rowid")
        .all(task.thread_id, task.turn_id)) ids.add(id);
    }
    ids.add(task.id);
    const tasks = [...ids].map(taskById).filter(row => scope.includes(row));
    const items = turn?.items ?? [];
    const drafts = tasks.filter(row => row.draft_prompt).map(row => ({ task_id: row.id, ...readDraft(stateDb, row) }));
    const saved = reports(tasks, turn);
    const evidence = turnEvidence(evidenceWorkspace ? tasks.filter(row => sameWorkspace(row.workspace, evidenceWorkspace)) : tasks, turn);
    return {
      task: taskSummary(task), related_tasks: tasks.map(taskSummary),
      association: turn ? (task.thread_id === history.thread && task.turn_id === turn.id ? "recorded" : "marker") :
        task.thread_id && task.turn_id ? "recorded" : "unconfirmed",
      history: { error: error ?? null, thread_id: history?.thread ?? task.thread_id, turn: turn ? turnSummary(turn) : null,
        items: items.slice(0, pageSize).map(timelineItem),
        next_cursor: items.length > pageSize ? encodeCursor({ full: true, offset: pageSize }) : null },
      drafts, reports: saved, evidence,
      conversation: conversation({ task, related: tasks, thread: history?.thread ?? task.thread_id, turn, drafts, evidence, saved }),
    };
  }

  function scopedTask(id, scope) {
    const row = taskById(idParam(id));
    if (!row || !scope.includes(row)) throw new HttpError(404, "当前工作区没有这项任务。");
    return row;
  }

  async function sessionConversation(search, scope) {
    const owner = search.get("owner");
    const name = search.get("session_name");
    if (!owner || !name) throw new HttpError(400, "请选择一个桥接会话。");
    const before = numberParam(search.get("before"), Number.MAX_SAFE_INTEGER);
    const rows = database.prepare(`
      SELECT rowid AS position, * FROM tasks WHERE owner = ? AND session_name = ? AND rowid < ?
        AND workspace IN (SELECT value FROM json_each(?)) ORDER BY rowid DESC LIMIT ?
    `).all(owner, name, before, JSON.stringify(taskWorkspaceNames(scope)), conversationPageSize + 1);
    const page = rows.slice(0, conversationPageSize);
    const seen = new Set();
    const anchors = page.filter(task => {
      const key = task.thread_id && task.turn_id ? `${task.thread_id}/${task.turn_id}` : task.id;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const results = await Promise.all(anchors.map(task => taskDetail(task, scope)));
    const grouped = new Map(results.map(result => [result.conversation.id, result.conversation]));
    return { conversations: [...grouped.values()], error: results.find(result => result.history.error)?.history.error ?? null,
      next_cursor: rows.length > conversationPageSize ? page.at(-1).position : null };
  }

  async function diffFor(search, scope) {
    const taskId = search.get("task_id");
    const thread = search.get("thread_id");
    const worktree = search.get("worktree");
    const owner = search.get("owner");
    const session = search.get("session_name");
    if ([taskId, thread, worktree, owner || session].filter(Boolean).length !== 1) {
      throw new HttpError(400, "请选择一个任务、会话或工作树。");
    }
    const file = search.get("file");
    let directory, evidence = [], base;
    if (taskId) {
      const task = scopedTask(taskId, scope);
      directory = task.workspace;
      if (file !== null) {
        const detail = await taskDetail(task, scope, directory);
        evidence = detail.evidence.files.flatMap(entry => [entry.path, entry.move_path]);
      }
      const binding = getBinding(database, task.owner, task.session_name);
      if (sameWorkspace(binding?.worktree_path, directory)) base = binding.worktree_base_commit;
    } else if (thread) {
      const id = idParam(thread);
      ({ directory } = await threadInfo(id, scope, { recorded: true }));
      if (file !== null) {
        const turn = await fullTurn(id, turnIdParam(search.get("turn_id")));
        evidence = turnEvidence([{ tool_results_json: null }], turn).files.flatMap(entry => [entry.path, entry.move_path]);
      }
    } else if (worktree) {
      directory = isAbsolute(worktree) && scope.roots.find(root => resolve(root) === resolve(worktree));
      if (!directory) throw new HttpError(404, "当前工作区没有这棵工作树。");
      const bindings = bindingRows().filter(row => sameWorkspace(row.worktree_path, directory));
      base = bindings.find(row => row.worktree_base_commit)?.worktree_base_commit;
      if (file !== null) {
        const overview = await worktreeOverview(directory, bindings.map(row => ({ ...row, worktree: bindingWorktree(row) })),
          () => [], { includeAll: true });
        const tree = overview.worktrees.find(entry => sameWorkspace(entry.path, directory));
        evidence = [...(tree?.dirty_files.flatMap(entry => [entry.path, entry.from_path]) ?? []), ...(tree?.committed_files ?? [])];
      }
    } else {
      const row = getBinding(database, owner, session);
      if (!row || !scope.includes(row)) throw new HttpError(404, "当前工作区没有这个绑定会话。");
      directory = row.workspace ?? row.worktree_path;
      base = row.worktree_base_commit;
      if (file !== null) {
        const task = latest.get(owner, session, JSON.stringify(taskWorkspaceNames(scope)));
        if (task?.thread_id === row.thread_id && sameWorkspace(task?.workspace, directory)) {
          const detail = await taskDetail(taskById(task.id), scope, directory);
          evidence = detail.evidence.files.flatMap(entry => [entry.path, entry.move_path]);
        }
      }
    }
    if (!directory || !scope.contains(knownPath(directory))) throw new HttpError(404, "找不到此记录对应的工作目录。");
    return gitDiff(workspacePath(directory), scope, file, evidence, base);
  }

  return {
    closeReader: () => reader.close(),
    closeDatabase: () => database.close(),
    async read({ pathname, searchParams: search }) {
      if (pathname === "/api/meta") return { workspace, source, default_mode: defaultMode };
      try {
        if (pathname === "/api/models") return await listCodexModels(reader, workspace, {
          cursor: search.get("cursor") ?? undefined, limit: pageSize, detail: "full",
        });
        const scope = await workspaceScope(workspace);
        if (pathname === "/api/sessions") return await sessions(scope);
        if (pathname === "/api/sessions/conversation") return await sessionConversation(search, scope);
        if (pathname === "/api/worktrees") {
          const bindings = bindingRows();
          return await worktreeOverview(workspace, bindings.filter(scope.includes).map(row => ({
            ...row, worktree: bindingWorktree(row),
          })), () => worktreeOccupancy(database), { includeAll: true });
        }
        if (pathname === "/api/tasks") {
          const before = numberParam(search.get("before"), Number.MAX_SAFE_INTEGER);
          const result = database.prepare(`
            SELECT rowid AS position, ${taskColumns} FROM tasks WHERE rowid < ?
              AND workspace IN (SELECT value FROM json_each(?))
              AND (? IS NULL OR owner = ?) AND (? IS NULL OR session_name = ?)
            ORDER BY rowid DESC LIMIT ?
          `).all(before, JSON.stringify(taskWorkspaceNames(scope)), search.get("owner"), search.get("owner"),
            search.get("session_name"), search.get("session_name"), pageSize + 1);
          const rows = result.slice(0, pageSize);
          return { tasks: rows.map(({ position, ...row }) => taskSummary(row)),
            next_cursor: result.length > pageSize ? rows.at(-1).position : null };
        }
        const task = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
        if (task) return await taskDetail(scopedTask(task[1], scope), scope);
        if (pathname === "/api/threads") return await threadPage(scope, search);
        const chat = /^\/api\/threads\/([^/]+)\/turns(?:\/([^/]+)\/items)?$/.exec(pathname);
        if (chat) {
          const id = idParam(chat[1]);
          const info = await threadInfo(id, scope, { recorded: true });
          try {
            if (chat[2]) return await turnItems(id, turnIdParam(decodeURIComponent(chat[2])), search.get("cursor"));
            const cursor = search.get("cursor") ?? undefined;
            if (search.get("view") === "conversation") {
              const page = await turnsPage(id, cursor, "full", conversationPageSize);
              return { thread_id: id, ...info, conversations: page.data.map(turn =>
                conversation({ thread: id, turn, evidence: turnEvidence([], turn) })), next_cursor: page.nextCursor ?? null };
            }
            const page = await turnsPage(id, cursor, "notLoaded");
            return { thread_id: id, ...info, turns: page.data.map(turnSummary), next_cursor: page.nextCursor ?? null };
          } catch (error) {
            if (error instanceof HttpError) throw error;
            throw new HttpError(502, historyProblem(error, `thread ${id}`), { cause: error });
          }
        }
        if (pathname === "/api/diff") return await diffFor(search, scope);
        throw new HttpError(404, "接口不存在。");
      } catch (error) {
        if (error instanceof HttpError) throw error;
        if (error?.code === "ERR_SQLITE_ERROR") throw error;
        throw new HttpError(502, "无法读取所需的 Codex 或 Git 数据。请稍后刷新。", { cause: error });
      }
    },
    async write(method, pathname, body) {
      const modeChange = method === "PATCH" && pathname === "/api/bindings/mode";
      const bind = method === "PUT" && pathname === "/api/bindings";
      const unbind = method === "DELETE" && pathname === "/api/bindings";
      if (!modeChange && !bind && !unbind) throw new HttpError(404, "接口不存在。");
      const { owner, session_name: name, snapshot: expected, thread_id: inputThread, execution_mode: inputMode } = body ?? {};
      if (typeof owner !== "string" || !owner.trim() || owner.length > 200 || typeof name !== "string" ||
          !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(name) || !expected || typeof expected !== "object" ||
          Object.keys(expected).length !== 3 || Object.keys(snapshot()).some(key =>
            !Object.hasOwn(expected, key) || (expected[key] !== null && typeof expected[key] !== "string"))) {
        throw new HttpError(400, "请求缺少会话标识或当前页面快照。");
      }
      if (modeChange && !["app", "cli"].includes(inputMode)) throw new HttpError(400, "请选择 App 或 CLI 模式。");
      const scope = await workspaceScope(workspace);
      const old = getBinding(database, owner, name);
      const stale = () => new HttpError(409, "绑定或模式已被其他操作更新，请刷新后确认。");
      const matches = row => Object.entries(snapshot(row)).every(([key, value]) => value === expected[key]);
      if (!matches(old)) throw stale();
      const ownerTasks = database.prepare("SELECT DISTINCT workspace FROM tasks WHERE owner = ?").all(owner);
      const ownerBindings = database.prepare("SELECT * FROM bindings WHERE owner = ?").all(owner);
      const ownerInScope = [...ownerTasks, ...ownerBindings].some(scope.includes);
      if (old ? !scope.includes(old) : !ownerInScope) {
        if (!old?.thread_id) throw new HttpError(404, "当前工作区没有这个 Antigravity 会话。");
        await threadInfo(old.thread_id, scope);
      }
      const thread = bind ? idParam(inputThread) : old?.thread_id;
      const assertIdle = db => {
        const reasons = busyReasons(db, owner, name, old?.thread_id, thread);
        if (reasons.length) throw new HttpError(409, reasons.join(" "));
      };
      assertIdle(database);
      if (!bind && !old?.thread_id) throw new HttpError(409, "此会话当前没有可修改的绑定，请刷新。");
      const target = bind ? await threadInfo(thread, scope) : null;
      const directory = target ? workspacePath(target.directory) : null;
      const worktree = directory ? await inspectWorktree(directory) : null;
      if (worktree && sameWorkspace(old?.worktree_path, worktree.path)) worktree.base_commit = old.worktree_base_commit;

      const writer = connect(stateDb, false);
      try {
        return transaction(writer, () => {
          const current = getBinding(writer, owner, name);
          if (!matches(current) || JSON.stringify(current) !== JSON.stringify(old)) throw stale();
          assertIdle(writer);
          if (bind) saveBinding(writer, owner, name, thread, null, directory, worktree, current?.execution_mode ?? defaultMode);
          if (unbind) writer.prepare("DELETE FROM bindings WHERE owner = ? AND session_name = ?").run(owner, name);
          if (modeChange) writer.prepare("UPDATE bindings SET execution_mode = ? WHERE owner = ? AND session_name = ?").run(inputMode, owner, name);
          return { snapshot: snapshot(getBinding(writer, owner, name)) };
        });
      } finally { writer.close(); }
    },
  };
}
