import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readLiveProgress } from "./live-progress.mjs";
import { excerpt, outcomePrefixLimit, parseOutcome, reportFields } from "./receipt.mjs";
import { ongoing } from "./task-state.mjs";
import { decodeTurnEvidence } from "./turn-evidence.mjs";
import { displayCommand } from "./tui-command.mjs";
import { ownerCodes, ownerLabel } from "./tui-owner.mjs";

const dispatchStates = new Set(["dispatching", "queued", "awaiting_send"]);
const receiptStates = ["reported", "no_report", "failed", "interrupted"];
const activeSql = [...ongoing].map((state) => `'${state}'`).join(", ");
const receiptSql = receiptStates.map((state) => `'${state}'`).join(", ");
const attentionLabels = {
  awaiting_send: "等待发送草稿",
  waiting_approval: "等待批准操作",
  waiting_user_input: "等待回答问题",
  dispatch_unknown: "派发状态待确认",
};
const eventLimit = 16;

const clean = (value, limit) =>
  typeof value === "string"
    ? excerpt(value.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069\s]+/gu, " ").trim(), limit).replaceAll("\n", " ")
    : "";
const items = (value) => (Array.isArray(value) ? value : []);
const counter = (value, fallback = 0) => (Number.isSafeInteger(value) && value >= 0 ? value : fallback);

