import { lstatSync } from "node:fs";
import core from "../core.cjs";
import {
  clearManagedTaskFiles,
  managedChild,
  managedDirectory,
  markdownFrontmatter,
  readTaskFileIdentity,
  sameTaskFileIdentity,
  taskFileIdentity,
  taskFileLocation,
  writeManagedMarkdown,
} from "./managed-files.mjs";
import { receiptInstruction } from "./receipt.mjs";

const section = "draft-specs";
const draftPrefix = "AGY_DRAFT_SPEC_V1 ";
const terminal = new Set(["reported", "no_report", "failed", "interrupted"]);
export const draftUriLimit = 20_000;

export function draftUri(directory, message) {
  return `codex://threads/new?${new URLSearchParams({ path: directory, prompt: message })}`;
}

export function prepareAppDraft(database, stateRoot, task) {
  if (!task.draft_prompt) throw new Error("The original draft is unavailable. Check the original task.");
  const spec = decodeDraftSpec(task.draft_prompt);
  if (spec) return materializeDraftSpec(database, stateRoot, task, spec);
  const uri = draftUri(task.workspace, task.draft_prompt);
  if (uri.length > draftUriLimit)
    throw new Error(`The original draft URL exceeds ${draftUriLimit} characters. Check the original task.`);
  return { uri };
}

export function encodeDraftSpec(body, filename = "") {
  return `${draftPrefix}${filename}\n${body}`;
}

export function decodeDraftSpec(saved) {
  if (!saved.startsWith(draftPrefix)) return null;
  const lineEnd = saved.indexOf("\n");
  if (lineEnd < 0 || lineEnd === saved.length - 1) throw new Error("The saved draft specification is incomplete.");
  return { filename: saved.slice(draftPrefix.length, lineEnd), body: saved.slice(lineEnd + 1) };
}

function shortDraft(id, file, body) {
  const firstSentences = body
    .trim()
    .replace(/\s+/gu, " ")
    .split(/(?<=[。！？!?])|(?<=[.])\s+/u, 2)
    .join(" ");
  const characters = [...firstSentences];
  const preview = characters.length > 140 ? characters.slice(0, 139).join("") + "…" : firstSentences;
  return `[AGY Codex task: ${id}]\n\n${preview}\n\nRead the full specification file below and follow its instructions.\n${file}${receiptInstruction}`;
}

export function materializeDraftSpec(database, stateRoot, task, spec, makeUri = draftUri) {
  if (!stateRoot) throw new Error("A bridge state directory is required to save long draft specifications.");
  const location = taskFileLocation(task);
  const identity = taskFileIdentity(task);
  const parts = [section, location.bucket];
  const expectedDirectory = parts.reduce(managedChild, stateRoot);
  const conflict = () =>
    new Error(
      "Another file occupies the draft specification path. Check the path and move the conflicting file before retrying.",
    );

  // Reserve the chosen name in the pending draft, before publishing any file outside SQLite.
  const reservation = core.transaction(database, () => {
    const current = database
      .prepare(
        `SELECT task.draft_prompt FROM tasks AS task JOIN bindings AS binding
      ON binding.owner = task.owner AND binding.session_name = task.session_name AND binding.pending_task_id = task.id
      WHERE task.id = ? AND task.owner = ? AND task.thread_id IS NULL
        AND task.state IN ('dispatching', 'awaiting_send', 'dispatch_unknown')
    `,
      )
      .get(task.id, task.owner);
    if (current?.draft_prompt !== task.draft_prompt)
      throw new Error("The draft or its session changed. Check the original task.");

    let name = spec.filename;
    if (name && name !== location.short && name !== location.full) throw conflict();
    if (!name) {
      const directory = managedDirectory(stateRoot, parts);
      let occupied = false;
      if (directory) {
        const file = managedChild(directory, location.short);
        const stat = lstatSync(file, { throwIfNoEntry: false });
        if (stat) {
          const found = readTaskFileIdentity(file, stat, location.bucket, location.short);
          if (!found || (found.id === location.id && !sameTaskFileIdentity(found, identity))) throw conflict();
          occupied = found.id !== location.id;
        }
      }
      if (!occupied) {
        const collisions = database
          .prepare(
            `SELECT id, workspace, session_name, created_at, draft_prompt FROM tasks
          WHERE id GLOB ? AND id <> ? AND draft_prompt IS NOT NULL
        `,
          )
          .all(`${location.id.slice(0, 8)}-*`, task.id);
        occupied = collisions.some((other) => {
          const claimed = decodeDraftSpec(other.draft_prompt)?.filename;
          return claimed === location.short && taskFileLocation(other).bucket === location.bucket;
        });
      }
      name = occupied ? location.full : location.short;
    }
    const file = managedChild(expectedDirectory, name);
    const uri = makeUri(task.workspace, shortDraft(task.id, file, spec.body));
    if (uri.length > draftUriLimit)
      throw new Error(
        `The shortened App draft URL still exceeds ${draftUriLimit} characters because of the workspace and specification paths. Use a shorter workspace path or CLI mode.`,
      );
    if (!spec.filename)
      database.prepare("UPDATE tasks SET draft_prompt = ? WHERE id = ?").run(encodeDraftSpec(spec.body, name), task.id);
    return { name, file, uri };
  });

  const directory = managedDirectory(stateRoot, parts, true);
  if (!directory) throw new Error("The managed draft directory is unavailable. Check the state directory and retry.");
  const stat = lstatSync(reservation.file, { throwIfNoEntry: false });
  if (stat) {
    const found = readTaskFileIdentity(reservation.file, stat, location.bucket, reservation.name);
    if (!sameTaskFileIdentity(found, identity)) throw conflict();
  } else {
    const { id, ...fields } = identity;
    const header = markdownFrontmatter({ task_id: id, ...fields }).join("\n") + "\n";
    writeManagedMarkdown(stateRoot, parts, reservation.file, null, Buffer.from(header + spec.body, "utf8"));
  }
  return { uri: reservation.uri, draft_spec_file: reservation.file };
}

export function clearExpiredDraftSpecs(database, stateRoot) {
  clearManagedTaskFiles(database, stateRoot, section, (task, identity, _stat, cutoff) =>
    Boolean(
      task &&
      terminal.has(task.state) &&
      task.writer_pid === null &&
      task.touched !== null &&
      task.touched < cutoff &&
      sameTaskFileIdentity(identity, taskFileIdentity(task)),
    ),
  );
}
