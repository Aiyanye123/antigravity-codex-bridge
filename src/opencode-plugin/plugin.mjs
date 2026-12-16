import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { BridgeClient } from "./stdio.mjs";
import { approve, confirmOverrides } from "./forms.mjs";
import { createWatcher } from "./watch.mjs";

const actions = [
  "bind", "unbind", "submit", "status", "list_tasks", "recent_replies", "list_codex_models",
  "list_codex_threads", "dismiss", "resume_draft", "steer", "interrupt", "approve", "watch",
];

function directory(path) {
  if (!isAbsolute(path) || !statSync(path).isDirectory()) throw new Error("Expected an absolute workspace directory.");
  return realpathSync(path);
}

function settings(ctx) {
  const { node, bridge, stateDb, codex, defaultMode = "app", workspace } = ctx.options;
  if (![node, bridge, stateDb, codex].every((path) => typeof path === "string" && isAbsolute(path)) ||
      !["app", "cli"].includes(defaultMode))
    throw new Error("Invalid agydex options. Rerun the OpenCode installer.");
  const location = directory(ctx.location.directory);
  if (workspace !== undefined && directory(workspace) !== location)
    throw new Error("This agydex installation belongs to a different workspace.");
  return { node, bridge, stateDb, codex, defaultMode, workspace: location };
}

async function verifySession(ctx, workspace, sessionID, signal) {
  signal.throwIfAborted();
  if (typeof sessionID !== "string" || !/^ses[A-Za-z0-9_-]{1,197}$/.test(sessionID))
    throw new Error("Missing or invalid OpenCode session.");
  const session = await ctx.session.get({ sessionID });
  const project = ctx.location.project;
  if (session.id !== sessionID || session.parentID || session.revert || session.time?.archived != null ||
      (session.agent && session.agent !== "agydex") || !project?.id || session.projectID !== project.id ||
      directory(session.location.directory) !== workspace ||
      (session.subpath && directory(resolve(project.directory, session.subpath)) !== workspace))
    throw new Error("Expected a live top-level agydex session in the original workspace.");
  signal.throwIfAborted();
}

async function catalog(config) {
  // Register exact runtime schemas without opening or migrating the configured DB.
  // The real process stays lazy until the first permitted tool invocation.
  const probe = new BridgeClient({ ...config, stateDb: ":memory:" });
  try {
    const tools = await probe.list();
    const parallel = tools.find((tool) => tool.name === "status")?.inputSchema.properties.session_name;
    return actions.map((name) => {
      const tool = tools.find((item) => item.name === name);
      if (!tool || !parallel) throw new Error("Incomplete bridge. Rebuild mcp.cjs and restart OpenCode.");
      const input = tool.inputSchema;
      let description = tool.description.replaceAll("Antigravity", "OpenCode");
      if (name === "watch" || name === "approve") input.properties.session_name = parallel;
      if (name === "approve") {
        delete input.properties.decision;
        delete input.properties.answers;
        input.required = ["task_id", "request_id"];
        description = "Show the pending Codex request to the user in an OpenCode form. Only the user's answer is sent.";
      }
      if (name === "watch") {
        description = "Start one background watch. For a queued notification use codex_status to read the result. " +
          "Supply the parallel session_name when applicable. After approval or a timeout, check status before watching again.";
      }
      return { name, description, input };
    });
  } finally {
    await probe.close();
  }
}

export async function setup(ctx) {
  const config = settings(ctx);
  const tools = await catalog(config);
  const lifetime = new AbortController();
  const pendingApprovals = new Set();
  let client;
  const verify = (sessionID, signal) => verifySession(ctx, config.workspace, sessionID, signal);
  const watch = createWatcher(ctx, verify, lifetime.signal);

  async function execute(tool, input, call) {
    const signal = AbortSignal.any([call.signal, lifetime.signal]);
    const { sessionID, agent, messageID, id } = call;
    if (agent !== "agydex" || !messageID || !id || call.automation || call.codemode)
      throw new Error("Only direct calls from the agydex coordinator are allowed.");
    const args = structuredClone(input);
    if (!args || typeof args !== "object" || Array.isArray(args) ||
        tool.input.required?.some((key) => args[key] === undefined) ||
        Object.keys(args).some((key) => !Object.hasOwn(tool.input.properties, key)))
      throw new Error("Unexpected bridge tool argument.");
    await verify(sessionID, signal);
    const { name } = tool;
    await ctx.permission.assert({
      sessionID, agent,
      source: { type: "tool", messageID, id },
      action: `codex_${name}`,
      resources: [config.workspace],
      metadata: { task_id: args.task_id, session_name: args.session_name, execution_mode: args.execution_mode },
    });
    signal.throwIfAborted();
    if (name === "submit") await confirmOverrides(ctx, sessionID, args, signal);
    await verify(sessionID, signal);

    // Parallel calls share the writer's process. After a disconnect only a fresh
    // invocation may open a new client; the previous call is never replayed.
    if (client?.failed) {
      await client.close();
      signal.throwIfAborted();
    }
    if (!client || client.failed) client = new BridgeClient(config);
    const connection = client;
    await connection.connect();
    const invoke = async (action, params, abort = signal) => {
      await verify(sessionID, abort);
      return connection.call(action, params, sessionID, abort);
    };
    const status = () => invoke("status", {
      task_id: args.task_id,
      session_name: args.session_name,
      ...(name === "approve" && { include_progress: true }),
    });
    if (name === "watch") return watch(sessionID, args, status, invoke, signal);
    if (name !== "approve") return invoke(name, args);
    const key = JSON.stringify([sessionID, args.task_id, args.request_id]);
    if (pendingApprovals.has(key)) throw new Error("This approval is already pending in OpenCode.");
    pendingApprovals.add(key);
    try {
      const response = await approve(ctx, sessionID, args, status, signal);
      return await invoke("approve", response);
    } finally {
      pendingApprovals.delete(key);
    }
  }

  // The editor is synchronous and may be replayed. Never start a process or a
  // watcher from the transform, and fence references retained after unload.
  await ctx.tool.transform((editor) => {
    for (const tool of tools) {
      editor.add({
        name: `codex_${tool.name}`,
        description: tool.description,
        input: tool.input,
        options: { codemode: false },
        execute: async (params, call) => ({ content: JSON.stringify(await execute(tool, params, call)) }),
      });
    }
  });
  await ctx.session.hook("context", async (event) => {
    if (event.agent !== "agydex") for (const { name } of tools) delete event.tools[`codex_${name}`];
  });
  return async () => {
    lifetime.abort(new Error("This agydex plugin instance has been unloaded."));
    await client?.close();
  };
}
