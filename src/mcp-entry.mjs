import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import core from "../core.cjs";
import {
  ambiguousTaskMatchDetail,
  assertNoDirectWriter,
  bindingStatus,
  clearExpiredReports,
  dismissTask,
  dispatchLeaseMs,
  hasAmbiguousTaskMatch,
  latestTasksBySession,
  listTasks,
  ongoing,
  refreshTask,
  releaseAbandonedWriter,
  taskIdsForTurn,
  validateFollowUp,
  waitingForUser,
  worktreeOccupancy,
} from "./task-state.mjs";
import { excerpt, parseOutcome, receiptInstruction, recentReplies, reportFields } from "./receipt.mjs";
import { exportReport } from "./report-files.mjs";
import { draftUri, draftUriLimit, encodeDraftSpec, prepareAppDraft } from "./draft-specs.mjs";
import { addWorktree, inspectWorktree, planWorktree, worktreeEnvironment, worktreeOverview } from "./worktree.mjs";
import { DirectRun, threadHasActiveWriter } from "./direct-run.mjs";
import { listCodexModels, listCodexThreads, validateModelOverrides } from "./codex-discovery.mjs";
import { validateImagePaths } from "./image-input.mjs";
import {
  clearTaskAttachments,
  hasStagedAttachments,
  prepareAttachmentPrompt,
  validateWorkspaceAttachments,
} from "./attachments.mjs";
import { encodeLiveEvidence, evidenceFields } from "./turn-evidence.mjs";
import { clearAbandonedLiveProgress, createLiveProgress } from "./live-progress.mjs";

const {
  bindingWorktree,
  CodexReader,
  defaultSession,
  getBinding,
  markAccepted,
  openDatabase,
  queueTask,
  sameWorkspace,
  saveBinding,
  saveBindingCliSettings,
  startDesktop,
  threadIdFrom,
  transaction,
  workspacePath,
} = core;
const [, , directory, statePath, codex, defaultMode = "app", host, ...extraArgs] = process.argv;
if (!["app", "cli"].includes(defaultMode) || (host !== undefined && host !== "opencode") || extraArgs.length) {
  throw new Error("Usage: node mcp.cjs <workspace> <state-db> <codex> [app|cli] [opencode]");
}
const openCode = host === "opencode";
const conversation = openCode ? "OpenCode session" : "Antigravity conversation";
const workspace = workspacePath(directory);
const database = openDatabase(statePath);
const stateRoot = statePath === ":memory:" ? null : dirname(resolve(statePath));
clearExpiredReports(database, stateRoot);
clearAbandonedLiveProgress(stateRoot);
const reader = new CodexReader(codex, { cwd: workspace });
const server = new McpServer(
  { name: openCode ? "opencode-codex-bridge" : "agy-codex-bridge", version: "0.1.0" },
  {
    instructions: "Use bridge tools directly.",
  },
);
const watching = new Set();
const activeDispatches = new Set();
const directLaunches = new Set();
const directRuns = new Map();
const taskChanges = new EventEmitter();
let stopping = false;
let shutdown;
const appTakeover =
  "Another process is using this Codex chat. The task moved to the App queue and will use the chat's sandbox and approval settings.";
const completedWatches = new Map();
const completedWatchLimit = 1024;
const inlineReportByteLimit = 12_288;
const inlineReportJsonByteLimit = 14_336;
const codexTerminalStates = new Set(["reported", "no_report", "failed", "interrupted"]);
const defaultDraftWatchMs = 30_000;
const draftWatchOverrideMs = Number(process.env.AGY_BRIDGE_DRAFT_WATCH_MS);
const draftWatchMs =
  Number.isInteger(draftWatchOverrideMs) && draftWatchOverrideMs > 0
    ? Math.min(draftWatchOverrideMs, defaultDraftWatchMs)
    : defaultDraftWatchMs;
const draftNotSentDetail =
  "The draft has not been detected as sent. If it is still open in Codex App, click Send in that window.";
const sessionNameParam = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9_-]{0,39}$/)
  .optional()
  .describe("Parallel session name. Defaults to default.");
const evidenceModeParam = z
  .enum(["compact", "full", "none"])
  .optional()
  .describe("Execution evidence. compact gives a summary, full includes all retained evidence, and none omits it.");

const openCodeSession = /^[A-Za-z0-9_-]{1,200}$/u;
const openCodePrefix = "opencode:";

// Select the host once at process launch. Neither tool arguments nor per-request metadata can switch hosts.
function conversationOwner(metadata = {}) {
  const owner = metadata["antigravity.google/root_conversation_id"];
  const session = metadata["opencode.bridge/session_id"];
  if (openCode) {
    if (
      owner !== undefined ||
      metadata.owner !== undefined ||
      typeof session !== "string" ||
      !openCodeSession.test(session)
    ) {
      throw new Error("Expected an OpenCode session ID from the bridge plugin, without an owner override.");
    }
    return openCodePrefix + session;
  }
  if (typeof owner !== "string" || !owner.trim() || owner.length > 200) {
    throw new Error(
      "Antigravity did not provide a conversation ID. Use agy 1.4.4 or later for MCP root conversation metadata.",
    );
  }
  // Keep legacy IDs verbatim, but never allow a forged AGY ID to address an OpenCode row in the shared DB.
  if (
    session !== undefined ||
    (owner.startsWith(openCodePrefix) && openCodeSession.test(owner.slice(openCodePrefix.length)))
  ) {
    throw new Error("An Antigravity conversation cannot use an OpenCode identity.");
  }
  return owner;
}

// Both hosts share these handlers and their per-process writer/watch state. Discovery has no conversation owner.
function registerConversationTool(name, config, handler) {
  const { inputSchema } = config;
  if (openCode && !(inputSchema instanceof z.ZodObject)) {
    config = { ...config, inputSchema: z.strictObject(inputSchema) };
  }
  server.registerTool(name, config, (args, { _meta, signal }) =>
    handler(args, { owner: conversationOwner(_meta), signal }),
  );
}

function assertRunning() {
  if (stopping) throw new Error("The bridge is shutting down.");
}

function taskById(owner, id) {
  return database.prepare("SELECT * FROM tasks WHERE owner = ? AND id = ?").get(owner, id);
}

