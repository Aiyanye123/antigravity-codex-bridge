import { setTimeout as delay } from "node:timers/promises";

// Form events may be missed between create and subscribe. Read the native form's
// current state instead. Neither model text nor a permission "always" is a reply.
async function ask(ctx, sessionID, title, fields, signal) {
  signal.throwIfAborted();
  const timeout = new AbortController();
  const timer = setTimeout(
    () => timeout.abort(new Error("OpenCode form expired. No decision sent to Codex.")),
    300_000,
  );
  const stop = AbortSignal.any([signal, timeout.signal]);
  const api = ctx.session.form;
  let ref;
  function cancel() {
    if (!ref) return;
    const pending = ref;
    ref = undefined;
    void api.cancel(pending).catch(() => {});
  }
  const { promise: aborted, reject } = Promise.withResolvers();
  const abort = () => reject(stop.reason);
  stop.addEventListener("abort", abort, { once: true });
  try {
    const created = api.create({ sessionID, title, fields }).then((form) => {
      if (form.sessionID !== sessionID || !form.id) throw new Error("Unrecognized OpenCode form.");
      ref = { sessionID, formID: form.id };
      if (stop.aborted) cancel(); // The host may create the form after the deadline.
    });
    await Promise.race([created, aborted]);
    while (true) {
      stop.throwIfAborted();
      const detail = await Promise.race([api.get(ref), aborted]);
      stop.throwIfAborted();
      if (detail.sessionID !== sessionID || detail.id !== ref.formID) throw new Error("OpenCode form changed.");
      const state = detail.state;
      if (state.status !== "pending") {
        ref = undefined;
        if (state.status === "answered") return state.answer;
        throw new Error("No user answer. No decision sent to Codex.");
      }
      await delay(500, undefined, { signal: stop });
    }
  } finally {
    clearTimeout(timer);
    stop.removeEventListener("abort", abort);
    cancel();
  }
}

function choice(title, description, options) {
  return {
    type: "string",
    key: "decision",
    required: true,
    title,
    description,
    options: options.map((value) => ({ label: value, value })),
    custom: false,
  };
}

export async function confirmOverrides(ctx, sessionID, args, signal) {
  const { persist_thread_settings, approval_policy, sandbox, file_paths, image_paths } = args;
  if (
    !persist_thread_settings &&
    approval_policy !== "never" &&
    sandbox !== "danger-full-access" &&
    !file_paths?.length &&
    !image_paths?.length
  )
    return;
  const details = JSON.stringify(args, null, 2);
  const review = choice("Send this task and its settings or attachments?", details, ["decline", "send"]);
  const answer = await ask(ctx, sessionID, "Review Codex dispatch", [review], signal);
  if (answer.decision !== "send") throw new Error("Codex dispatch not confirmed.");
}

function pendingRequest(status, id) {
  if (!status.progress?.available || !status.thread_id || !status.turn_id)
    throw new Error("This Codex request needs its original live bridge connection.");
  const request = status.approvals?.find((item) => item.request_id === id);
  if (!request || !["waiting_approval", "waiting_user_input"].includes(status.state))
    throw new Error("This Codex request is no longer pending. Check codex_status.");
  return request;
}

async function askForDecision(ctx, sessionID, taskID, request, signal) {
  const available = request.available_decisions;
  if (request.type !== "user_input") {
    const options = ["decline", "cancel", "accept"].filter((item) => available.includes(item));
    if (!options.length) throw new Error("No supported Codex decision.");
    const field = choice("Choose how to respond to Codex", JSON.stringify(request, null, 2), options);
    const { decision } = await ask(ctx, sessionID, `Codex approval · ${taskID}`, [field], signal);
    if (!options.includes(decision)) throw new Error("Unsupported Codex decision.");
    return { decision };
  }
  if (!available.includes("answer") || !request.questions?.length || request.questions.some((q) => q.isSecret))
    throw new Error("Cannot collect this input through OpenCode. Do not enter secrets in chat.");
  const fields = request.questions.map((question, i) => ({
    type: "string",
    key: `answer${i}`,
    required: true,
    title: question.header,
    description: question.question,
    ...(question.options?.length && {
      options: question.options.map(({ label, description }) => ({ label, description, value: label })),
      custom: Boolean(question.isOther),
    }),
  }));
  const reply = await ask(ctx, sessionID, `Codex input · ${taskID}`, fields, signal);
  const answers = request.questions.map((question, i) => {
    const value = reply[fields[i].key];
    if (typeof value !== "string" || !value.trim() || value.length > 12_000)
      throw new Error("Each Codex question needs an answer.");
    return [question.id, [value]];
  });
  return { decision: "answer", answers: Object.fromEntries(answers) };
}

export async function approve(ctx, sessionID, args, status, signal) {
  const { task_id, request_id } = args;
  const before = await status();
  const request = pendingRequest(before, request_id);
  const answer = await askForDecision(ctx, sessionID, task_id, request, signal);
  // Never forward a response to a reused RPC ID, a changed request or a new turn.
  const after = await status();
  const current = pendingRequest(after, request_id);
  if (
    before.thread_id !== after.thread_id ||
    before.turn_id !== after.turn_id ||
    JSON.stringify(request) !== JSON.stringify(current)
  )
    throw new Error("The Codex request changed. Check codex_status.");
  return { task_id, request_id, ...answer };
}
