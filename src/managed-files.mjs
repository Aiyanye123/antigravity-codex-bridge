import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

const unsafeName = /[<>:"/\\|?*.\p{Cc}]/gu;

function slug(name) {
  const cleaned = name.replace(unsafeName, "-").trim();
  return [...cleaned].slice(0, 24).join("").trimEnd() || "workspace";
}

export function projectBucket(workspace) {
  if (typeof workspace !== "string" || !isAbsolute(workspace)) throw new Error("工作区必须是绝对路径。");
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
  if (!name || /[<>:"/\\|?*\p{Cc}]|[ .]$/u.test(name)) throw new Error("无效的受管路径组件。");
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
      try { mkdirSync(directory, { mode: 0o700 }); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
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

export function readManagedFile(path, expected, limit) {
  if (!ordinaryFile(expected)) return null;
  const noFollow = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(path, constants.O_RDONLY | noFollow);
  try {
    if (!sameFile(expected, fstatSync(fd)) || !sameFile(expected, lstatSync(path, { throwIfNoEntry: false }))) return null;
    const data = Buffer.alloc(Math.min(expected.size, limit));
    let read = 0;
    while (read < data.length) {
      const count = readSync(fd, data, read, data.length - read, read);
      if (count === 0) break;
      read += count;
    }
    return data.subarray(0, read);
  } finally { closeSync(fd); }
}