function requireTask(owner, id) {
  const task = taskById(owner, id);
  if (!task) throw new Error(`This ${conversation} has no such bridge task.`);
  return task;
}

function taskInSession(owner, id, sessionName) {
  const task = requireTask(owner, id);
  if (task.session_name !== sessionName)
    throw new Error(`This task belongs to session ${task.session_name}. Specify that session.`);
  return task;
}

async function bindingOverview(owner, reconcileWriters = true) {
  if (reconcileWriters) {
    const writers = database
      .prepare("SELECT id, writer_pid, state, detail FROM tasks WHERE owner = ? AND writer_pid IS NOT NULL")
      .all(owner);
    for (const writer of writers) releaseAbandonedWriter(database, writer);
  }
  const rows = database.prepare("SELECT * FROM bindings WHERE owner = ? ORDER BY session_name").all(owner);
  const latestTasks = latestTasksBySession(database, owner);
  return Promise.all(
    rows.map(async (row) => {
      let directory = row.workspace;
      if (directory === null && row.thread_id) {
        const current = await bindingStatus(database, owner, readThread, row.session_name);
        if (current.bound_thread_id === row.thread_id) directory = current.bound_workspace;
      }
      return {
        session_name: row.session_name,
        thread_id: row.thread_id,
        pending_task_id: row.pending_task_id,
        workspace: directory,
        worktree: bindingWorktree(row),
        execution_mode: row.execution_mode,
        cli_model: row.cli_model,
        cli_effort: row.cli_effort,
        latest_task: latestTasks.get(row.session_name) ?? null,
      };
    }),
  );
}

function worktreeNotice(worktree) {
  if (!worktree) return null;
  const branch = worktree.branch ? ` (branch ${worktree.branch})` : "";
  return `The worktree remains at ${worktree.path}${branch}. Merge or clean it up as needed.`;
}

function reply(data) {
  return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
}

function textReply(data) {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

function reportStatus(
  task,
  watchState,
  extra = {},
  { reportMode = "none", evidenceMode = "none", turnTaskIds = taskIdsForTurn(database, task) } = {},
) {
  const binding = getBinding(database, task.owner, task.session_name);
  const worktree =
    binding?.workspace && sameWorkspace(binding.workspace, task.workspace) ? bindingWorktree(binding) : null;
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
    ...(task.state === "reported" &&
      task.report === null && {
        report_note:
          "The task completed. Its full reply is no longer available locally. The bridge clears full replies older than 30 days.",
      }),
    detail: task.detail && excerpt(task.detail, 500),
    created_at: task.created_at,
    updated_at: task.updated_at,
    bound_thread_id: binding?.thread_id ?? null,
    worktree,
    ...(worktree && ["dismissed", "cancelled"].includes(task.state) && { worktree_note: worktreeNotice(worktree) }),
    can_follow_up: Boolean(
      task.thread_id && task.thread_id === binding?.thread_id && !["dismissed", "cancelled"].includes(task.state),
    ),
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
    if (!stateRoot) throw new Error("The report state directory is missing.");
    return render({ ...summary, ...exportReport(database, stateRoot, task, outcome?.outcome) });
  } catch {
    return render({
      ...summary,
      report_kind: summary.report_kind === "full" ? "summary" : summary.report_kind,
      report_note:
        "Could not export the full reply. Check the managed reports directory and retry. The summary is available here.",
    });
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
    return reportStatus(
      task,
      undefined,
      {
        shared_turn_reported_by: previous.taskId,
        report_note:
          "Another watch already returned the result for this Codex turn. Query this task to read the full reply.",
      },
      { turnTaskIds },
    );
  }

  const result = reportStatus(task, undefined, {}, { ...report, turnTaskIds });
  // Track the deepest result even if another task is only associated with this turn later.
  if (!previous || upgradesReport) {
    if (!previous && completedWatches.size >= completedWatchLimit)
      completedWatches.delete(completedWatches.keys().next().value);
    completedWatches.set(key, { taskId: task.id, reportMode: report.reportMode });
  }
  return result;
}

async function readThread(threadId) {
  const { thread } = await reader.read("thread/read", { threadId, includeTurns: false });
  if (thread?.id !== threadId || !thread.cwd)
    throw new Error("Could not find a Codex chat with a local working directory.");
  return { directory: workspacePath(thread.cwd), name: thread.name ?? null };
}

async function readDispatchWorkspace(threadId, savedWorkspace, mode) {
  try {
    return (await readThread(threadId)).directory;
  } catch (error) {
    if (error.code !== -32600 || !error.message.startsWith(`thread not loaded: ${threadId}`)) throw error;
    // The history reader has its own app-server. Let the CLI process attempt to resume the same thread.
    if (mode === "cli" && savedWorkspace) {
      try {
        return workspacePath(savedWorkspace);
      } catch {
        /* Report the unavailable directory with the recovery choices below. */
      }
    }
    const hint =
      mode === "cli"
        ? " No bound directory is available. Rebind to a chat the local Codex CLI can read, or start a new CLI chat."
        : ' Open the chat in Codex App and retry. If you only use CLI, retry with execution_mode: "cli" or start a new chat.';
    throw new Error(
      `Task not dispatched. Codex could not read bound chat ${threadId} (thread/read: thread not loaded).${hint}`,
      { cause: error },
    );
  }
}

function setBindingMode(owner, sessionName, threadId, mode) {
  database
    .prepare("UPDATE bindings SET execution_mode = ? WHERE owner = ? AND session_name = ? AND thread_id = ?")
    .run(mode, owner, sessionName, threadId);
}

function assertBindSlot(binding, threadId) {
  if (binding?.pending_task_id) {
    throw new Error(
      "The target session already has a pending first task. Check, resume, or explicitly dismiss it before binding and dispatching.",
    );
  }
  if (binding?.thread_id && binding.thread_id !== threadId) {
    throw new Error(
      "The target session is bound to another Codex chat. Explicitly rebind or unbind it before dispatching.",
    );
  }
}

