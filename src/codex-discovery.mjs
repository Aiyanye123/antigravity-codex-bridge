import core from "../core.cjs";

async function readDiscovery(reader, method, params, operation) {
  try {
    return await reader.read(method, params);
  } catch (error) {
    throw new Error(`Could not ${operation} (${method}). ${error.message}`, { cause: error });
  }
}

async function readModelConfiguration(reader, workspace) {
  const { config } = await readDiscovery(
    reader,
    "config/read",
    { cwd: workspace },
    "read the Codex workspace configuration",
  );
  return {
    model_provider: config.model_provider || null,
    model: config.model || null,
    reasoning_effort: config.model_reasoning_effort || null,
  };
}

async function readModelPage(reader, provider, { cursor, limit }) {
  const { data, nextCursor } = await readDiscovery(
    reader,
    "model/list",
    {
      ...(provider && { modelProvider: provider }),
      cursor,
      limit,
    },
    "read the Codex model catalog",
  );
  return { models: data, nextCursor: nextCursor ?? null };
}

async function findModel(reader, workspace, { model, resumed }) {
  const settings = resumed
    ? { model: resumed.model, model_provider: resumed.modelProvider }
    : await readModelConfiguration(reader, workspace);
  const name = model ?? settings.model;
  if (resumed && !name) throw new Error("Codex did not return the bound chat's model. Cannot verify reasoning effort.");
  if (resumed && !settings.model_provider)
    throw new Error("Codex did not return the bound chat's model provider. Cannot verify model settings.");
  let cursor;
  for (;;) {
    const { models, nextCursor } = await readModelPage(reader, settings.model_provider, { cursor, limit: 100 });
    const entry = models.find((entry) => (name ? entry.model === name || entry.id === name : entry.isDefault));
    if (entry) return entry;
    if (!nextCursor || nextCursor === cursor) break;
    cursor = nextCursor;
  }
  throw new Error(
    name
      ? `Model ${name} was not found in the Codex catalog.`
      : "The Codex catalog has no default model. Cannot verify reasoning effort.",
  );
}

export async function validateModelOverrides(reader, workspace, { model, effort, resumed }) {
  const entry = await findModel(reader, workspace, { model, resumed });
  if (effort && !entry.supportedReasoningEfforts.some((option) => option.reasoningEffort === effort)) {
    throw new Error(`Model ${entry.model} does not support reasoning effort ${effort}.`);
  }
  return model ? entry.model : undefined;
}

export async function readCodexModel(reader, workspace, model) {
  return catalogEntry(await findModel(reader, workspace, { model }), "compact");
}

function catalogEntry(model, detail) {
  return {
    id: model.id,
    model: model.model,
    display_name: model.displayName,
    is_default: model.isDefault,
    input_modalities: model.inputModalities,
    default_reasoning_effort: model.defaultReasoningEffort,
    supported_reasoning_efforts: model.supportedReasoningEfforts.map(({ reasoningEffort, description }) =>
      detail === "full" ? { reasoning_effort: reasoningEffort, description } : reasoningEffort,
    ),
    default_service_tier: model.defaultServiceTier ?? null,
    service_tiers: (model.serviceTiers ?? []).map(({ id, name, description }) =>
      detail === "full" ? { id, name, description } : name,
    ),
  };
}

export async function listCodexModels(reader, workspace, { cursor, limit, detail = "compact" }) {
  const configured = await readModelConfiguration(reader, workspace);
  const { models, nextCursor } = await readModelPage(reader, configured.model_provider, { cursor, limit });
  return {
    workspace,
    configured,
    models: models.map((model) => catalogEntry(model, detail)),
    next_cursor: nextCursor,
  };
}

function threadName(name) {
  if (!name) return null;
  const title = name.replace(/\s+/gu, " ").trim();
  const characters = [...title];
  return characters.length > 120 ? `${characters.slice(0, 119).join("")}…` : title || null;
}

function threadSource(source) {
  if (source === "mcp" || source === "appServer") return "app_server";
  if (["cli", "vscode", "exec"].includes(source)) return source;
  if (source && typeof source === "object") {
    if (Object.hasOwn(source, "custom")) return "custom";
    if (Object.hasOwn(source, "subAgent")) return "sub_agent";
  }
  return "unknown";
}

export async function listCodexThreads(reader, workspace, { cursor, limit }) {
  const { data, nextCursor } = await readDiscovery(
    reader,
    "thread/list",
    {
      cwd: workspace,
      archived: false,
      sortKey: "updated_at",
      sortDirection: "desc",
      cursor,
      limit,
      sourceKinds: ["cli", "vscode", "exec", "appServer", "unknown"],
      modelProviders: [],
      useStateDbOnly: true,
    },
    "read chats from the Codex state index",
  );
  const threads = data.filter((thread) => thread.cwd === workspace || core.sameWorkspace(thread.cwd, workspace));
  return {
    workspace,
    threads: threads.map((thread) => ({
      thread_id: thread.id,
      name: threadName(thread.name),
      updated_at: new Date(thread.updatedAt * 1000).toISOString(),
      source: threadSource(thread.source),
      thread_url: `codex://threads/${thread.id}`,
    })),
    next_cursor: nextCursor ?? null,
  };
}
