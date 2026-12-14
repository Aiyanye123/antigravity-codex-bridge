import { excerpt } from "./receipt.mjs";

const patchKinds = new Set(["add", "delete", "update"]);
const commandLimit = 500;
const outputLimit = 1000;
const storedCommandLimit = 10;
const recentCommandLimit = 2;
const compactCommandLimit = 120;
const compactFailureLimit = 180;
const compactByteLimit = 2560;
const powerShellCommand =
  /^(?:"[^"\r\n]*[\\/]pwsh\.exe"|'[^'\r\n]*[\\/]pwsh\.exe'|(?:[^\s"']*[\\/])?pwsh(?:\.exe)?)(?:\s+-(?:NoLogo|NoProfile|NonInteractive))*\s+-Command\s+(\S[\s\S]*)$/i;

function failedCommand({ status, exit_code: exitCode }) {
  return status === "failed" || (Number.isInteger(exitCode) && exitCode !== 0);
}

function commandBody(command) {
  return powerShellCommand.exec(command)?.[1] ?? command;
}

function addChangedFile(files, entry) {
  const key = JSON.stringify([entry.path, entry.kind, entry.move_path]);
  if (files.entries.has(key)) return;
  if (files.entries.size === 30 || entry.path.length > 512 || (entry.move_path?.length ?? 0) > 512) {
    files.truncated = true;
    return;
  }
  files.entries.set(key, entry);
}

function changedFilesSnapshot(files) {
  return { source: "codex_file_change", entries: [...files.entries.values()], truncated: files.truncated };
}

export class TurnEvidence {
  constructor() {
    this.commandCount = 0;
    this.earlierCommands = [];
    this.recentCommands = [];
    this.files = { entries: new Map(), truncated: false };
  }

  record(item) {
    if (item?.type === "commandExecution" && item.status !== "inProgress") this.recordCommand(item);
    if (item?.type !== "fileChange" || item.status !== "completed") return;
    for (const { path, kind } of item.changes ?? []) {
      if (!path || !patchKinds.has(kind?.type)) continue;
      const movePath = kind.type === "update" ? kind.move_path : null;
      addChangedFile(this.files, { path, kind: kind.type, ...(movePath && { move_path: movePath }) });
    }
  }

  recordCommand(item) {
    this.commandCount++;
    const command = item.command ?? "";
    const output = item.aggregatedOutput ?? "";
    const commandTruncated = command.length > commandLimit;
    const body = commandBody(command);
    this.recentCommands.push({
      command: excerpt(command, commandLimit),
      status: item.status,
      exit_code: item.exitCode,
      output: excerpt(output, outputLimit),
      ...(commandTruncated && { command_truncated: true }),
      ...(commandTruncated && body !== command && { display_command: excerpt(body, compactCommandLimit) }),
      ...(output.length > outputLimit && { output_truncated: true }),
    });
    if (this.recentCommands.length <= recentCommandLimit) return;

    const earlier = this.recentCommands.shift();
    if (this.earlierCommands.length === storedCommandLimit - recentCommandLimit) {
      const oldestSuccess = this.earlierCommands.findIndex((command) => !failedCommand(command));
      if (oldestSuccess < 0 && !failedCommand(earlier)) return;
      this.earlierCommands.splice(Math.max(0, oldestSuccess), 1);
    }
    this.earlierCommands.push(earlier);
  }

  get toolResults() {
    return [...this.earlierCommands, ...this.recentCommands];
  }

  get changedFiles() {
    return changedFilesSnapshot(this.files);
  }
}

function encodeTurnEvidence(
  toolResults,
  commandCount,
  changedFiles,
  modelReroutes = { entries: [], truncated: false },
) {
  return JSON.stringify({
    version: 1,
    tool_results: toolResults,
    command_count: commandCount,
    changed_files: changedFiles,
    model_reroutes: modelReroutes,
  });
}

export function encodeLiveEvidence(evidence, { changed_files: changedFiles, model_reroutes: modelReroutes }) {
  return encodeTurnEvidence(evidence.toolResults, evidence.commandCount, changedFiles, modelReroutes);
}

export function decodeTurnEvidence(json) {
  if (!json) return null;
  const stored = JSON.parse(json);
  if (Array.isArray(stored)) return { tool_results: stored };
  return stored?.version === 1 ? stored : null;
}

export function encodeRecoveredEvidence(history, previousJson) {
  const { toolResults } = history;
  let changedFiles = history.changedFiles;
  if (!toolResults.length && !changedFiles.entries.length && !changedFiles.truncated) return null;
  const previous = decodeTurnEvidence(previousJson);
  if (previous?.changed_files) {
    const files = { entries: new Map(), truncated: changedFiles.truncated || previous.changed_files.truncated };
    for (const file of [...changedFiles.entries, ...previous.changed_files.entries]) addChangedFile(files, file);
    changedFiles = changedFilesSnapshot(files);
  }
  // Stored command summaries lack item IDs, so history replaces them only when it supplies command results.
  const commands = toolResults.length ? toolResults : (previous?.tool_results ?? []);
  const commandCount = toolResults.length ? history.commandCount : previous?.command_count;
  return encodeTurnEvidence(commands, commandCount, changedFiles, previous?.model_reroutes);
}

function appendWithinBudget(fields, entries, entry) {
  entries.push(entry);
  // Count JSON escaping in the MCP text block as well as in the evidence object.
  if (Buffer.byteLength(JSON.stringify(JSON.stringify(fields))) <= compactByteLimit) return true;
  entries.pop();
  return false;
}

function appendCompactCommand(fields, result) {
  const failed = failedCommand(result);
  const command = result.display_command ?? commandBody(result.command ?? "");
  const output = result.output ?? "";
  const entry = { command: excerpt(command, compactCommandLimit), status: result.status, exit_code: result.exit_code };
  if (failed && output) entry.output = excerpt(output, compactFailureLimit);
  if (
    result.command_truncated ||
    command.length > compactCommandLimit ||
    (failed && (result.output_truncated || output.length > compactFailureLimit))
  )
    fields.tool_results_truncated = true;
  if (!appendWithinBudget(fields, fields.tool_results, entry)) fields.tool_results_truncated = true;
}

export function evidenceFields(json, mode) {
  if (mode === "none") return {};
  const stored = decodeTurnEvidence(json);
  if (!stored) return {};
  const { tool_results: commands, command_count: count, changed_files: files, model_reroutes: reroutes } = stored;
  const fields = { ...(count !== undefined && { command_count: count }) };
  if (mode === "full")
    return {
      ...fields,
      tool_results: commands.map((command) => {
        const result = { ...command };
        delete result.display_command;
        return result;
      }),
      ...(count > commands.length && { tool_results_truncated: true }),
      ...(files && { changed_files: files }),
      ...(reroutes?.entries.length && { model_reroutes: reroutes }),
    };

  fields.tool_results = [];
  fields.tool_results_truncated = count > commands.length;
  const lists = { changed_files: files, model_reroutes: reroutes?.entries.length ? reroutes : undefined };
  for (const [key, list] of Object.entries(lists)) {
    if (list) fields[key] = { ...list, entries: [], truncated: Boolean(list.truncated) };
  }
  for (const result of commands) {
    if (failedCommand(result)) appendCompactCommand(fields, result);
  }
  for (const result of commands.toReversed()) {
    if (!failedCommand(result)) appendCompactCommand(fields, result);
  }
  for (const [key, list] of Object.entries(lists)) {
    if (!list) continue;
    for (const entry of list.entries) {
      if (!appendWithinBudget(fields, fields[key].entries, entry)) fields[key].truncated = true;
    }
  }
  return fields;
}