function createTask(id, owner, sessionName, target, explicitNewChat, pendingTaskId) {
  assertRunning();
  return transaction(database, () => {
    const binding = getBinding(database, owner, sessionName);
    assertNoDirectWriter(database, owner, sessionName, target.threadId);
    if (target.bindSession) {
      assertBindSlot(binding, target.threadId);
      const savedMode = binding?.thread_id ? binding.execution_mode : defaultMode;
      if (!target.requestedMode && savedMode !== target.mode) {
        throw new Error("The target session's execution mode changed before dispatch. Verify the mode and retry.");
      }
      const previous = bindingWorktree(binding);
      const worktree = target.boundWorktree;
      if (worktree && previous && sameWorkspace(worktree.path, previous.path))
        worktree.base_commit = previous.base_commit;
      saveBinding(database, owner, sessionName, target.threadId, null, target.directory, worktree, savedMode);
    } else if (!explicitNewChat && (binding?.thread_id ?? null) !== target.threadId) {
      throw new Error("The binding changed before dispatch. Verify the target chat.");
    } else if (target.threadId && binding.execution_mode !== target.savedMode) {
      throw new Error("The target session's execution mode changed before dispatch. Verify the mode and retry.");
    }
    if (binding?.pending_task_id) {
      const pending = taskById(owner, binding.pending_task_id);
      if (
        pending &&
        ongoing.has(pending.state) &&
        (!explicitNewChat || binding.pending_task_id !== pendingTaskId || pending.state === "dispatching")
      )
        return { pending };
    }
    const newChat = !target.threadId;
    database
      .prepare(
        `
      INSERT INTO tasks (id, owner, session_name, workspace, thread_id, state, dispatch_deadline, execution_mode, writer_pid)
      VALUES (?, ?, ?, ?, ?, 'dispatching', ?, ?, ?)
    `,
      )
      .run(
        id,
        owner,
        sessionName,
        target.directory,
        target.threadId,
        Date.now() + dispatchLeaseMs,
        target.mode,
        target.mode === "cli" ? process.pid : null,
      );
    if (newChat) {
      saveBinding(database, owner, sessionName, null, id, target.directory, target.worktree, target.mode);
    } else if (target.requestedMode === "app") {
      setBindingMode(owner, sessionName, target.threadId, "app");
    }
    return { id, workspace: target.directory, previousBinding: binding };
  });
}

function saveTaskMessage(owner, sessionName, task, target, body) {
  assertRunning();
  const message = `[AGY Codex task: ${task.id}]\n\n${body}` + receiptInstruction;
  transaction(database, () => {
    if (
      taskById(owner, task.id)?.state !== "dispatching" ||
      (!target.threadId && getBinding(database, owner, sessionName)?.pending_task_id !== task.id)
    ) {
      throw new Error("The parallel session changed before dispatch. Check the original task.");
    }
    if (!target.threadId && target.mode === "app") {
      const draft = draftUri(target.directory, message).length > draftUriLimit ? encodeDraftSpec(body) : message;
      database.prepare("UPDATE tasks SET draft_prompt = ? WHERE id = ?").run(draft, task.id);
    }
  });
  task.message = message;
}

function failBeforeDispatch(owner, sessionName, task, detail) {
  transaction(database, () => {
    database
      .prepare(
        `
      UPDATE tasks SET state = 'dispatch_failed', detail = ?, dispatch_deadline = NULL, draft_prompt = NULL, writer_pid = NULL
      WHERE id = ? AND state = 'dispatching'
    `,
      )
      .run(detail, task.id);
    if (getBinding(database, owner, sessionName)?.pending_task_id !== task.id) return;
    const previous = task.previousBinding;
    if (previous) {
      saveBinding(
        database,
        owner,
        sessionName,
        previous.thread_id,
        previous.pending_task_id,
        previous.workspace,
        bindingWorktree(previous),
        previous.execution_mode,
      );
      if (previous.thread_id) {
        saveBindingCliSettings(
          database,
          owner,
          sessionName,
          previous.thread_id,
          previous.cli_model,
          previous.cli_effort,
        );
      }
    } else {
      database.prepare("DELETE FROM bindings WHERE owner = ? AND session_name = ?").run(owner, sessionName);
    }
  });
  if (task.stagedAttachments) clearTaskAttachments(database, task);
}

function storeApprovals(taskId, approvals) {
  let state = "running";
  if (approvals.length) {
    state = approvals.some((request) => request.type !== "user_input") ? "waiting_approval" : "waiting_user_input";
  }
  const update = database
    .prepare(
      `
    UPDATE tasks SET state = ?, approvals_json = ?
    WHERE id = ? AND writer_pid = ? AND state IN ('running', 'waiting_approval', 'waiting_user_input')
  `,
    )
    .run(state, approvals.length ? JSON.stringify(approvals) : null, taskId, process.pid);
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
    if (state === "no_report") detail = "The Codex turn completed without a final text reply in its history.";
    if (unsettledTools)
      detail = [detail, "Some tool calls had no result when the finalization window ended."].filter(Boolean).join(" ");
  } else if (turn?.status === "interrupted") {
    state = "interrupted";
    detail = "The Codex turn was interrupted.";
  } else if (turn?.status === "failed") {
    state = "failed";
    detail = run.describeFailure(turn.error?.message ?? "The Codex turn failed.");
  } else {
    detail = `CLI mode received no final status: ${run.describeFailure(error?.message ?? "unknown error")} Check the original task before dispatching again.`;
  }
  try {
    database
      .prepare(
        `
      UPDATE tasks SET state = 'finishing', report = ?, detail = ?, tool_results_json = ?, approvals_json = NULL
      WHERE id = ? AND writer_pid = ?
    `,
      )
      .run(state === "reported" ? report : null, detail, serializeDirectEvidence(run), taskId, process.pid);
  } finally {
    if (await run.close()) {
      database
        .prepare(
          `
        UPDATE tasks SET state = ?, writer_pid = NULL, dispatch_deadline = NULL
        WHERE id = ? AND writer_pid = ?
      `,
        )
        .run(state, taskId, process.pid);
      directRuns.delete(taskId);
      taskChanges.emit(taskId);
    } else {
      recordUnconfirmedDirect(taskId, run, "Could not confirm that the Codex CLI process using this chat exited.");
    }
  }
}

