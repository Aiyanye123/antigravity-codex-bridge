import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import core from "../core.cjs";

const unsafeName = /[<>:"/\\|?*.\p{Cc}]/gu;
const taskIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sessionPattern = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const taskFilePattern =
  /^\d{4}-\d{2}-\d{2}_[a-z0-9][a-z0-9_-]{0,39}_(?:[a-f0-9]{8}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.md$/;
const metadataLimit = 8192;
export const managedTaskFileAgeMs = 30 * 24 * 60 * 60 * 1000;

function slug(name) {
  const cleaned = name.replace(unsafeName, "-").trim();
  return [...cleaned].slice(0, 24).join("").trimEnd() || "workspace";
}

export function projectBucket(workspace) {
  if (typeof workspace !== "string" || !isAbsolute(workspace)) throw new Error("The workspace path must be absolute.");
  const path = resolve(workspace);
  const normalized = process.platform === "win32" ? path.toLowerCase() : path;
  const hash = createHash("sha256").update(normalized).digest("hex").slice(0, 6);
  return `${slug(basename(normalized))}-${hash}`;
}

export function isProjectBucket(name) {
  const match = /^(.+)-[a-f0-9]{6}$/u.exec(name);
  return Boolean(match && slug(match[1]) === match[1]);
}

export function managedChild(directory, name) {
  if (!name || /[<>:"/\\|?*\p{Cc}]|[ .]$/u.test(name)) throw new Error("Invalid managed path component.");
  return join(directory, name);
}

export function managedDirectory(root, parts, create = false) {
  const ancestors = [];
  for (let path = resolve(root); ; path = dirname(path)) {
    ancestors.unshift(path);
    if (dirname(path) === path) break;
  }
  for (const path of ancestors) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return null;
  }
  let directory = ancestors.at(-1);
  for (const part of parts) {
    directory = managedChild(directory, part);
    let stat = lstatSync(directory, { throwIfNoEntry: false });
    if (!stat && create) {
      try {
        mkdirSync(directory, { mode: 0o700 });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      stat = lstatSync(directory, { throwIfNoEntry: false });
    }
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return null;
  }
  return directory;
}

export function ordinaryFile(stat) {
  return Boolean(stat?.isFile() && !stat.isSymbolicLink() && stat.nlink === 1);
}

export function sameFile(first, second) {
  return ordinaryFile(first) && ordinaryFile(second) && first.dev === second.dev && first.ino === second.ino;
}

export function readManagedFile(path, expected, limit, matches = sameFile) {
  if (!expected || !matches(expected, expected)) return null;
  const noFollow = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(path, constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0));
  try {
    if (!matches(expected, fstatSync(fd)) || !matches(expected, lstatSync(path, { throwIfNoEntry: false })))
      return null;
    const data = Buffer.alloc(Math.min(expected.size, limit));
    let read = 0;
    while (read < data.length) {
      const count = readSync(fd, data, read, data.length - read, read);
      if (count === 0) break;
      read += count;
    }
    return data.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

export function taskFileLocation(task) {
  const id = task.id?.toLowerCase();
  if (!taskIdPattern.test(id) || !sessionPattern.test(task.session_name ?? ""))
    throw new Error("Invalid task file identity.");
  let stamp = task.created_at;
  if (stamp && /[T ]/.test(stamp) && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(stamp)) stamp += "Z";
  const utc = stamp && new Date(stamp);
  // Older tasks may lack a creation timestamp.
  const date = utc && Number.isFinite(+utc) ? utc.toISOString().slice(0, 10) : "1970-01-01";
  const prefix = `${date}_${task.session_name}_`;
  return {
    id,
    bucket: projectBucket(task.workspace),
    short: `${prefix}${id.slice(0, 8)}.md`,
    full: `${prefix}${id}.md`,
  };
}

export function taskFileIdentity(task) {
  return {
    id: task.id.toLowerCase(),
    session_name: task.session_name,
    workspace: task.workspace,
    created_at: task.created_at ?? null,
  };
}

export function sameTaskFileIdentity(first, second) {
  return (
    first?.id === second.id &&
    first.session_name === second.session_name &&
    first.workspace === second.workspace &&
    first.created_at === second.created_at
  );
}

export function markdownFrontmatter(fields) {
  return [
    "---",
    ...Object.entries(fields).map(([key, value]) => `${key}: ${JSON.stringify(value ?? null)}`),
    "---",
    "",
  ];
}

export function readTaskFileIdentity(file, stat, bucket, name) {
  const text = readManagedFile(file, stat, metadataLimit)?.toString("utf8");
  if (!text?.startsWith("---\ntask_id: ")) return null;
  const end = text.indexOf("\n---\n\n", 4);
  if (end < 0) return null;
  try {
    const entries = text
      .slice(4, end)
      .split("\n")
      .map((line) => {
        const separator = line.indexOf(": ");
        return [line.slice(0, separator), JSON.parse(line.slice(separator + 2))];
      });
    const { task_id: id, session_name, workspace, created_at } = Object.fromEntries(entries);
    if (typeof id !== "string" || (created_at !== null && typeof created_at !== "string")) return null;
    const identity = { id, session_name, workspace, created_at };
    const location = taskFileLocation(identity);
    return location.bucket === bucket && [location.short, location.full].includes(name) ? identity : null;
  } catch {
    return null;
  }
}

export function writeManagedMarkdown(stateRoot, parts, file, existing, data) {
  const directory = managedDirectory(stateRoot, parts);
  if (!directory || managedChild(directory, basename(file)) !== file)
    throw new Error("The managed directory is unavailable.");
  const staging = managedChild(directory, `.markdown-${randomUUID()}.tmp`);
  let staged;
  try {
    const fd = openSync(staging, "wx", 0o600);
    try {
      staged = fstatSync(fd);
      writeFileSync(fd, data);
    } finally {
      closeSync(fd);
    }
    if (!managedDirectory(stateRoot, parts)) throw new Error("The managed directory changed during the write.");
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (existing ? !sameFile(existing, stat) : stat) throw new Error("The managed path changed during the write.");
    renameSync(staging, file);
    staged = null;
  } finally {
    if (staged && managedDirectory(stateRoot, parts) && sameFile(staged, lstatSync(staging, { throwIfNoEntry: false })))
      unlinkSync(staging);
  }
}

export function clearManagedTaskFiles(database, stateRoot, section, eligible) {
  const cutoff = Date.now() - managedTaskFileAgeMs;
  const taskById = database.prepare(`SELECT id, session_name, workspace, created_at, state, writer_pid,
    (julianday(coalesce(updated_at, created_at)) - 2440587.5) * 86400000 AS touched FROM tasks WHERE id = ?`);
  try {
    const root = managedDirectory(stateRoot, [section]);
    if (!root) return;
    for (const bucket of readdirSync(root)) {
      if (!isProjectBucket(bucket)) continue;
      const parts = [section, bucket];
      const directory = managedDirectory(stateRoot, parts);
      if (!directory) continue;
      for (const name of readdirSync(directory)) {
        if (!taskFilePattern.test(name)) continue;
        core.transaction(database, () => {
          if (!managedDirectory(stateRoot, parts)) return;
          const file = managedChild(directory, name);
          const stat = lstatSync(file, { throwIfNoEntry: false });
          const identity = readTaskFileIdentity(file, stat, bucket, name);
          if (!identity) return;
          const task = taskById.get(identity.id);
          if (!eligible(task, identity, stat, cutoff)) return;
          if (managedDirectory(stateRoot, parts) && sameFile(stat, lstatSync(file, { throwIfNoEntry: false })))
            unlinkSync(file);
        });
      }
      core.transaction(database, () => {
        if (!managedDirectory(stateRoot, parts)) return;
        try {
          rmdirSync(directory);
        } catch (error) {
          if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
        }
      });
    }
  } catch (error) {
    process.stderr.write(`AGY Codex Bridge: ${section} cache cleanup did not finish (${error.code ?? "unknown"}).\n`);
  }
}
