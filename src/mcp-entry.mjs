import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import core from "../core.cjs";
import {
  assertNoDirectWriter, bindingStatus, clearExpiredReports, dismissTask, dispatchLeaseMs, latestTasksBySession, listTasks, ongoing,
  refreshTask, releaseAbandonedWriter, taskIdsForTurn, validateFollowUp, waitingForUser, worktreeOccupancy,
} from "./task-state.mjs";
import { excerpt, parseOutcome, receiptInstruction, recentReplies, reportFields } from "./receipt.mjs";
import { exportReport } from "./report-files.mjs";
import { decodeDraftSpec, draftUriLimit, encodeDraftSpec, materializeDraftSpec } from "./draft-specs.mjs";
import { addWorktree, inspectWorktree, planWorktree, worktreeEnvironment, worktreeOverview } from "./worktree.mjs";
import { DirectRun, threadHasActiveWriter } from "./direct-run.mjs";
import { listCodexModels, listCodexThreads, validateModelOverrides } from "./codex-discovery.mjs";
import { validateImagePaths } from "./image-input.mjs";
import { encodeLiveEvidence, evidenceFields } from "./turn-evidence.mjs";

const {
  bindingWorktree, CodexReader, defaultSession, getBinding, markAccepted, openDatabase, queueTask,
  sameWorkspace, saveBinding, startDesktop, threadIdFrom, transaction, workspacePath,
} = core;
const [, , directory, statePath, codex, defaultMode = "app", ...extraArgs] = process.argv;
if (!["app", "cli"].includes(defaultMode) || extraArgs.length) {
  throw new Error("Usage: node mcp.cjs <workspace> <state-db> <codex> [app|cli]");
}
const workspace = workspacePath(directory);
const database = openDatabase(statePath);
const stateRoot = statePath === ":memory:" ? null : dirname(resolve(statePath));
clearExpiredReports(database, stateRoot);
const reader = new CodexReader(codex, { cwd: workspace });
const server = new McpServer({ name: "agy-codex-bridge", version: "0.1.0" }, {
  instructions: "Use bridge tools directly.",
});
const watching = new Set();
const activeDispatches = new Set();
const directLaunches = new Set();
const directRuns = new Map();
const taskChanges = new EventEmitter();
let stopping = false;
let shutdown;
const appTakeover = "该 Codex 会话正被其他进程占用，任务已自动转入 App 队列，沿用该会话的沙箱和审批设置。";
const completedWatches = new Map();
const completedWatchLimit = 1024;
const inlineReportByteLimit = 12_288;
const inlineReportJsonByteLimit = 14_336;
const codexTerminalStates = new Set(["reported", "no_report", "failed", "interrupted"]);
const sessionNameParam = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/).optional()
  .describe("目标并行会话名。省略时使用 default。");
const evidenceModeParam = z.enum(["compact", "full", "none"]).optional()
  .describe("执行证据。compact 为精简证据，full 展开已保留的完整证据，none 省略证据。");

function conversationOwner(context) {
  const owner = context._meta?.["antigravity.google/root_conversation_id"];
  if (typeof owner !== "string" || !owner.trim() || owner.length > 200) {
    throw new Error("Antigravity 未提供会话 ID。请使用支持 MCP 根会话元数据的 agy 1.4.4 或更新版本。");
  }
  return owner;
}

function assertRunning() {
  if (stopping) throw new Error("桥接正在关闭。");
}

function taskById(owner, id) {
  return database.prepare("SELECT * FROM tasks WHERE owner = ? AND id = ?").get(owner, id);
}

function taskInSession(owner, id, sessionName) {
  const task = taskById(owner, id);
  if (!task) throw new Error("当前 Antigravity 对话没有这条桥接任务。");
  if (task.session_name !== sessionName) throw new Error(`任务属于并行会话 ${task.session_name}，请指定该并行会话。`);
  return task;
}

async function bindingOverview(owner, reconcileWriters = true) {
  if (reconcileWriters) {
    const writers = database.prepare("SELECT id, writer_pid, state, detail FROM tasks WHERE owner = ? AND writer_pid IS NOT NULL")
      .all(owner);
    for (const writer of writers) releaseAbandonedWriter(database, writer);
  }
  const rows = database.prepare("SELECT * FROM bindings WHERE owner = ? ORDER BY session_name").all(owner);
  const latestTasks = latestTasksBySession(database, owner);
  return Promise.all(rows.map(async row => {
    let directory = row.workspace;
    if (directory === null && row.thread_id) {
      const current = await bindingStatus(database, owner, readThread, row.session_name);
      if (current.bound_thread_id === row.thread_id) directory = current.bound_workspace;
    }
    return {
      session_name: row.session_name, thread_id: row.thread_id, pending_task_id: row.pending_task_id,
      workspace: directory, worktree: bindingWorktree(row), execution_mode: row.execution_mode,
      latest_task: latestTasks.get(row.session_name) ?? null,
    };
  }));
}

function worktreeNotice(worktree) {
  if (!worktree) return null;
  const branch = worktree.branch ? `（分支 ${worktree.branch}）` : "";
  return `工作树已保留在 ${worktree.path}${branch}，请按需自行合并或清理。`;
}

function reply(data) {
  return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
}