function pathKey(path) {
  const value = resolve(path);
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function inside(root, path) {
  if (!root || !path || !isAbsolute(path)) return false;
  const tail = relative(pathKey(root), pathKey(path));
  return tail !== ".." && !tail.startsWith(`..${sep}`) && !isAbsolute(tail);
}

function workspaceRoots(workspace, bindings) {
  const roots = new Set([workspace]);
  const repos = new Set();
  for (const binding of bindings) {
    if (binding.repo_root && (inside(binding.repo_root, workspace) || inside(binding.worktree_path, workspace))) {
      repos.add(pathKey(binding.repo_root));
    }
  }
  for (const binding of bindings) {
    if (!binding.repo_root || !repos.has(pathKey(binding.repo_root))) continue;
    for (const path of [binding.repo_root, binding.worktree_path]) {
      if (path && !inside(path, workspace)) roots.add(path);
    }
  }
  return [...roots];
}

function filePaths(changeSet) {
  return [
    ...new Set(
      items(changeSet?.entries)
        .slice(0, 30)
        .map((change) => {
          const path = clean(change?.path, 256);
          const move = clean(change?.move_path, 256);
          return path && (move ? `${path} → ${move}` : path);
        })
        .filter(Boolean),
    ),
  ];
}

function progressSummary(heartbeat) {
  const progress = heartbeat?.progress;
  if (!progress) return null;
  const steps = items(progress.plan?.steps)
    .slice(0, 8)
    .map((item) => ({
      step: clean(item?.step, 120),
      status: clean(item?.status, 24),
    }))
    .filter((item) => item.step);
  const operations = items(progress.active_operations)
    .slice(0, 8)
    .map((item) => ({
      type: clean(item?.type, 36),
      summary: clean(item?.type === "commandExecution" ? displayCommand(item.summary) : item?.summary, 120),
    }))
    .filter((item) => item.type);
  const plan =
    steps.length || progress.plan?.explanation ? { steps, explanation: clean(progress.plan?.explanation, 240) } : null;
  return {
    plan,
    operations,
    commandCount: counter(progress.command_count),
    files: filePaths(progress.changed_files),
    tokenUsage: counter(progress.token_usage?.total?.total_tokens, null),
  };
}

function reportSummary(task) {
  if (!task) return null;
  let evidence;
  try {
    evidence = decodeTurnEvidence(task.tool_results_json);
  } catch {
    /* A damaged older record can still have a usable text summary. */
  }
  const commands = items(evidence?.tool_results)
    .slice(-10)
    .map((item) => ({
      command: clean(displayCommand(item?.display_command || item?.command), 200),
      exitCode: Number.isInteger(item?.exit_code) ? item.exit_code : null,
    }))
    .filter((item) => item.command);
  const files = filePaths(evidence?.changed_files);
  const outcome = parseOutcome(task.state, task.report);
  const summary = clean(reportFields(task.report, "summary", outcome?.summary).report || task.detail, 320);
  return {
    summary,
    commandCount: counter(evidence?.command_count, commands.length),
    commands,
    fileCount: files.length,
    files,
  };
}

function attentionText(task) {
  if (task?.state !== "waiting_approval") return attentionLabels[task?.state] ?? null;
  let requests;
  try {
    requests = JSON.parse(task.approvals_json);
  } catch {
    /* The state is enough for a generic alert. */
  }
  const labels = { command: "等待批准命令", file_change: "等待批准文件修改", permissions: "等待授予权限" };
  return labels[items(requests)[0]?.type] ?? attentionLabels.waiting_approval;
}

function readGroups(bindings, tasks, workspace) {
  const roots = workspaceRoots(workspace, bindings);
  const includes = (path) => roots.some((root) => inside(root, path));
  const groups = new Map();
  const worker = (owner, session, directory) => {
    const key = JSON.stringify([owner, session, pathKey(directory)]);
    if (!groups.has(key)) groups.set(key, { key, owner, session, directory });
    return groups.get(key);
  };
  for (const binding of bindings) {
    const directory = binding.workspace ?? binding.worktree_path;
    if (directory && (includes(directory) || includes(binding.worktree_path))) {
      worker(binding.owner, binding.session_name, directory).binding = binding;
    }
  }
  for (const task of tasks) {
    if (!includes(task.workspace)) continue;
    const group = worker(task.owner, task.session_name, task.workspace);
    if (task.selected) group.task = task;
    if (task.receipt) group.receipt = reportSummary(task);
  }
  return [...groups.values()];
}

const workerStates = new Set([...ongoing, ...receiptStates, "cancelled", "dismissed"]);

function workerState(task) {
  return workerStates.has(task?.state) ? task.state : "idle";
}

function newOperations(progress, previous) {
  const summaries = (item) => [
    ...items(item?.operations)
      .map((operation) => operation.summary)
      .filter(Boolean),
    ...items(item?.files),
  ];
  const prior = summaries(previous);
  return summaries(progress).filter((value) => {
    const index = prior.indexOf(value);
    if (index < 0) return true;
    prior.splice(index, 1);
    return false;
  });
}

export function openMonitorData({ stateDb, workspace }) {
  const db = new DatabaseSync(stateDb, { readOnly: true });
  let version;
  let bound;
  let tasks;
  try {
    version = db.prepare("PRAGMA data_version");
    bound = db.prepare(`
      SELECT owner, session_name, thread_id, workspace, repo_root, worktree_path, worktree_branch, execution_mode
      FROM bindings ORDER BY owner, session_name
    `);
    tasks = db.prepare(`
      WITH slots AS (
        SELECT owner, session_name, workspace, max(rowid) AS newest,
          max(CASE WHEN state IN (${activeSql}) THEN rowid END) AS active,
          max(CASE WHEN state IN (${receiptSql}) THEN rowid END) AS receipt
        FROM tasks GROUP BY owner, session_name, workspace
      ), chosen AS (
        SELECT coalesce(active, newest) AS id FROM slots
        UNION SELECT receipt FROM slots WHERE receipt IS NOT NULL
      )
      SELECT t.id, t.owner, t.session_name, t.workspace, t.thread_id, t.state, t.execution_mode,
        t.created_at, t.updated_at, t.writer_pid, substr(t.approvals_json, 1, 32768) AS approvals_json,
        substr(t.report, 1, ${outcomePrefixLimit + 1}) AS report, substr(t.detail, 1, 512) AS detail,
        substr(t.tool_results_json, 1, 98304) AS tool_results_json,
        t.rowid = coalesce(s.active, s.newest) AS selected, t.rowid = s.receipt AS receipt
      FROM chosen JOIN tasks t ON t.rowid = chosen.id
      JOIN slots s USING (owner, session_name, workspace)
      ORDER BY t.owner, t.session_name, t.workspace
    `);
  } catch (error) {
    db.close();
    throw error;
  }

  const stateRoot = dirname(resolve(stateDb));
  const managerIds = new Map();
  const workerIds = new Map();
  const idFor = (map, key, type) => {
    if (!map.has(key)) map.set(key, `${type}-${map.size + 1}`);
    return map.get(key);
  };
  let snapshot = { workspace, managers: [], events: [] };
  let priorWorkers = new Map();
  let priorVersion;
  let groups = [];
  let codes = new Map();
  let sequence = 0;
  let topology = "[]";
  let closed = false;

  function read(now = Date.now()) {
    if (closed) return snapshot;
    try {
      const current = version.get().data_version;
      if (current !== priorVersion) {
        groups = readGroups(bound.all(), tasks.all(), workspace);
        codes = ownerCodes(groups);
        priorVersion = current;
      }
    } catch (error) {
      if ([5, 6].includes(error.errcode & 255)) return snapshot;
      throw error;
    }

    const managers = new Map();
    const workers = new Map();
    const events = [];
    for (const group of groups) {
      const { owner, directory, task, binding } = group;
      const id = idFor(workerIds, group.key, "worker");
      const managerId = idFor(managerIds, owner, "manager");
      const prior = priorWorkers.get(id);
      const state = workerState(task);
      const active = ongoing.has(state);
      const mode =
        (active ? task.execution_mode : (binding?.execution_mode ?? task?.execution_mode)) === "cli" ? "cli" : "app";
      const threadId = binding?.thread_id ?? task?.thread_id;
      const progress =
        active && mode === "cli" && task.writer_pid ? progressSummary(readLiveProgress(stateRoot, task, now)) : null;
      const changedState = prior?.state !== state || prior?.taskId !== task?.id;
      let startedAt = null;
      if (active) {
        // Existing work has no saved start timestamp. An observed transition to running does.
        startedAt =
          changedState && prior?.taskId === task.id && state === "running" && dispatchStates.has(prior.state)
            ? task.updated_at
            : (prior?.taskId === task.id && prior.startedAt) || task.created_at || null;
      }
      const branch = clean(binding?.worktree_branch, 100) || null;
      const attention = attentionText(task);
      const view = {
        id,
        label: branch ?? clean(basename(directory), 100),
        directory: clean(directory, 320),
        branch,
        session: clean(group.session, 48),
        threadTitle: null,
        threadCode: clean(threadId?.slice(0, 8), 8) || null,
        mode,
        state,
        startedAt,
        attention,
        progress,
        report: group.receipt ?? null,
      };
      workers.set(id, { taskId: task?.id, state, startedAt, progress });
      if (!managers.has(managerId))
        managers.set(managerId, {
          id: managerId,
          label: clean(ownerLabel(codes.get(owner)), 220),
          workspace: clean(basename(binding?.repo_root ?? directory), 100),
          workers: [],
          runningCount: 0,
          attentionCount: 0,
        });
      const manager = managers.get(managerId);
      manager.workers.push(view);
      if (state === "running") manager.runningCount++;
      if (attention) manager.attentionCount++;

      const emit = (type, label = "") =>
        events.push({
          id: `event-${++sequence}`,
          type,
          workerId: id,
          managerId,
          label,
          time: new Date(now).toISOString(),
        });
      if (changedState) {
        if (dispatchStates.has(state)) emit("dispatch");
        if (state === "running") emit("working");
        if (attention) emit("attention");
        if (prior && ["reported", "no_report"].includes(state)) emit("report");
      }
      const oldProgress = prior?.taskId === task?.id ? prior?.progress : null;
      for (const summary of newOperations(progress, oldProgress).slice(0, 4)) emit("operation", summary);
    }

    priorWorkers = workers;
    const managerList = [...managers.values()];
    for (const manager of managerList) {
      manager.workerCount = manager.workers.length;
      manager.branchCount = new Set(manager.workers.map((worker) => worker.directory)).size;
    }
    const next = JSON.stringify(managerList);
    const recent = [...snapshot.events, ...events].filter((event) => workers.has(event.workerId)).slice(-eventLimit);
    if (next === topology && !events.length) return snapshot;
    topology = next;
    snapshot = { workspace, managers: managerList, events: recent };
    return snapshot;
  }

  return {
    read,
    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}
