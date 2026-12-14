import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import {
  managedChild,
  managedDirectory,
  ordinaryFile,
  readManagedFile,
  sameFile,
  writeManagedMarkdown,
} from "./managed-files.mjs";

const parts = ["live-progress"];
const taskId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const maxBytes = 96 * 1024;
const writeInterval = 300;
const heartbeatInterval = 4000;
const staleAfter = 15_000;

function validPid(pid) {
  return Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff;
}

function writerExited(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

function readEntry(directory, id) {
  const file = managedChild(directory, `${id}.json`);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!ordinaryFile(stat) || stat.size > maxBytes) return null;
  const data = readManagedFile(file, stat, maxBytes);
  if (!data) return null;
  const value = JSON.parse(data.toString("utf8"));
  if (value?.task_id !== id || !validPid(value.writer_pid)) return null;
  return { file, stat, value };
}

export function readLiveProgress(stateRoot, task, now = Date.now()) {
  if (!stateRoot || !taskId.test(task.id) || !validPid(task.writer_pid) || !task.thread_id) return null;
  try {
    const directory = managedDirectory(stateRoot, parts);
    if (!directory) return null;
    const entry = readEntry(directory, task.id);
    const value = entry?.value;
    if (
      !value ||
      value.writer_pid !== task.writer_pid ||
      value.owner !== task.owner ||
      value.session_name !== task.session_name ||
      value.thread_id !== task.thread_id ||
      !value.progress ||
      typeof value.progress !== "object" ||
      Array.isArray(value.progress)
    )
      return null;
    const age = now - Date.parse(value.updated_at);
    if (!Number.isFinite(age) || age < -1000 || age > staleAfter || writerExited(value.writer_pid)) return null;
    return value;
  } catch {
    return null;
  }
}

function removeEntry(stateRoot, entry) {
  if (managedDirectory(stateRoot, parts) && sameFile(entry.stat, lstatSync(entry.file, { throwIfNoEntry: false }))) {
    unlinkSync(entry.file);
  }
}

export function clearAbandonedLiveProgress(stateRoot) {
  if (!stateRoot) return;
  try {
    const directory = managedDirectory(stateRoot, parts);
    if (!directory) return;
    for (const name of readdirSync(directory)) {
      if (!name.endsWith(".json") || !taskId.test(name.slice(0, -5))) continue;
      try {
        const entry = readEntry(directory, name.slice(0, -5));
        if (entry && writerExited(entry.value.writer_pid)) removeEntry(stateRoot, entry);
      } catch {
        /* A heartbeat may be replaced or removed concurrently. */
      }
    }
  } catch {
    /* The progress channel is optional. */
  }
}

export function createLiveProgress(stateRoot, { id, owner, session_name: sessionName }) {
  if (!stateRoot || !taskId.test(id)) return undefined;
  let timer;
  let lastWrite = -Infinity;
  let snapshot;
  let closed = false;
  let published = false;

  function flush() {
    lastWrite = performance.now();
    try {
      const { threadId, progress } = snapshot();
      const data = JSON.stringify({
        task_id: id,
        owner,
        session_name: sessionName,
        thread_id: threadId,
        writer_pid: process.pid,
        updated_at: new Date().toISOString(),
        progress,
      });
      const directory = Buffer.byteLength(data) <= maxBytes && managedDirectory(stateRoot, parts, true);
      if (directory) {
        const file = managedChild(directory, `${id}.json`);
        const existing = lstatSync(file, { throwIfNoEntry: false });
        const previous = existing && readEntry(directory, id);
        if (!existing || (sameFile(existing, previous?.stat) && previous.value.writer_pid === process.pid)) {
          writeManagedMarkdown(stateRoot, parts, file, existing, data);
          published = true;
        }
      }
    } catch {
      /* A failed heartbeat must never affect the turn. */
    }
    timer = setTimeout(flush, heartbeatInterval).unref();
  }

  return {
    update(readSnapshot) {
      if (closed) return;
      snapshot = readSnapshot;
      clearTimeout(timer);
      const remaining = writeInterval - (performance.now() - lastWrite);
      if (remaining <= 0) flush();
      else timer = setTimeout(flush, remaining).unref();
    },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      snapshot = undefined;
      if (!published) return;
      try {
        const directory = managedDirectory(stateRoot, parts);
        const entry = directory && readEntry(directory, id);
        if (entry?.value.writer_pid === process.pid) removeEntry(stateRoot, entry);
      } catch {
        /* The progress channel is optional. */
      }
    },
  };
}