function recordUnconfirmedDirect(taskId, run, reason) {
  const detail = `${reason} Exit the bridge process using this chat, then check the original task before dispatching again.`;
  database
    .prepare(
      `
    UPDATE tasks SET state = 'dispatch_unknown', detail = ?, tool_results_json = ?, dispatch_deadline = NULL, approvals_json = NULL
    WHERE id = ? AND writer_pid = ?
  `,
    )
    .run(detail, serializeDirectEvidence(run), taskId, process.pid);
  directRuns.delete(taskId);
  taskChanges.emit(taskId);
}

async function validateDirectModel(directory, options) {
  if (directory === workspace) return validateModelOverrides(reader, directory, options);
  const targetReader = new CodexReader(codex, { cwd: directory });
  try {
    return await validateModelOverrides(targetReader, directory, options);
  } finally {
    await targetReader.close();
  }
}

async function launchDirect(owner, sessionName, task, target, { sandbox, approvalPolicy, model, effort, imagePaths }) {
  const explicitModelSettings = Boolean(model || effort);
  if (!explicitModelSettings && target.threadId && target.threadId === task.previousBinding?.thread_id) {
    model = task.previousBinding.cli_model ?? undefined;
    effort = task.previousBinding.cli_effort ?? undefined;
  }
  const hasDirectOverrides = Boolean(sandbox || approvalPolicy || model || effort || imagePaths.length);
  let run;
  try {
    const checkResumedModel =
      target.threadId && (model || effort)
        ? (resumed) => validateDirectModel(target.directory, { model, effort, resumed })
        : undefined;
    const validatedModel =
      (model || effort) && !target.threadId
        ? await validateDirectModel(target.directory, { model, effort })
        : undefined;
    assertRunning();
    const liveProgress = createLiveProgress(stateRoot, { id: task.id, owner, session_name: sessionName });
    run = new DirectRun(
      codex,
      target.directory,
      sandbox,
      (approvals) => storeApprovals(task.id, approvals),
      liveProgress,
    );
    directRuns.set(task.id, run);
    const { turnId, turnModel } = await run.start({
      threadId: target.threadId,
      taskId: task.id,
      message: task.message,
      sandbox,
      approvalPolicy,
      model: validatedModel,
      effort,
      imagePaths,
      checkResumedModel,
      onThread: (threadId) =>
        database
          .prepare("UPDATE tasks SET thread_id = ? WHERE id = ? AND writer_pid = ?")
          .run(threadId, task.id, process.pid),
    });
    transaction(database, () => {
      markAccepted(database, task.id, run.threadId, turnId, process.pid);
      database.prepare("UPDATE tasks SET dispatch_deadline = NULL WHERE id = ?").run(task.id);
      setBindingMode(owner, sessionName, run.threadId, "cli");
      if (explicitModelSettings) {
        saveBindingCliSettings(database, owner, sessionName, run.threadId, turnModel, effort);
      }
    });
    storeApprovals(task.id, run.approvals);
    run.finished = finishDirect(task.id, run);
    void run.finished.catch((error) => process.stderr.write(`AGY Codex Bridge: ${error.message}\n`));
    return "started";
  } catch (error) {
    if (run && !(await run.close())) {
      recordUnconfirmedDirect(task.id, run, "Could not confirm that the Codex CLI process using this chat exited.");
      return "failed";
    }
    const source = error.method ? ` (${error.method} ${error.code})` : "";
    const reason = run ? run.describeFailure(error.message) : error.message;
    if (run?.turnRequested && !run.rejectedBeforeAcceptance(error)) {
      recordUnconfirmedDirect(task.id, run, `CLI task delivery is unconfirmed${source}: ${reason}`);
      return "failed";
    }
    directRuns.delete(task.id);
    if (!stopping && target.threadId && threadHasActiveWriter(error)) {
      if (hasDirectOverrides) {
        failBeforeDispatch(
          owner,
          sessionName,
          task,
          'Another process is using this Codex chat. The App queue did not receive this task. Wait for the chat to be available, or confirm switching to execution_mode: "app" with the chat settings, without CLI overrides, and with images sent as workspace paths.',
        );
        taskChanges.emit(task.id);
        return "failed";
      }
      transaction(database, () => {
        database.prepare("UPDATE tasks SET execution_mode = 'app', desktop_fallback = 1 WHERE id = ?").run(task.id);
        setBindingMode(owner, sessionName, target.threadId, "app");
      });
      return "fallback";
    }
    failBeforeDispatch(owner, sessionName, task, `CLI task not dispatched${source}: ${reason}`);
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

async function refreshDraftWithinWindow(task, remaining, signal) {
  const check = new AbortController();
  const checkSignal = AbortSignal.any([signal, check.signal]);
  try {
    await Promise.race([
      refreshTask(database, reader, task, activeDispatches, checkSignal),
      delay(remaining, undefined, { signal: checkSignal }),
    ]);
  } finally {
    check.abort();
  }
}

async function waitForResult(owner, taskId, waitSeconds, interval, signal, draftWindowMs = 0) {
  const startedAt = Date.now();
  const deadline = startedAt + waitSeconds * 1000;
  const draftDeadline = Math.min(deadline, startedAt + draftWindowMs);
  for (;;) {
    signal.throwIfAborted();
    let task = requireTask(owner, taskId);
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
      if (draftWindowMs && task.state === "awaiting_send") {
        const remaining = draftDeadline - Date.now();
        if (remaining <= 0) return task;
        await refreshDraftWithinWindow(task, remaining, signal);
      } else {
        await refreshTask(database, reader, task, activeDispatches, signal);
      }
    } catch (error) {
      const latest = taskById(owner, taskId);
      if (latest && !ongoing.has(latest.state)) return latest;
      throw error;
    }
    task = taskById(owner, taskId);
    const taskDeadline = draftWindowMs && task.state === "awaiting_send" ? draftDeadline : deadline;
    const remaining = taskDeadline - Date.now();
    if (!ongoing.has(task.state) || remaining <= 0) return task;
    if (task.execution_mode === "cli" && task.state === "dispatch_unknown") return task;
    await delay(Math.min(interval, remaining), undefined, { signal });
  }
}

registerConversationTool(
  "bind",
  {
    description:
      "Bind a local Codex chat by link or UUID explicitly supplied by the user. Look up the chat and its directory without dispatching a task.",
    inputSchema: { session: z.string().min(1).max(200), session_name: sessionNameParam },
  },
  async ({ session, session_name: sessionName = defaultSession }, { owner }) => {
    const threadId = threadIdFrom(session);
    const thread = await readThread(threadId);
    const worktree = await inspectWorktree(thread.directory);
    assertRunning();
    transaction(database, () => {
      assertNoDirectWriter(database, owner, sessionName);
      const previous = bindingWorktree(getBinding(database, owner, sessionName));
      if (worktree && previous && sameWorkspace(worktree.path, previous.path))
        worktree.base_commit = previous.base_commit;
      saveBinding(database, owner, sessionName, threadId, null, thread.directory, worktree, defaultMode);
    });
    return reply({
      state: "bound",
      session_name: sessionName,
      thread_id: threadId,
      workspace: thread.directory,
      name: thread.name,
      worktree,
      execution_mode: defaultMode,
      thread_url: `codex://threads/${threadId}`,
    });
  },
);

registerConversationTool(
  "unbind",
  {
    description: `When the user asks to unbind, clear the Codex target and pending binding for this ${conversation}. Dispatched tasks remain available.`,
    inputSchema: { session_name: sessionNameParam },
  },
  async ({ session_name: sessionName = defaultSession }, { owner }) => {
    assertRunning();
    const binding = transaction(database, () => {
      assertNoDirectWriter(database, owner, sessionName);
      return database
        .prepare("DELETE FROM bindings WHERE owner = ? AND session_name = ? RETURNING *")
        .get(owner, sessionName);
    });
    const worktree = bindingWorktree(binding);
    return reply({
      state: "unbound",
      session_name: sessionName,
      previous_thread_id: binding?.thread_id ?? null,
      worktree,
      worktree_note: worktreeNotice(worktree),
      detail: binding ? "The target session's Codex binding was removed." : "The target session has no Codex binding.",
    });
  },
);

registerConversationTool(
  "submit",
  {
    description: `Dispatch to the target parallel session. New chats default to ${defaultMode}. app opens a draft for a new chat or queues the task in an existing chat. cli starts a Codex CLI turn. Existing bindings keep their saved mode until explicitly changed or moved to the App queue. Use worktree to isolate a new chat.`,
    inputSchema: {
      prompt: z.string().trim().min(1).max(12000),
      new_chat: z.boolean().optional(),
      session_name: sessionNameParam,
      bind_session: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe(
          "Codex chat link or UUID when the user explicitly asks to bind and dispatch. The session must be empty or already bound to that chat.",
        ),
      worktree: z.boolean().optional().describe("Create a separate Git worktree for a new chat."),
      execution_mode: z.enum(["app", "cli"]).optional(),
      sandbox: z
        .enum(["read-only", "workspace-write", "danger-full-access"])
        .optional()
        .describe("CLI sandbox override. Defaults to the Codex configuration."),
      approval_policy: z
        .enum(["never", "on-request", "untrusted"])
        .optional()
        .describe("CLI approval policy override."),
      model: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "CLI model ID. Checked against the workspace or existing chat's provider. Omit both model and effort to use saved CLI settings.",
        ),
      effort: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "CLI reasoning effort. The target model must support it. Explicit model or effort replaces the saved pair once the turn is accepted.",
        ),
      persist_thread_settings: z
        .boolean()
        .default(false)
        .describe(
          "Set to true only with the user's explicit consent. Allows changes to the default model or reasoning effort for later turns in an existing chat.",
        ),
      image_paths: z
        .array(z.string().min(1))
        .max(10)
        .optional()
        .describe(
          "Up to 10 absolute local PNG, JPEG, or WebP paths, up to 10 MiB each. CLI sends native images. App references workspace paths and stages copies of external images.",
        ),
      file_paths: z
        .array(z.string().min(1))
        .max(10)
        .optional()
        .describe(
          "Up to 10 absolute local regular file paths without symlinks, up to 20 MiB each. Both modes reference workspace files and stage copies of external files. Use image_paths for images.",
        ),
      follow_up_task_id: z
        .string()
        .uuid()
        .optional()
        .describe("Original task ID for verifying the target chat before a follow-up."),
    },
  },
  async (
    {
      prompt,
      new_chat: newChat,
      session_name: sessionName = defaultSession,
      bind_session: bindSession,
      worktree: isolated,
      follow_up_task_id: followUpTaskId,
      execution_mode: requestedMode,
      sandbox,
      approval_policy: approvalPolicy,
      model,
      effort,
      persist_thread_settings: persistThreadSettings,
      image_paths: imagePaths = [],
      file_paths: filePaths = [],
    },
    { owner },
  ) => {
    assertRunning();
    const binding = getBinding(database, owner, sessionName);
    if (bindSession && (newChat || isolated || followUpTaskId)) {
      throw new Error("bind_session cannot be combined with new_chat: true, worktree: true, or follow_up_task_id.");
    }
    const bindThreadId = bindSession ? threadIdFrom(bindSession) : null;
    if (bindThreadId) assertBindSlot(binding, bindThreadId);
    let threadId = newChat ? null : (bindThreadId ?? binding?.thread_id ?? null);
    if (followUpTaskId) threadId = validateFollowUp(database, owner, followUpTaskId, newChat, sessionName);
    if (threadId && isolated)
      throw new Error(
        "Worktrees require a new chat. Choose an unbound parallel session or explicitly start a new chat.",
      );
    const mode = requestedMode ?? (threadId && binding?.thread_id ? binding.execution_mode : defaultMode);
    const hasCliOptions = Boolean(sandbox || approvalPolicy || model || effort);
    if (mode === "app" && (hasCliOptions || persistThreadSettings)) {
      throw new Error('App mode does not accept CLI-only options. Use execution_mode: "cli".');
    }
    if (threadId && (model || effort) && !persistThreadSettings) {
      throw new Error(
        "Task not dispatched. Specifying a model or reasoning effort would change defaults for later turns in this chat. Start a separate chat or set persist_thread_settings: true after the user explicitly consents.",
      );
    }
    const nativeImages = mode === "cli" ? imagePaths : [];
    if (nativeImages.length) await validateImagePaths(nativeImages);
    const attachments = validateWorkspaceAttachments(mode === "app" ? imagePaths : [], filePaths, nativeImages);
    const id = randomUUID();
    const worktree = isolated ? await planWorktree(workspace, id, sessionName) : null;
    const boundThread = bindThreadId ? await readThread(bindThreadId) : null;
    const boundWorktree = boundThread ? await inspectWorktree(boundThread.directory) : null;
    const actualWorkspace =
      boundThread?.directory ??
      (threadId ? await readDispatchWorkspace(threadId, binding.workspace, mode) : (worktree?.path ?? workspace));
    const target = {
      directory: actualWorkspace,
      threadId,
      worktree,
      mode,
      requestedMode,
      savedMode: binding?.execution_mode,
      bindSession: Boolean(bindThreadId),
      boundWorktree,
    };
    const task = createTask(id, owner, sessionName, target, newChat, binding?.pending_task_id);
    if (task.pending) {
      return reportStatus(task.pending, null, {
        new_task_dispatched: false,
        detail:
          "No new task was dispatched. The session's first task is still pending. Check, resume, or dismiss it." +
          (task.pending.detail ? ` ${task.pending.detail}` : ""),
      });
    }
    let state = threadId ? "queued" : "awaiting_send";
    let detail = threadId ? "Queued for Codex App." : "Review the prefilled task in Codex App and click Send.";
    let environment = {};
    let draftSpec = {};
    activeDispatches.add(task.id);
    try {
      if (worktree) {
        try {
          await addWorktree(worktree);
          environment = await worktreeEnvironment(worktree);
          if (getBinding(database, owner, sessionName)?.pending_task_id !== task.id) {
            throw new Error("The parallel session changed while creating the worktree. The task was not dispatched.");
          }
        } catch (error) {
          const failure = `${error.message} Worktree target: ${worktree.path} (branch ${worktree.branch}).`;
          failBeforeDispatch(owner, sessionName, task, failure);
          return reportStatus(taskById(owner, task.id), null, {
            new_task_dispatched: false,
            worktree,
            detail: failure,
          });
        }
      }
      if (stopping) {
        failBeforeDispatch(owner, sessionName, task, "The bridge is shutting down. The task was not dispatched.");
        return reportStatus(taskById(owner, task.id), null, {
          new_task_dispatched: false,
          ...(worktree && { worktree }),
          ...environment,
        });
      }
      try {
        const { block, staged } = await prepareAttachmentPrompt(database, actualWorkspace, task.id, attachments);
        task.stagedAttachments = staged;
        saveTaskMessage(owner, sessionName, task, target, prompt + block);
      } catch (error) {
        failBeforeDispatch(owner, sessionName, task, error.message);
        taskChanges.emit(task.id);
        return reportStatus(taskById(owner, task.id), null, {
          new_task_dispatched: false,
          ...(worktree && { worktree, worktree_note: worktreeNotice(worktree) }),
          ...environment,
        });
      }
      if (mode === "cli") {
        const launch = launchDirect(owner, sessionName, task, target, {
          sandbox,
          approvalPolicy,
          model,
          effort,
          imagePaths: nativeImages,
        });
        directLaunches.add(launch);
        let result;
        try {
          result = await launch;
        } finally {
          directLaunches.delete(launch);
        }
        if (result !== "fallback") return reportStatus(taskById(owner, task.id), null, environment);
        detail = appTakeover;
      }
      if (threadId) await queueTask(codex, actualWorkspace, threadId, task.message);
      else {
        if (getBinding(database, owner, sessionName)?.pending_task_id !== task.id)
          throw new Error("The parallel session changed. The App draft was not opened.");
        const { uri, ...fields } = prepareAppDraft(database, stateRoot, taskById(owner, task.id));
        draftSpec = fields;
        await startDesktop(uri);
      }
    } catch (error) {
      const queueDidNotStart = threadId && error.syscall === `spawn ${codex}`;
      if (queueDidNotStart || (!threadId && error.code !== "APP_OPEN_UNCONFIRMED")) {
        const failure = queueDidNotStart
          ? `Could not start the Codex App queue (${error.code}). The chat binding was kept.`
          : error.message;
        failBeforeDispatch(owner, sessionName, task, failure);
        taskChanges.emit(task.id);
        return reportStatus(taskById(owner, task.id), null, {
          new_task_dispatched: false,
          ...(worktree && { worktree, worktree_note: worktreeNotice(worktree) }),
          ...environment,
          ...draftSpec,
        });
      }
      state = "dispatch_unknown";
      detail = error.message;
      if (threadId) {
        const stderr = error.stderr
          ?.replace(/codex:\/\/[^\s"'<>]+/gi, "[Codex URL redacted]")
          .trim()
          .slice(0, 500);
        const reason = error.killed
          ? "Local dispatch timed out"
          : stderr || error.code || "The process returned an error";
        detail = `Queue delivery is unconfirmed. ${reason}. Check the original task before dispatching again.`;
      }
    } finally {
      activeDispatches.delete(task.id);
    }
    database
      .prepare(
        `
    UPDATE tasks SET state = ?, detail = ?, dispatch_deadline = NULL, writer_pid = NULL
    WHERE id = ? AND state IN ('dispatching', 'dispatch_unknown')
  `,
      )
      .run(state, detail, task.id);
    taskChanges.emit(task.id);
    return reportStatus(taskById(owner, task.id), null, { ...environment, ...draftSpec });
  },
);

function directProgress(task) {
  const run = connectedDirectRun(task);
  if (run) return { available: true, ...run.progress, can_steer: true, can_interrupt: true };
  if (task.execution_mode !== "cli") return { available: false, reason: "app_mode" };
  return { available: false, reason: ongoing.has(task.state) ? "no_active_connection" : "not_running" };
}

registerConversationTool(
  "status",
  {
    description: `Check a task in this ${conversation}. include_progress=true includes the CLI progress snapshot from this process. report_mode=summary gives a summary and full gives the full reply or a report file. Waits up to 25 seconds.`,
    inputSchema: {
      task_id: z.string().uuid().optional(),
      session_name: sessionNameParam,
      wait_seconds: z.number().int().min(0).max(25).optional(),
      report_mode: z.enum(["none", "summary", "full"]).optional(),
      evidence_mode: evidenceModeParam,
      include_bindings: z
        .boolean()
        .optional()
        .describe(
          "Include all parallel session bindings and the current binding's directory. On by default when task_id is omitted.",
        ),
      include_progress: z.boolean().optional(),
    },
  },
  async (
    {
      task_id: taskId,
      session_name: sessionName = defaultSession,
      wait_seconds: waitSeconds = 0,
      report_mode: reportMode = "none",
      evidence_mode: evidenceMode = reportMode === "summary" ? "compact" : "none",
      include_bindings: includeBindings = taskId === undefined,
      include_progress: includeProgress = false,
    },
    { owner, signal },
  ) => {
    taskId ??= database
      .prepare("SELECT id FROM tasks WHERE owner = ? AND session_name = ? ORDER BY rowid DESC LIMIT 1")
      .get(owner, sessionName)?.id;
    if (!taskId) {
      const savedBinding = getBinding(database, owner, sessionName);
      const binding = includeBindings
        ? await bindingStatus(database, owner, readThread, sessionName)
        : { bound_thread_id: savedBinding?.thread_id ?? null };
      return reply({
        state: "no_task",
        session_name: sessionName,
        execution_mode: getBinding(database, owner, sessionName)?.execution_mode ?? defaultMode,
        thread_id: binding.bound_thread_id,
        ...binding,
        ...(includeBindings && { bindings: await bindingOverview(owner) }),
        new_chat_workspace: workspace,
        detail: "The target session has no tasks yet.",
        ...(includeProgress && { progress: { available: false, reason: "no_task" } }),
      });
    }
    taskInSession(owner, taskId, sessionName);
    await waitForResult(owner, taskId, waitSeconds, 2000, signal);
    const overview = includeBindings
      ? {
          ...(await bindingStatus(database, owner, readThread, sessionName)),
          bindings: await bindingOverview(owner),
        }
      : {};
    const task = taskById(owner, taskId);
    return reportStatus(
      task,
      null,
      {
        ...overview,
        ...(includeProgress && { progress: directProgress(task) }),
      },
      { reportMode, evidenceMode },
    );
  },
);

registerConversationTool(
  "list_tasks",
  {
    description:
      "List recent tasks and the latest task per binding. all_sessions=true includes all parallel sessions. include_worktrees=true adds read-only worktree and cleanup checks.",
    inputSchema: {
      limit: z.number().int().min(1).max(100).default(10),
      session_name: sessionNameParam,
      all_sessions: z.boolean().optional(),
      include_worktrees: z.boolean().optional(),
    },
  },
  async (
    {
      limit,
      session_name: sessionName,
      all_sessions: allSessions = false,
      include_worktrees: includeWorktrees = false,
    },
    { owner },
  ) => {
    if (allSessions && sessionName !== undefined)
      throw new Error("all_sessions: true cannot be combined with session_name.");
    const bindings = await bindingOverview(owner, !includeWorktrees);
    const tasks = listTasks(database, owner, limit, allSessions ? null : sessionName);
    const worktrees = includeWorktrees
      ? await worktreeOverview(workspace, bindings, () => worktreeOccupancy(database))
      : {};
    return reply({ tasks, bindings, ...worktrees });
  },
);

registerConversationTool(
  "recent_replies",
  {
    description: `Read recent final replies from the Codex chat bound to this ${conversation}. Defaults to three, up to six. No task is needed and the chat is not continued.`,
    inputSchema: z.strictObject({ limit: z.number().int().min(1).max(6).optional(), session_name: sessionNameParam }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ limit = 3, session_name: sessionName = defaultSession }, { owner, signal }) => {
    const current = () => getBinding(database, owner, sessionName)?.thread_id;
    const threadId = current();
    if (!threadId) throw new Error("Bind the Codex chat before reading its replies.");
    const replies = await recentReplies(reader, threadId, limit, signal);
    if (current() !== threadId) throw new Error("The binding changed during the read. Verify the chat and retry.");
    return textReply({ session_name: sessionName, thread_id: threadId, replies });
  },
);

server.registerTool(
  "list_codex_models",
  {
    description:
      "Read the Codex model settings and catalog for the current workspace. detail=full includes reasoning effort and service tier descriptions.",
    inputSchema: z.strictObject({
      cursor: z.string().optional(),
      limit: z.number().int().min(1).max(100).default(30),
      detail: z.enum(["compact", "full"]).default("compact"),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async (options) => reply(await listCodexModels(reader, workspace, options)),
);

server.registerTool(
  "list_codex_threads",
  {
    description:
      "Read recent unarchived chats for the current workspace from the local Codex state index. Returns titles and binding links, newest updates first.",
    inputSchema: z.strictObject({ cursor: z.string().optional(), limit: z.number().int().min(1).max(30).default(10) }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async (options) => reply(await listCodexThreads(reader, workspace, options)),
);

registerConversationTool(
  "dismiss",
  {
    description:
      "Use when the user explicitly asks to discard a draft or stop tracking. Stops local tracking. A dispatched task may still run in Codex App.",
    inputSchema: { task_id: z.string().uuid() },
  },
  async ({ task_id: id }, { owner, signal }) => {
    assertRunning();
    const task = requireTask(owner, id);
    if (task.state === "awaiting_send" && hasStagedAttachments(task)) {
      await waitForResult(owner, id, 0, 0, signal);
    }
    dismissTask(database, owner, id);
    return reportStatus(taskById(owner, id));
  },
);

registerConversationTool(
  "resume_draft",
  {
    description:
      "When the user explicitly asks to resume an unsent first task, reopen its draft with the original marker and directory. The user still needs to send it.",
    inputSchema: { task_id: z.string().uuid(), session_name: sessionNameParam },
  },
  async ({ task_id: id, session_name: sessionName = defaultSession }, { owner, signal }) => {
    taskInSession(owner, id, sessionName);
    const task = await waitForResult(owner, id, 0, 0, signal);
    assertRunning();
    const binding = getBinding(database, owner, sessionName);
    if (
      !["awaiting_send", "dispatch_unknown"].includes(task.state) ||
      task.thread_id ||
      binding?.pending_task_id !== id
    ) {
      throw new Error("Only an unsent draft in the current binding can be resumed.");
    }
    // A previously saved ambiguity may still have a localized detail.
    if (hasAmbiguousTaskMatch(task)) {
      throw new Error(ambiguousTaskMatchDetail);
    }
    if (!task.draft_prompt)
      throw new Error(
        "This older draft has no saved text. Send the original draft in Codex App, or dismiss it and dispatch a new task.",
      );
    const { uri, ...draftSpec } = prepareAppDraft(database, stateRoot, task);
    let state = "awaiting_send";
    let detail = "The original draft was reopened. Click Send in only one window.";
    try {
      await startDesktop(uri);
    } catch (error) {
      if (error.code !== "APP_OPEN_UNCONFIRMED") throw error;
      state = "dispatch_unknown";
      detail = error.message;
    }
    database
      .prepare(
        `
    UPDATE tasks SET state = ?, detail = ? WHERE id = ? AND state IN ('awaiting_send','dispatch_unknown')
      AND thread_id IS NULL AND draft_prompt IS NOT NULL
  `,
      )
      .run(state, detail, id);
    return reportStatus(taskById(owner, id), null, { new_task_dispatched: false, ...draftSpec });
  },
);

function connectedDirectRun(task) {
  if (stopping || task.execution_mode !== "cli" || task.writer_pid !== process.pid || !task.turn_id) return null;
  const run = directRuns.get(task.id);
  if (!run?.finished || run.turnId !== task.turn_id || run.completed || run.closing || run.connectionError) return null;
  return run;
}

function activeDirectRun(owner, taskId) {
  assertRunning();
  const task = requireTask(owner, taskId);
  const run = connectedDirectRun(task);
  if (!run) {
    throw new Error("This bridge has no running CLI turn for the task. Check the task status first.");
  }
  return run;
}

registerConversationTool(
  "steer",
  {
    description: "Adjust a running CLI turn at the user's direction without starting a new turn.",
    inputSchema: { task_id: z.string().uuid(), prompt: z.string().trim().min(1).max(12000) },
  },
  async ({ task_id: taskId, prompt }, { owner }) => {
    const run = activeDirectRun(owner, taskId);
    const result = await run.steer(prompt);
    return reply({ task_id: taskId, turn_id: result.turnId, steered: true });
  },
);

registerConversationTool(
  "interrupt",
  {
    description: "Interrupt a running CLI turn at the user's request and wait for Codex to confirm the final status.",
    inputSchema: { task_id: z.string().uuid() },
  },
  async ({ task_id: taskId }, { owner, signal }) => {
    const run = activeDirectRun(owner, taskId);
    await run.interrupt();
    const timer = new AbortController();
    try {
      await Promise.race([
        run.finished,
        delay(20000, undefined, { signal: AbortSignal.any([signal, timer.signal]) }),
      ]);
    } finally {
      timer.abort();
    }
    const task = taskById(owner, taskId);
    return reportStatus(task, null, ongoing.has(task.state) ? { interrupt_pending: true } : {});
  },
);

registerConversationTool(
  "approve",
  {
    description:
      "Send the user's explicit decision for the specified request to the original CLI turn. For user input, use decision=answer and supply answers keyed by question ID.",
    inputSchema: {
      task_id: z.string().uuid(),
      request_id: z.union([z.string(), z.number().int()]),
      decision: z.enum(["accept", "decline", "cancel", "answer"]),
      answers: z.record(z.string(), z.array(z.string().max(12000))).optional(),
    },
  },
  async ({ task_id: taskId, request_id: requestId, decision, answers }, { owner }) => {
    const run = activeDirectRun(owner, taskId);
    await run.approve(requestId, decision, answers);
    return reportStatus(taskById(owner, taskId), null, { resolved_request_id: requestId });
  },
);

registerConversationTool(
  "watch",
  {
    description:
      "Wait in the background for approval, user input, or a final task state. An App draft still awaiting Send after 30 seconds returns watch_state=awaiting_send. After handling approval or input, call again if execution continues. Final states default to a summary. report_mode=full returns the full reply or a report file.",
    inputSchema: {
      task_id: z.string().uuid(),
      report_mode: z.enum(["summary", "full"]).optional(),
      evidence_mode: evidenceModeParam,
    },
  },
  async (
    {
      task_id: taskId,
      report_mode: reportMode = "summary",
      evidence_mode: evidenceMode = reportMode === "full" ? "none" : "compact",
    },
    { owner, signal },
  ) => {
    const task = requireTask(owner, taskId);
    const report = { reportMode, evidenceMode };
    if (!ongoing.has(task.state)) return completedWatch(task, signal, report);
    if (watching.has(taskId)) return reportStatus(task, "already_watching");
    watching.add(taskId);
    try {
      const result = await waitForResult(owner, taskId, 3600, 5000, signal, draftWatchMs);
      if (waitingForUser.has(result.state)) return reportStatus(result, "action_required");
      if (result.execution_mode === "cli" && result.state === "dispatch_unknown")
        return reportStatus(result, "unconfirmed");
      if (result.state === "awaiting_send") {
        const detail = hasAmbiguousTaskMatch(result) ? result.detail : draftNotSentDetail;
        return reportStatus(result, "awaiting_send", { detail }, { reportMode: "summary", evidenceMode });
      }
      if (ongoing.has(result.state))
        return reportStatus(result, "timed_out", {}, { reportMode: "summary", evidenceMode });
      return completedWatch(result, signal, report);
    } finally {
      watching.delete(taskId);
    }
  },
);

function stopBridge() {
  if (shutdown) return shutdown;
  stopping = true;
  shutdown = Promise.resolve()
    .then(async () => {
      await server.close();
      const runs = [...directRuns.values()];
      await Promise.allSettled([reader.close(), ...runs.map((run) => run.stop()), ...directLaunches]);
      await Promise.allSettled(runs.map((run) => run.finished));
    })
    .catch((error) => {
      process.stderr.write(`AGY Codex Bridge: ${error.message}\n`);
      process.exitCode = 1;
    });
  return shutdown;
}

server.server.onclose = stopBridge;
process.stdin.once("end", stopBridge);
process.on("SIGINT", stopBridge);
process.on("SIGTERM", stopBridge);
process.once("exit", () => {
  for (const run of directRuns.values()) run.liveProgress?.close();
});
server.connect(new StdioServerTransport()).catch((error) => {
  process.stderr.write(`AGY Codex Bridge: ${error.message}\n`);
  process.exitCode = 1;
});
