import { excerpt } from "./receipt.mjs";

const patchKinds = new Set(["add", "delete", "update"]);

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
    this.toolResults = [];
    this.files = { entries: new Map(), truncated: false };
  }

  record(item) {
    if (item?.type === "commandExecution" && item.status !== "inProgress" && this.toolResults.length < 10) {
      this.toolResults.push({
        command: excerpt(item.command ?? "", 500), status: item.status, exit_code: item.exitCode,
        output: excerpt(item.aggregatedOutput ?? "", 1000),
      });
    }
    if (item?.type !== "fileChange" || item.status !== "completed") return;
    for (const { path, kind } of item.changes ?? []) {
      if (!path || !patchKinds.has(kind?.type)) continue;
      const movePath = kind.type === "update" ? kind.move_path : null;
      addChangedFile(this.files, { path, kind: kind.type, ...(movePath && { move_path: movePath }) });
    }
  }

  get changedFiles() {
    return changedFilesSnapshot(this.files);
  }
}

export function encodeTurnEvidence(toolResults, changedFiles, modelReroutes = { entries: [], truncated: false }) {
  return JSON.stringify({ version: 1, tool_results: toolResults, changed_files: changedFiles, model_reroutes: modelReroutes });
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
  const commands = toolResults.length ? toolResults : previous?.tool_results ?? [];
  return encodeTurnEvidence(commands, changedFiles, previous?.model_reroutes);
}
