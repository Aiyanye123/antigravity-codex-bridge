import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, parse, relative, resolve, sep } from "node:path";
import core from "../core.cjs";
import { imageSizeLimit, supportedImage } from "./image-input.mjs";
import {
  managedChild,
  managedDirectory,
  managedTaskFileAgeMs,
  ordinaryFile,
  readManagedFile,
  sameFile,
} from "./managed-files.mjs";
import { localAttachmentExclude, verifyAttachmentExclude } from "./worktree.mjs";

const section = ".agydex-attachments";
const marker = ".task.json";
const taskIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const stagedNamePattern = /^\d{2}-[^<>:"/\\|?*\p{Cc}]+(?<![ .])$/u;
const fileSizeLimit = 20 * 1024 * 1024;
const noFollow = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0);
const nonBlocking = constants.O_NONBLOCK ?? 0;
const stat = (file) => lstatSync(file, { throwIfNoEntry: false });
const pathKey = (path) => (process.platform === "win32" ? path.toLowerCase() : path);
const regularFile = (info) => Boolean(info?.isFile() && !info.isSymbolicLink());
const sameSource = (first, second) =>
  regularFile(first) && regularFile(second) && first.dev === second.dev && first.ino === second.ino;

function validatePath(file, kind, index) {
  const image = kind === "image";
  const label = `Task not dispatched. ${image ? "Image" : "File"} ${index + 1}`;
  const root = parse(file).root;
  if (
    !isAbsolute(file) ||
    (process.platform === "win32" && (root.length === 1 || file.slice(root.length).includes(":")))
  ) {
    throw new Error(`${label} needs an absolute local path.`);
  }
  const path = resolve(file);
  const limit = image ? imageSizeLimit : fileSizeLimit;
  try {
    const info = managedDirectory(dirname(path), []) && stat(path);
    if (regularFile(info) && info.size <= limit && (!image || info.size > 0)) {
      const header = readManagedFile(path, info, image ? 12 : 1, sameSource);
      if (header) {
        if (image && !supportedImage(header))
          throw new Error(`${label} does not have a PNG, JPEG, or WebP file header.`);
        return { path, canonical: realpathSync.native(path), info, kind };
      }
    }
  } catch (error) {
    if (!error.code) throw error;
    throw new Error(`${label} could not be read (${error.code}).`, { cause: error });
  }
  throw new Error(
    `${label} must be a readable ${image ? "nonempty " : ""}regular file of at most ${limit / (1024 * 1024)} MiB, without symbolic links.`,
  );
}

export function validateWorkspaceAttachments(images, files, nativeImages) {
  if (!images.length && !files.length) return [];
  const seen = new Set(nativeImages.map((file) => pathKey(realpathSync.native(file))));
  const attachments = [];
  for (const [kind, paths] of [
    ["image", images],
    ["file", files],
  ]) {
    for (const [index, file] of paths.entries()) {
      const attachment = validatePath(file, kind, index);
      const key = pathKey(attachment.canonical);
      if (seen.has(key)) continue;
      seen.add(key);
      attachments.push(attachment);
    }
  }
  return attachments;
}