function textReply(data) {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

function reportStatus(task, watchState, extra = {}, {
  reportMode = "none", evidenceMode = "none", turnTaskIds = taskIdsForTurn(database, task),
} = {}) {
  const binding = getBinding(database, task.owner, task.session_name);
  const worktree = binding?.workspace && sameWorkspace(binding.workspace, task.workspace) ? bindingWorktree(binding) : null;
  const outcome = parseOutcome(task.state, task.report);
  const render = reportMode === "none" && evidenceMode === "none" ? reply : textReply;
  const result = {
    task_id: task.id,
    session_name: task.session_name,
    state: task.state,
    ...(outcome && { outcome: outcome.outcome }),
    workspace: task.workspace,
    thread_id: task.thread_id,
    thread_url: task.thread_id ? `codex://threads/${task.thread_id}` : null,
    turn_id: task.turn_id,
    execution_mode: task.execution_mode,
    app_fallback: Boolean(task.desktop_fallback),
    ...(task.desktop_fallback && { execution_note: appTakeover }),
    approvals: task.approvals_json ? JSON.parse(task.approvals_json) : [],
    ...evidenceFields(task.tool_results_json, evidenceMode),
    ...(turnTaskIds.length > 1 && { shared_turn_task_ids: turnTaskIds }),
    ...reportFields(task.report, reportMode, outcome?.summary),
    ...(task.state === "reported" && task.report === null && {
      report_note: "任务已完成。本地保存的完整回复已不可用。桥接会自动清理超过 30 天的完整回复。",
    }),
    detail: task.detail && excerpt(task.detail, 500),
    created_at: task.created_at,
    updated_at: task.updated_at,
    bound_thread_id: binding?.thread_id ?? null,
    worktree,
    ...(worktree && ["dismissed", "cancelled"].includes(task.state) && { worktree_note: worktreeNotice(worktree) }),
    can_follow_up: Boolean(task.thread_id && task.thread_id === binding?.thread_id && !["dismissed","cancelled"].includes(task.state)),
    ...(watchState && { watch_state: watchState }),
    ...extra,
  };
  if (reportMode !== "full" || !task.report) return render(result);
  if (Buffer.byteLength(task.report) <= inlineReportByteLimit) {
    const inline = render(result);
    if (Buffer.byteLength(JSON.stringify(inline)) <= inlineReportJsonByteLimit) return inline;
  }

  const summary = { ...result, ...reportFields(task.report, "summary", outcome?.summary) };
  if (Buffer.byteLength(JSON.stringify(JSON.stringify(summary.report))) > 3600) {
    summary.report = excerpt(summary.report, 400);
    summary.report_truncated = true;
  }
  try {
    if (!stateRoot) throw new Error("缺少报告状态目录。");
    return render({ ...summary, ...exportReport(database, stateRoot, task, outcome?.outcome) });
  } catch {
    return render({ ...summary, report_kind: summary.report_kind === "full" ? "summary" : summary.report_kind,
      report_note: "无法导出全文文件，已返回摘要。请检查桥接受管报告目录后重试。" });
  }
}

function completedWatch(task, signal, report) {
  signal.throwIfAborted();
  if (!task.thread_id || !task.turn_id || !codexTerminalStates.has(task.state)) {
    return reportStatus(task, undefined, {}, report);
  }

  const turnTaskIds = taskIdsForTurn(database, task);
  const key = JSON.stringify([task.owner, task.thread_id, task.turn_id]);
  const previous = completedWatches.get(key);
  const upgradesReport = previous?.reportMode === "summary" && report.reportMode === "full";
  if (previous && turnTaskIds.length > 1 && !upgradesReport) {
    return reportStatus(task, undefined, {
      shared_turn_reported_by: previous.taskId,
      report_note: "同一 Codex 回合的结果已由其他等待通知返回，可查询任务查看完整回复。",
    }, { turnTaskIds });
  }

  const result = reportStatus(task, undefined, {}, { ...report, turnTaskIds });
  // Track the deepest result even if another task is only associated with this turn later.
  if (!previous || upgradesReport) {
    if (!previous && completedWatches.size >= completedWatchLimit) completedWatches.delete(completedWatches.keys().next().value);
    completedWatches.set(key, { taskId: task.id, reportMode: report.reportMode });
  }
  return result;
}

async function readThread(threadId) {
  const { thread } = await reader.read("thread/read", { threadId, includeTurns: false });
  if (thread?.id !== threadId || !thread.cwd) throw new Error("找不到带本机工作目录的 Codex 会话。");
  return { directory: workspacePath(thread.cwd), name: thread.name ?? null };
}

async function readDispatchWorkspace(threadId, savedWorkspace, mode) {
  try {
    return (await readThread(threadId)).directory;
  } catch (error) {
    if (error.code !== -32600 || !error.message.startsWith(`thread not loaded: ${threadId}`)) throw error;
    // The history reader has its own app-server. Let the CLI process attempt to resume the same thread.
    if (mode === "cli" && savedWorkspace) {
      try { return workspacePath(savedWorkspace); }
      catch { /* Report the unavailable directory with the recovery choices below. */ }
    }
    const hint = mode === "cli"
      ? "没有可用的已绑定目录。请重新绑定可在本机 Codex CLI 读取的会话，或用 CLI 模式新开会话。"
      : '如有 Codex App，请打开该会话后重试。仅用 CLI 时，可指定 execution_mode: "cli" 重试或新开会话。';
    throw new Error(`未派发任务。Codex 无法读取绑定会话 ${threadId}（thread/read: thread not loaded）。${hint}`, { cause: error });
  }
}

function setBindingMode(owner, sessionName, threadId, mode) {
  database.prepare("UPDATE bindings SET execution_mode = ? WHERE owner = ? AND session_name = ? AND thread_id = ?")
    .run(mode, owner, sessionName, threadId);
}

function draftUri(directory, message) {
  return `codex://threads/new?${new URLSearchParams({ path: directory, prompt: message })}`;
}

function prepareAppDraft(task) {
  if (!task.draft_prompt) throw new Error("原草稿已不可用，请查看原任务。");
  const spec = decodeDraftSpec(task.draft_prompt);
  if (spec) return materializeDraftSpec(database, stateRoot, task, spec, draftUri);
  const uri = draftUri(task.workspace, task.draft_prompt);
  if (uri.length > draftUriLimit) throw new Error(`原草稿链接超过 ${draftUriLimit} 字符，请核对原任务。`);
  return { uri };
}

function assertBindSlot(binding, threadId) {
  if (binding?.pending_task_id) {
    throw new Error("目标并行会话已有待处理的首个任务。请先查询、恢复或明确放弃原任务，再绑定派发。");
  }
  if (binding?.thread_id && binding.thread_id !== threadId) {
    throw new Error("目标并行会话已绑定到其他 Codex 会话。请先明确换绑或解绑，再派发。");
  }
}

function createTask(id, owner, sessionName, prompt, target, explicitNewChat, pendingTaskId) {
  assertRunning();
  const markedPrompt = `[AGY Codex task: ${id}]\n\n${prompt}`;
  return transaction(database, () => {
    const binding = getBinding(database, owner, sessionName);
    assertNoDirectWriter(database, owner, sessionName, target.threadId);
    if (target.bindSession) {
      assertBindSlot(binding, target.threadId);
      const savedMode = binding?.thread_id ? binding.execution_mode : defaultMode;
      if (!target.requestedMode && savedMode !== target.mode) {
        throw new Error("目标并行会话的执行模式在派发前发生了变化，请核对后重试。");
      }
      const previous = bindingWorktree(binding);
      const worktree = target.boundWorktree;
      if (worktree && previous && sameWorkspace(worktree.path, previous.path)) worktree.base_commit = previous.base_commit;
      saveBinding(database, owner, sessionName, target.threadId, null, target.directory, worktree, savedMode);
    } else if (!explicitNewChat && (binding?.thread_id ?? null) !== target.threadId) {
      throw new Error("当前绑定在派发任务前发生了变化，请确认目标会话。");
    }
    if (binding?.pending_task_id) {
      const pending = taskById(owner, binding.pending_task_id);
      if (pending && ongoing.has(pending.state) &&
        (!explicitNewChat || binding.pending_task_id !== pendingTaskId || pending.state === "dispatching")) return { pending };
    }
    const newChat = !target.threadId;
    const message = markedPrompt + receiptInstruction;
    let savedDraft = null;
    if (newChat && target.mode === "app") {
      savedDraft = draftUri(target.directory, message).length > draftUriLimit ? encodeDraftSpec(prompt) : message;
    }
    database.prepare(`
      INSERT INTO tasks (id, owner, session_name, workspace, thread_id, state, dispatch_deadline, draft_prompt,
        execution_mode, writer_pid)
      VALUES (?, ?, ?, ?, ?, 'dispatching', ?, ?, ?, ?)
    `).run(id, owner, sessionName, target.directory, target.threadId, Date.now() + dispatchLeaseMs,
      savedDraft, target.mode, target.mode === "cli" ? process.pid : null);
    if (newChat) {
      saveBinding(database, owner, sessionName, null, id, target.directory, target.worktree, target.mode);
    } else if (target.requestedMode === "app") {
      setBindingMode(owner, sessionName, target.threadId, "app");
    }
    return { id, message, previousBinding: binding };
  });
}

function failBeforeDispatch(owner, sessionName, task, detail) {
  transaction(database, () => {
    database.prepare(`
      UPDATE tasks SET state = 'dispatch_failed', detail = ?, dispatch_deadline = NULL, draft_prompt = NULL, writer_pid = NULL
      WHERE id = ? AND state = 'dispatching'
    `).run(detail, task.id);
    if (getBinding(database, owner, sessionName)?.pending_task_id !== task.id) return;
    const previous = task.previousBinding;
    if (previous) {
      saveBinding(database, owner, sessionName, previous.thread_id, previous.pending_task_id,
        previous.workspace, bindingWorktree(previous), previous.execution_mode);
    } else {
      database.prepare("DELETE FROM bindings WHERE owner = ? AND session_name = ?").run(owner, sessionName);
    }
  });
}

function storeApprovals(taskId, approvals) {
  let state = "running";
  if (approvals.length) {
    state = approvals.some(request => request.type !== "user_input") ? "waiting_approval" : "waiting_user_input";
  }
  const update = database.prepare(`
    UPDATE tasks SET state = ?, approvals_json = ?
    WHERE id = ? AND writer_pid = ? AND state IN ('running', 'waiting_approval', 'waiting_user_input')
  `).run(state, approvals.length ? JSON.stringify(approvals) : null, taskId, process.pid);
  if (update.changes) taskChanges.emit(taskId);
}

function serializeDirectEvidence(run) {
  return encodeLiveEvidence(run.toolEvidence, run.evidence);
}

async function finishDirect(taskId, run) {
  const { turn, final, unsettledTools, error } = await run.done;
  let state = "dispatch_unknown";
  let detail = null;
  const report = final && run.withoutAttachmentPaths(final);
  if (turn?.status === "completed") {
    state = report?.trim() ? "reported" : "no_report";
    if (state === "no_report") detail = "Codex 回合已完成，记录中没有最终文字回复。";
    if (unsettledTools) detail = [detail, "收尾窗口内仍有工具项未返回结果。"].filter(Boolean).join(" ");
  } else if (turn?.status === "interrupted") {
    state = "interrupted";
    detail = "Codex 回合已中止。";
  } else if (turn?.status === "failed") {
    state = "failed";
    detail = run.describeFailure(turn.error?.message ?? "Codex 回合失败。");
  } else {
    detail = `CLI 模式未收到最终状态：${run.describeFailure(error?.message ?? "未知错误")} 请核对原任务，避免重复派发任务。`;
  }
  try {
    database.prepare(`
      UPDATE tasks SET state = 'finishing', report = ?, detail = ?, tool_results_json = ?, approvals_json = NULL
      WHERE id = ? AND writer_pid = ?
    `).run(state === "reported" ? report : null, detail, serializeDirectEvidence(run), taskId, process.pid);
  } finally {
    if (await run.close()) {
      database.prepare(`
        UPDATE tasks SET state = ?, writer_pid = NULL, dispatch_deadline = NULL
        WHERE id = ? AND writer_pid = ?
      `).run(state, taskId, process.pid);
      directRuns.delete(taskId);
      taskChanges.emit(taskId);
    } else {
      recordUnconfirmedDirect(taskId, run, "无法确认占用该会话的 Codex CLI 进程已退出。");
    }
  }
}

function recordUnconfirmedDirect(taskId, run, reason) {
  const detail = `${reason} 请先退出正在占用该会话的桥接进程，再查询原任务，避免重复派发任务。`;
  database.prepare(`
    UPDATE tasks SET state = 'dispatch_unknown', detail = ?, tool_results_json = ?, dispatch_deadline = NULL, approvals_json = NULL
    WHERE id = ? AND writer_pid = ?
  `).run(detail, serializeDirectEvidence(run), taskId, process.pid);
  directRuns.delete(taskId);
  taskChanges.emit(taskId);
}

async function validateDirectModel(directory, options) {
  if (directory === workspace) return validateModelOverrides(reader, directory, options);
  const targetReader = new CodexReader(codex, { cwd: directory });
  try { return await validateModelOverrides(targetReader, directory, options); }
  finally { await targetReader.close(); }
}

async function launchDirect(owner, sessionName, task, target, { sandbox, approvalPolicy, model, effort, imagePaths, hasDirectOverrides }) {
  let run;
  try {
    const checkResumedModel = target.threadId && (model || effort)
      ? resumed => validateDirectModel(target.directory, { model, effort, resumed }) : undefined;
    const validatedModel = (model || effort) && !target.threadId
      ? await validateDirectModel(target.directory, { model, effort }) : undefined;
    assertRunning();
    run = new DirectRun(codex, target.directory, sandbox, approvals => storeApprovals(task.id, approvals));
    directRuns.set(task.id, run);
    const turnId = await run.start({
      threadId: target.threadId, taskId: task.id, message: task.message, sandbox, approvalPolicy,
      model: validatedModel, effort, imagePaths, checkResumedModel,
      onThread: threadId => database.prepare("UPDATE tasks SET thread_id = ? WHERE id = ? AND writer_pid = ?")
        .run(threadId, task.id, process.pid),
    });
    transaction(database, () => {
      markAccepted(database, task.id, run.threadId, turnId, process.pid);
      database.prepare("UPDATE tasks SET dispatch_deadline = NULL WHERE id = ?").run(task.id);
      setBindingMode(owner, sessionName, run.threadId, "cli");
    });
    storeApprovals(task.id, run.approvals);
    run.finished = finishDirect(task.id, run);
    void run.finished.catch(error => process.stderr.write(`AGY Codex Bridge: ${error.message}\n`));
    return "started";
  } catch (error) {
    if (run && !await run.close()) {
      recordUnconfirmedDirect(task.id, run, "无法确认占用该会话的 Codex CLI 进程已退出。");
      return "failed";
    }
    const source = error.method ? `（${error.method} ${error.code}）` : "";
    const reason = run ? run.describeFailure(error.message) : error.message;
    if (run?.turnRequested && !run.rejectedBeforeAcceptance(error)) {
      recordUnconfirmedDirect(task.id, run, `CLI 模式任务发送状态未确认${source}：${reason}`);
      return "failed";
    }
    directRuns.delete(task.id);
    if (!stopping && target.threadId && threadHasActiveWriter(error)) {
      if (hasDirectOverrides) {
        failBeforeDispatch(owner, sessionName, task, '该 Codex 会话正被其他进程占用。此任务含 CLI 专属选项或图片附件，未加入 App 队列。请等待会话空闲后重试。若要改用 App 模式，请先确认可以去掉这些选项和附件，再指定 execution_mode: "app"。');
        taskChanges.emit(task.id);
        return "failed";
      }
      transaction(database, () => {
        database.prepare("UPDATE tasks SET execution_mode = 'app', desktop_fallback = 1 WHERE id = ?").run(task.id);
        setBindingMode(owner, sessionName, target.threadId, "app");
      });
      return "fallback";
    }
    failBeforeDispatch(owner, sessionName, task, `CLI 模式未派发任务${source}：${reason}`);
    taskChanges.emit(task.id);
    return "failed";
  }
}

async function waitForTaskChange(task, ms, signal) {
  if (!directRuns.has(task.id)) {
    await delay(Math.min(ms, 250), undefined, { signal });
    return;
  }
  const timeout = AbortSignal.timeout(ms);
  try {
    await once(taskChanges, task.id, { signal: AbortSignal.any([signal, timeout]) });
  } catch (error) {
    signal.throwIfAborted();
    if (!timeout.aborted) throw error;
  }
}

async function waitForResult(owner, taskId, waitSeconds, interval, signal) {
  const deadline = Date.now() + waitSeconds * 1000;
  do {
    signal.throwIfAborted();
    let task = taskById(owner, taskId);
    if (!task) throw new Error("当前 Antigravity 对话没有这条桥接任务。");
    if (releaseAbandonedWriter(database, task)) task = taskById(owner, taskId);
    if (waitingForUser.has(task.state)) return task;
    if (task.writer_pid) {
      const remaining = deadline - Date.now();
      if (remaining <= 0 || task.state === "dispatch_unknown") return task;
      await waitForTaskChange(task, remaining, signal);
      continue;
    }
    if (!ongoing.has(task.state)) return task;
    try {
      await refreshTask(database, reader, task, activeDispatches, signal);
    } catch (error) {
      const latest = taskById(owner, taskId);
      if (latest && !ongoing.has(latest.state)) return latest;
      throw error;
    }
    task = taskById(owner, taskId);
    const remaining = deadline - Date.now();
    if (!ongoing.has(task.state) || remaining <= 0) return task;
    if (task.execution_mode === "cli" && task.state === "dispatch_unknown") return task;
    await delay(Math.min(interval, remaining), undefined, { signal });
  } while (true);
}

server.registerTool("bind", {
  description: "将用户明确给出的本机 Codex 会话深链接或 UUID 绑定到当前 Antigravity 对话。只查询会话与目录，不派发任务。",
  inputSchema: { session: z.string().min(1).max(200), session_name: sessionNameParam },
}, async ({ session, session_name: sessionName = defaultSession }, context) => {
  const owner = conversationOwner(context);
  const threadId = threadIdFrom(session);
  const thread = await readThread(threadId);
  const worktree = await inspectWorktree(thread.directory);
  assertRunning();
  transaction(database, () => {
    assertNoDirectWriter(database, owner, sessionName);
    const previous = bindingWorktree(getBinding(database, owner, sessionName));
    if (worktree && previous && sameWorkspace(worktree.path, previous.path)) worktree.base_commit = previous.base_commit;
    saveBinding(database, owner, sessionName, threadId, null, thread.directory, worktree, defaultMode);
  });
  return reply({
    state: "bound", session_name: sessionName, thread_id: threadId, workspace: thread.directory, name: thread.name,
    worktree, execution_mode: defaultMode,
    thread_url: `codex://threads/${threadId}`,
  });
});

server.registerTool("unbind", {
  description: "当用户说“取消绑定”或“解绑”时，清除当前 Antigravity 对话的 Codex 目标和待绑定请求。已发出的任务仍可查询。",
  inputSchema: { session_name: sessionNameParam },
}, async ({ session_name: sessionName = defaultSession }, context) => {
  assertRunning();
  const owner = conversationOwner(context);
  const binding = transaction(database, () => {
    assertNoDirectWriter(database, owner, sessionName);
    return database.prepare("DELETE FROM bindings WHERE owner = ? AND session_name = ? RETURNING *").get(owner, sessionName);
  });
  const worktree = bindingWorktree(binding);
  return reply({
    state: "unbound",
    session_name: sessionName,
    previous_thread_id: binding?.thread_id ?? null,
    worktree,
    worktree_note: worktreeNotice(worktree),
    detail: binding ? "已取消目标并行会话的 Codex 绑定。" : "目标并行会话没有绑定 Codex 会话。",
  });
});

server.registerTool("submit", {
  description: `向目标并行会话派发任务。新会话的默认模式为 ${defaultMode}。app 使用 Codex App 模式，为新会话打开 App 草稿，将已有会话的任务加入 App 队列。cli 使用 Codex CLI 模式启动回合。已有绑定沿用保存的模式，直到显式切换或自动转入 App 队列。新会话可用 worktree 隔离。`,
  inputSchema: {
    prompt: z.string().trim().min(1).max(12000),
    new_chat: z.boolean().optional(),
    session_name: sessionNameParam,
    bind_session: z.string().min(1).max(200).optional().describe("用户明确要求绑定并派发时，传目标 Codex 会话深链接或 UUID。仅用于空槽位或相同目标。"),
    worktree: z.boolean().optional().describe("为新会话创建独立 Git 工作树。"),
    execution_mode: z.enum(["app", "cli"]).optional(),
    sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]).optional().describe("CLI 模式的沙箱覆盖，省略时沿用 Codex 配置。"),
    approval_policy: z.enum(["never", "on-request", "untrusted"]).optional().describe("CLI 模式的审批策略覆盖。"),
    model: z.string().trim().min(1).optional().describe("CLI 模式的模型标识，按工作区或已有会话的实际提供商核对。"),
    effort: z.string().trim().min(1).optional().describe("CLI 模式的推理强度，必须受目标模型支持。"),
    persist_thread_settings: z.boolean().default(false).describe("仅在用户明确同意时设为 true，允许覆盖已有绑定会话后续回合的默认模型或推理强度。"),
    image_paths: z.array(z.string().min(1)).max(4).optional().describe("CLI 模式图片附件的本机绝对路径，支持 PNG、JPEG、WebP，每张最多 10 MiB。"),
    follow_up_task_id: z.string().uuid().optional().describe("跟进任务时传原任务 ID，以核对目标会话。"),
  },
}, async ({
  prompt, new_chat: newChat, session_name: sessionName = defaultSession, bind_session: bindSession, worktree: isolated,
  follow_up_task_id: followUpTaskId, execution_mode: requestedMode, sandbox, approval_policy: approvalPolicy,
  model, effort, persist_thread_settings: persistThreadSettings, image_paths: imagePaths = [],
}, context) => {
  assertRunning();
  const owner = conversationOwner(context);
  const binding = getBinding(database, owner, sessionName);
  if (bindSession && (newChat || isolated || followUpTaskId)) {
    throw new Error("bind_session 与 new_chat: true、worktree: true、follow_up_task_id 互斥。");
  }
  const bindThreadId = bindSession ? threadIdFrom(bindSession) : null;
  if (bindThreadId) assertBindSlot(binding, bindThreadId);
  let threadId = newChat ? null : bindThreadId ?? binding?.thread_id ?? null;
  if (followUpTaskId) threadId = validateFollowUp(database, owner, followUpTaskId, newChat, sessionName);
  if (threadId && isolated) throw new Error("只能为新会话创建工作树。请选择未绑定的并行会话或明确另开会话。");
  const mode = requestedMode ?? (threadId && binding?.thread_id ? binding.execution_mode : defaultMode);
  const hasDirectOverrides = Boolean(sandbox || approvalPolicy || model || effort || imagePaths.length);
  if (mode === "app" && (hasDirectOverrides || persistThreadSettings)) {
    throw new Error('App 模式不接受 CLI 专属选项或图片附件。请指定 execution_mode: "cli"。');
  }
  if (threadId && (model || effort) && !persistThreadSettings) {
    throw new Error("未派发任务。指定模型或推理强度会改变已绑定会话后续回合的默认设置。请新开独立的并行会话，或在用户明确同意后传 persist_thread_settings: true。");
  }
  if (imagePaths.length) await validateImagePaths(imagePaths);
  const id = randomUUID();
  const worktree = isolated ? await planWorktree(workspace, id, sessionName) : null;
  const boundThread = bindThreadId ? await readThread(bindThreadId) : null;
  const boundWorktree = boundThread ? await inspectWorktree(boundThread.directory) : null;
  const actualWorkspace = boundThread?.directory ??
    (threadId ? await readDispatchWorkspace(threadId, binding.workspace, mode) : worktree?.path ?? workspace);
  const target = { directory: actualWorkspace, threadId, worktree, mode, requestedMode, bindSession: Boolean(bindThreadId), boundWorktree };
  const task = createTask(id, owner, sessionName, prompt, target, newChat, binding?.pending_task_id);
  if (task.pending) {
    return reportStatus(task.pending, null, {
      new_task_dispatched: false,
      detail: "未派发新任务。该并行会话的首个任务尚未结束，请查询、恢复或放弃原任务。"
        + (task.pending.detail ?? ""),
    });
  }
  let state = threadId ? "queued" : "awaiting_send";
  let detail = threadId ? "已入队，等待 Codex App 领取。" : "请在 Codex App 审核预填任务并点发送。";
  let environment = {};
  let draftSpec = {};
  activeDispatches.add(task.id);
  try {
    if (worktree) {
      try {
        await addWorktree(worktree);
        environment = await worktreeEnvironment(worktree);
        if (getBinding(database, owner, sessionName)?.pending_task_id !== task.id) {
          throw new Error("并行会话在创建工作树期间已变更，未派发任务。");
        }
      } catch (error) {
        const failure = `${error.message} 工作树目标路径为 ${worktree.path}（分支 ${worktree.branch}）。`;
        failBeforeDispatch(owner, sessionName, task, failure);
        return reportStatus(taskById(owner, task.id), null, { new_task_dispatched: false, worktree, detail: failure });
      }
    }
    if (stopping) {
      failBeforeDispatch(owner, sessionName, task, "桥接正在关闭，未派发任务。");
      return reportStatus(taskById(owner, task.id), null, { new_task_dispatched: false, ...(worktree && { worktree }), ...environment });
    }
    if (mode === "cli") {
      const launch = launchDirect(owner, sessionName, task, target, { sandbox, approvalPolicy, model, effort, imagePaths, hasDirectOverrides });
      directLaunches.add(launch);
      let result;
      try { result = await launch; }
      finally { directLaunches.delete(launch); }
      if (result !== "fallback") return reportStatus(taskById(owner, task.id), null, environment);
      detail = appTakeover;
    }
    if (threadId) await queueTask(codex, actualWorkspace, threadId, task.message);
    else {
      if (getBinding(database, owner, sessionName)?.pending_task_id !== task.id) throw new Error("并行会话已变更，未打开 App 草稿。");
      const { uri, ...fields } = prepareAppDraft(taskById(owner, task.id));
      draftSpec = fields;
      await startDesktop(uri);
    }
  } catch (error) {
    const queueDidNotStart = bindThreadId && error.syscall === `spawn ${codex}`;
    if (queueDidNotStart || (!threadId && error.code !== "APP_OPEN_UNCONFIRMED")) {
      const failure = queueDidNotStart ? `未启动 Codex App 队列（${error.code}）。已保留会话绑定。` : error.message;
      failBeforeDispatch(owner, sessionName, task, failure);
      taskChanges.emit(task.id);
      return reportStatus(taskById(owner, task.id), null, {
        new_task_dispatched: false, ...(worktree && { worktree, worktree_note: worktreeNotice(worktree) }), ...environment, ...draftSpec,
      });
    }
    state = "dispatch_unknown";
    detail = error.message;
    if (threadId) {
      const stderr = error.stderr?.replace(/codex:\/\/[^\s"'<>]+/gi, "[Codex URL redacted]").trim().slice(0, 500);
      const reason = error.killed ? "本机调度超时" : stderr || error.code || "进程返回错误";
      detail = `队列投递未确认：${reason}。请先查看原任务，避免重复派发任务。`;
    }
  } finally {
    activeDispatches.delete(task.id);
  }
  database.prepare(`
    UPDATE tasks SET state = ?, detail = ?, dispatch_deadline = NULL, writer_pid = NULL
    WHERE id = ? AND state IN ('dispatching', 'dispatch_unknown')
  `).run(state, detail, task.id);
  taskChanges.emit(task.id);
  return reportStatus(taskById(owner, task.id), null, { ...environment, ...draftSpec });
});

function directProgress(task) {
  const run = connectedDirectRun(task);
  if (run) return { available: true, ...run.progress, can_steer: true, can_interrupt: true };
  if (task.execution_mode !== "cli") return { available: false, reason: "app_mode" };
  return { available: false, reason: ongoing.has(task.state) ? "no_active_connection" : "not_running" };
}

server.registerTool("status", {
  description: "查询当前 Antigravity 任务状态。include_progress=true 查看本进程中的 CLI 进度快照。report_mode=summary 查看结果摘要，full 查看完整回复或报告文件。可等待至多 25 秒。",
  inputSchema: {
    task_id: z.string().uuid().optional(),
    session_name: sessionNameParam,
    wait_seconds: z.number().int().min(0).max(25).optional(),
    report_mode: z.enum(["none", "summary", "full"]).optional(),
    evidence_mode: evidenceModeParam,
    include_bindings: z.boolean().optional().describe("附带全部并行会话的绑定总览和当前绑定目录。未指定 task_id 时默认开启。"),
    include_progress: z.boolean().optional(),
  },
}, async ({
  task_id: taskId, session_name: sessionName = defaultSession, wait_seconds: waitSeconds = 0,
  report_mode: reportMode = "none", evidence_mode: evidenceMode = reportMode === "summary" ? "compact" : "none",
  include_bindings: includeBindings = taskId === undefined, include_progress: includeProgress = false,
}, context) => {
  const owner = conversationOwner(context);
  taskId ??= database.prepare("SELECT id FROM tasks WHERE owner = ? AND session_name = ? ORDER BY rowid DESC LIMIT 1")
    .get(owner, sessionName)?.id;
  if (!taskId) {
    const savedBinding = getBinding(database, owner, sessionName);
    const binding = includeBindings ? await bindingStatus(database, owner, readThread, sessionName)
      : { bound_thread_id: savedBinding?.thread_id ?? null };
    return reply({
      state: "no_task",
      session_name: sessionName,
      execution_mode: getBinding(database, owner, sessionName)?.execution_mode ?? defaultMode,
      thread_id: binding.bound_thread_id,
      ...binding,
      ...(includeBindings && { bindings: await bindingOverview(owner) }),
      new_chat_workspace: workspace,
      detail: "目标并行会话还没有任务。",
      ...(includeProgress && { progress: { available: false, reason: "no_task" } }),
    });
  }
  taskInSession(owner, taskId, sessionName);
  await waitForResult(owner, taskId, waitSeconds, 2000, context.signal);
  const overview = includeBindings ? {
    ...await bindingStatus(database, owner, readThread, sessionName),
    bindings: await bindingOverview(owner),
  } : {};
  const task = taskById(owner, taskId);
  return reportStatus(task, null, {
    ...overview, ...(includeProgress && { progress: directProgress(task) }),
  }, { reportMode, evidenceMode });
});

server.registerTool("list_tasks", {
  description: "列出近期任务及各绑定的最新任务概览。all_sessions=true 汇总所有并行会话，include_worktrees=true 只读查看工作树验收和清理体检。",
  inputSchema: {
    limit: z.number().int().min(1).max(100).default(10),
    session_name: sessionNameParam,
    all_sessions: z.boolean().optional(),
    include_worktrees: z.boolean().optional(),
  },
}, async ({ limit, session_name: sessionName, all_sessions: allSessions = false, include_worktrees: includeWorktrees = false }, context) => {
  const owner = conversationOwner(context);
  if (allSessions && sessionName !== undefined) throw new Error("all_sessions: true 与 session_name 互斥，请只指定其中一个。");
  const bindings = await bindingOverview(owner, !includeWorktrees);
  const tasks = listTasks(database, owner, limit, allSessions ? null : sessionName);
  const worktrees = includeWorktrees ? await worktreeOverview(workspace, bindings, () => worktreeOccupancy(database)) : {};
  return reply({ tasks, bindings, ...worktrees });
});

server.registerTool("recent_replies", {
  description: "按需查看当前 Antigravity 对话已绑定的 Codex 会话中最近的最终回复，默认三条、最多六条；无需任务，不会续写会话。",
  inputSchema: z.strictObject({ limit: z.number().int().min(1).max(6).optional(), session_name: sessionNameParam }),
  annotations: { readOnlyHint: true, openWorldHint: false },
}, async ({ limit = 3, session_name: sessionName = defaultSession }, context) => {
  const owner = conversationOwner(context);
  const current = () => getBinding(database, owner, sessionName)?.thread_id;
  const threadId = current();
  if (!threadId) throw new Error("请先绑定要回看的 Codex 会话。");
  const replies = await recentReplies(reader, threadId, limit, context.signal);
  if (current() !== threadId) throw new Error("读取时绑定已变化，请核对会话后重试。");
  return textReply({ session_name: sessionName, thread_id: threadId, replies });
});

server.registerTool("list_codex_models", {
  description: "只读查询当前工作区的 Codex 模型配置和目录。detail=full 可查看推理强度与服务档位的说明。",
  inputSchema: z.strictObject({
    cursor: z.string().optional(), limit: z.number().int().min(1).max(100).default(30),
    detail: z.enum(["compact", "full"]).default("compact"),
  }),
  annotations: { readOnlyHint: true, openWorldHint: false },
}, async options => reply(await listCodexModels(reader, workspace, options)));

server.registerTool("list_codex_threads", {
  description: "从 Codex 本地状态索引只读列出当前工作区未归档的近期会话，按更新时间倒序。返回标题和绑定链接。",
  inputSchema: z.strictObject({ cursor: z.string().optional(), limit: z.number().int().min(1).max(30).default(10) }),
  annotations: { readOnlyHint: true, openWorldHint: false },
}, async options => reply(await listCodexThreads(reader, workspace, options)));

server.registerTool("dismiss", {
  description: "用户明确要求放弃草稿或停止跟踪时使用。仅停止本地跟踪，不代表 Codex App 已撤回执行。",
  inputSchema: { task_id: z.string().uuid() },
}, async ({ task_id: id }, context) => {
  assertRunning();
  const owner = conversationOwner(context);
  dismissTask(database, owner, id);
  return reportStatus(taskById(owner, id));
});

server.registerTool("resume_draft", {
  description: "用户明确要求恢复未发送的首个任务时，在原目录重新打开带原标记的草稿，仍需手动发送。",
  inputSchema: { task_id: z.string().uuid(), session_name: sessionNameParam },
}, async ({ task_id: id, session_name: sessionName = defaultSession }, context) => {
  const owner = conversationOwner(context);
  taskInSession(owner, id, sessionName);
  const task = await waitForResult(owner, id, 0, 0, context.signal);
  assertRunning();
  const binding = getBinding(database, owner, sessionName);
  if (!["awaiting_send", "dispatch_unknown"].includes(task.state) || task.thread_id || binding?.pending_task_id !== id) {
    throw new Error("只能恢复当前绑定中尚待发送的草稿。");
  }
  if (task.detail?.includes("无法唯一匹配")) throw new Error(task.detail);
  if (!task.draft_prompt) throw new Error("旧版草稿没有保存正文。请在 App 发送原草稿，或放弃后重新派发任务。");
  const { uri, ...draftSpec } = prepareAppDraft(task);
  let state = "awaiting_send";
  let detail = "已重新打开原草稿，请只在一个窗口点击发送。";
  try { await startDesktop(uri); }
  catch (error) {
    if (error.code !== "APP_OPEN_UNCONFIRMED") throw error;
    state = "dispatch_unknown";
    detail = error.message;
  }
  database.prepare(`
    UPDATE tasks SET state = ?, detail = ? WHERE id = ? AND state IN ('awaiting_send','dispatch_unknown')
      AND thread_id IS NULL AND draft_prompt IS NOT NULL
  `).run(state, detail, id);
  return reportStatus(taskById(owner, id), null, { new_task_dispatched: false, ...draftSpec });
});

function connectedDirectRun(task) {
  if (stopping || task.execution_mode !== "cli" || task.writer_pid !== process.pid || !task.turn_id) return null;
  const run = directRuns.get(task.id);
  if (!run?.finished || run.turnId !== task.turn_id || run.completed || run.closing || run.connectionError) return null;
  return run;
}

function activeDirectRun(owner, taskId) {
  assertRunning();
  const task = taskById(owner, taskId);
  if (!task) throw new Error("当前 Antigravity 对话没有这条桥接任务。");
  const run = connectedDirectRun(task);
  if (!run) {
    throw new Error("当前桥接没有这项任务正在运行的 CLI 回合。请先查询任务状态。");
  }
  return run;
}

server.registerTool("steer", {
  description: "按用户指示中途调整正在运行的 CLI 回合。不会另起一轮。",
  inputSchema: { task_id: z.string().uuid(), prompt: z.string().trim().min(1).max(12000) },
}, async ({ task_id: taskId, prompt }, context) => {
  const run = activeDirectRun(conversationOwner(context), taskId);
  const result = await run.steer(prompt);
  return reply({ task_id: taskId, turn_id: result.turnId, steered: true });
});

server.registerTool("interrupt", {
  description: "按用户要求中断正在运行的 CLI 回合，等待 Codex 确认最终状态。",
  inputSchema: { task_id: z.string().uuid() },
}, async ({ task_id: taskId }, context) => {
  const owner = conversationOwner(context);
  const run = activeDirectRun(owner, taskId);
  await run.interrupt();
  const timer = new AbortController();
  try {
    await Promise.race([run.finished, delay(20000, undefined, { signal: AbortSignal.any([context.signal, timer.signal]) })]);
  } finally {
    timer.abort();
  }
  const task = taskById(owner, taskId);
  return reportStatus(task, null, ongoing.has(task.state) ? { interrupt_pending: true } : {});
});

server.registerTool("approve", {
  description: "把用户对指定审批请求的明确决定传给原 CLI 回合。用户输入请求用 answer 与按问题 ID 给出的 answers。",
  inputSchema: {
    task_id: z.string().uuid(),
    request_id: z.union([z.string(), z.number().int()]),
    decision: z.enum(["accept", "decline", "cancel", "answer"]),
    answers: z.record(z.string(), z.array(z.string().max(12000))).optional(),
  },
}, async ({ task_id: taskId, request_id: requestId, decision, answers }, context) => {
  const owner = conversationOwner(context);
  const run = activeDirectRun(owner, taskId);
  await run.approve(requestId, decision, answers);
  return reportStatus(taskById(owner, taskId), null, { resolved_request_id: requestId });
});

server.registerTool("watch", {
  description: "后台等待任务到达审批、用户输入或终态。回应后仍在执行时再调用。终态默认返回摘要，report_mode=full 返回完整回复或报告文件。",
  inputSchema: {
    task_id: z.string().uuid(), report_mode: z.enum(["summary", "full"]).optional(), evidence_mode: evidenceModeParam,
  },
}, async ({
  task_id: taskId, report_mode: reportMode = "summary", evidence_mode: evidenceMode = reportMode === "full" ? "none" : "compact",
}, context) => {
  const owner = conversationOwner(context);
  const task = taskById(owner, taskId);
  if (!task) throw new Error("当前 Antigravity 对话没有这条桥接任务。");
  const report = { reportMode, evidenceMode };
  if (!ongoing.has(task.state)) return completedWatch(task, context.signal, report);
  if (watching.has(taskId)) return reportStatus(task, "already_watching");
  watching.add(taskId);
  try {
    const result = await waitForResult(owner, taskId, 3600, 5000, context.signal);
    if (waitingForUser.has(result.state)) return reportStatus(result, "action_required");
    if (result.execution_mode === "cli" && result.state === "dispatch_unknown") return reportStatus(result, "unconfirmed");
    if (ongoing.has(result.state)) return reportStatus(result, "timed_out", {}, { reportMode: "summary", evidenceMode });
    return completedWatch(result, context.signal, report);
  } finally {
    watching.delete(taskId);
  }
});

function stopBridge() {
  if (shutdown) return shutdown;
  stopping = true;
  shutdown = Promise.resolve().then(async () => {
    await server.close();
    const runs = [...directRuns.values()];
    await Promise.allSettled([reader.close(), ...runs.map(run => run.stop()), ...directLaunches]);
    await Promise.allSettled(runs.map(run => run.finished));
  }).catch(error => {
    process.stderr.write(`AGY Codex Bridge: ${error.message}\n`);
    process.exitCode = 1;
  });
  return shutdown;
}

server.server.onclose = stopBridge;
process.stdin.once("end", stopBridge);
process.on("SIGINT", stopBridge);
process.on("SIGTERM", stopBridge);
server.connect(new StdioServerTransport()).catch((error) => {
  process.stderr.write(`AGY Codex Bridge: ${error.message}\n`);
  process.exitCode = 1;
});