function stagedName(path, index) {
  const clean = (name) => name.replace(/[<>:"/\\|?*\p{Cc}]/gu, "-");
  const name = basename(path);
  const ext = extname(name);
  const stem =
    [...clean(basename(name, ext))]
      .slice(0, 42)
      .join("")
      .replace(/[ .]+$/u, "") || "attachment";
  const suffix = [...clean(ext)]
    .slice(0, 12)
    .join("")
    .replace(/[ .]+$/u, "");
  return `${String(index + 1).padStart(2, "0")}-${stem}${suffix}`;
}

function appendLocalExclude({ file, pattern }) {
  const parent = dirname(file);
  if (!managedDirectory(dirname(parent), [basename(parent)], true)) {
    throw new Error("The local Git exclude directory is unsafe.");
  }
  const existing = stat(file);
  if (existing && !ordinaryFile(existing)) throw new Error("The local Git exclude must be a regular file.");
  const fd = openSync(file, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | noFollow | nonBlocking, 0o666);
  try {
    const opened = fstatSync(fd);
    if (!sameFile(opened, stat(file)) || (existing && !sameFile(existing, opened))) {
      throw new Error("The local Git exclude changed during dispatch.");
    }
    const content = readFileSync(fd, "utf8");
    if (content.split(/\r?\n/).includes(pattern)) return;
    const newline = content.includes("\r\n") ? "\r\n" : "\n";
    const separator = content && !content.endsWith("\n") ? newline : "";
    writeFileSync(fd, `${separator}${pattern}${newline}`);
  } finally {
    closeSync(fd);
  }
}

function removeIfEmpty(workspace, parts) {
  const directory = managedDirectory(workspace, parts);
  if (!directory) return;
  try {
    rmdirSync(directory);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
  }
}

function unlinkStagedFile(workspace, id, name) {
  const directory = managedDirectory(workspace, [section, id]);
  if (!directory) return false;
  const file = managedChild(directory, name);
  const existing = stat(file);
  if (!existing) return true;
  if (!sameFile(existing, stat(file))) return false;
  unlinkSync(file);
  return true;
}

export function clearTaskAttachments(database, { id, workspace }) {
  if (!taskIdPattern.test(id)) return;
  try {
    const directory = managedDirectory(workspace, [section, id]);
    if (!directory) return;
    const file = managedChild(directory, marker);
    const info = stat(file);
    if (!ordinaryFile(info) || info.size > 8192) return;
    const data = readManagedFile(file, info, 8192);
    if (!data) return;
    const record = JSON.parse(data.toString("utf8"));
    if (
      record?.id !== id ||
      record.workspace !== workspace ||
      !Array.isArray(record.files) ||
      !record.files.every((name) => typeof name === "string" && stagedNamePattern.test(name))
    )
      return;
    core.transaction(database, () => {
      if (!sameFile(info, stat(file))) return;
      for (const name of record.files) {
        if (!unlinkStagedFile(workspace, id, name)) return;
      }
      if (unlinkStagedFile(workspace, id, marker)) {
        removeIfEmpty(workspace, [section, id]);
        removeIfEmpty(workspace, [section]);
      }
    });
  } catch (error) {
    process.stderr.write(
      `AGY Codex Bridge: Attachment cleanup did not finish for ${id} (${error.code ?? "invalid metadata"}).\n`,
    );
  }
}

export function hasStagedAttachments({ workspace, id }) {
  return taskIdPattern.test(id) && Boolean(managedDirectory(workspace, [section, id]));
}

export function clearExpiredAttachments(database) {
  const cutoff = new Date(Date.now() - managedTaskFileAgeMs).toISOString();
  const expired = database
    .prepare(
      `
    SELECT id, workspace FROM tasks WHERE writer_pid IS NULL
      AND state IN ('reported', 'no_report', 'failed', 'interrupted', 'dispatch_failed', 'cancelled')
      AND julianday(coalesce(updated_at, created_at)) < julianday(?)
  `,
    )
    .all(cutoff);
  for (const task of expired) clearTaskAttachments(database, task);
}

function attachmentContents({ path, info }) {
  const data = managedDirectory(dirname(path), []) && readManagedFile(path, info, info.size, sameSource);
  const current = data && stat(path);
  if (
    !data ||
    data.length !== info.size ||
    !sameSource(info, current) ||
    current.size !== info.size ||
    current.mtimeMs !== info.mtimeMs
  ) {
    throw new Error("An attachment changed before it could be copied. Check the original file and retry.");
  }
  return data;
}

function writeAttachmentCopies(database, workspace, id, copies, exclude) {
  const [first, ...remaining] = copies;
  const firstContents = attachmentContents(first);
  const created = [];
  let claimed = false;
  const write = (name, contents) => {
    const directory = managedDirectory(workspace, [section, id]);
    if (!directory) throw new Error("The workspace attachment directory changed during dispatch.");
    const fd = openSync(managedChild(directory, name), "wx", 0o600);
    created.push(name);
    try {
      writeFileSync(fd, contents);
    } finally {
      closeSync(fd);
    }
  };
  try {
    core.transaction(database, () => {
      const parent = managedDirectory(workspace, [section], true);
      if (!parent) throw new Error("The workspace attachment directory is unsafe.");
      mkdirSync(managedChild(parent, id), { mode: 0o700 });
      claimed = true;
      if (exclude) appendLocalExclude(exclude);
    });
    write(marker, JSON.stringify({ id, workspace, files: copies.map((item) => item.name) }));
    write(first.name, firstContents);
    for (const item of remaining) write(item.name, attachmentContents(item));
  } catch (error) {
    try {
      core.transaction(database, () => {
        if (claimed) {
          for (const name of created.reverse()) {
            if (!unlinkStagedFile(workspace, id, name)) break;
          }
          removeIfEmpty(workspace, [section, id]);
        }
        removeIfEmpty(workspace, [section]);
      });
    } catch (cleanupError) {
      process.stderr.write(
        `AGY Codex Bridge: Attachment rollback did not finish for ${id} (${cleanupError.code ?? "I/O"}).\n`,
      );
    }
    throw error;
  }
}

export async function prepareAttachmentPrompt(database, workspace, id, attachments) {
  if (!attachments.length) return { block: "", staged: false };
  const canonical = realpathSync.native(workspace);
  const directory = resolve(workspace, section, id);
  const copies = [];
  const references = attachments.map((attachment, index) => {
    const offset = relative(canonical, attachment.canonical);
    if (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset)) {
      return { kind: attachment.kind, path: attachment.path };
    }
    const name = stagedName(attachment.path, index);
    copies.push({ ...attachment, name });
    return { kind: attachment.kind, path: managedChild(directory, name) };
  });
  if (copies.length) {
    const exclude = await localAttachmentExclude(workspace, section);
    writeAttachmentCopies(database, workspace, id, copies, exclude);
    try {
      if (exclude) await verifyAttachmentExclude(workspace, section);
    } catch (error) {
      clearTaskAttachments(database, { workspace, id });
      throw error;
    }
  }
  const lines = ["", "", "## Attachments"];
  for (const [kind, instruction] of [
    ["image", "Use `view_image` to view these local images:"],
    ["file", "Read these local files as needed for the task:"],
  ]) {
    const paths = references.filter((item) => item.kind === kind);
    if (paths.length) lines.push(instruction, ...paths.map((item) => `- ${JSON.stringify(item.path)}`));
  }
  return { block: lines.join("\n"), staged: copies.length > 0 };
}
