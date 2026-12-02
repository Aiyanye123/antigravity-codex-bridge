import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import core from "../core.cjs";
import { isProjectBucket, managedChild, managedDirectory, projectBucket, readManagedFile, sameFile } from "./managed-files.mjs";

const taskIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sessionPattern = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const reportName = /^\d{4}-\d{2}-\d{2}_[a-z0-9][a-z0-9_-]{0,39}_(?:[a-f0-9]{8}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.md$/;
const metadataLimit = 8192;
const staleMs = 30 * 24 * 60 * 60 * 1000;
const { transaction } = core;

function reportLocation(task) {
  const id = task.id?.toLowerCase();
  if (!taskIdPattern.test(id) || !sessionPattern.test(task.session_name ?? "")) throw new Error("无效的报告任务标识。");
  let stamp = task.created_at;
  if (stamp && /[T ]/.test(stamp) && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(stamp)) stamp += "Z";
  const utc = stamp && new Date(stamp);
  // Older task rows can lack a creation timestamp. Use a stable date for those exports.
  const date = utc && Number.isFinite(+utc) ? utc.toISOString().slice(0, 10) : "1970-01-01";
  const prefix = `${date}_${task.session_name}_`;
  return { id, bucket: projectBucket(task.workspace), short: `${prefix}${id.slice(0, 8)}.md`, full: `${prefix}${id}.md` };
}

function readReportIdentity(file, stat, bucket, name) {
  const text = readManagedFile(file, stat, metadataLimit)?.toString("utf8");
  if (!text?.startsWith("---\ntask_id: ")) return null;
  const end = text.indexOf("\n---\n\n", 4);
  if (end < 0) return null;
  try {
    const entries = text.slice(4, end).split("\n").map(line => {
      const separator = line.indexOf(": ");
      return [line.slice(0, separator), JSON.parse(line.slice(separator + 2))];
    });
    const { task_id: id, session_name, workspace, created_at } = Object.fromEntries(entries);
    const location = reportLocation({ id, session_name, workspace, created_at });
    return location.bucket === bucket && [location.short, location.full].includes(name) ? location.id : null;
  } catch { return null; }
}

function headingsIn(lines, offset) {
  const headings = [];
  let fence;
  for (let i = 0; i < lines.length && headings.length < 20; i++) {
    const line = lines[i];
    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (opening?.[1][0] === fence[0] && opening[1].length >= fence.length && !opening[2].trim()) fence = null;
      continue;
    }
    if (opening && (opening[1][0] === "~" || !opening[2].includes("`"))) {
      fence = opening[1];
      continue;
    }
    const heading = /^ {0,3}(#{1,3})[ \t]+(.*)$/.exec(line);
    if (!heading) continue;
    const title = heading[2].replace(/[ \t]+#+[ \t]*$/, "").trim();
    if (!title) continue;
    const characters = [...title];
    headings.push({ line: offset + i + 1, level: heading[1].length,
      title: characters.length > 96 ? characters.slice(0, 95).join("") + "…" : title });
    if (Buffer.byteLength(JSON.stringify(JSON.stringify(headings))) > 2048) {
      headings.pop();
      break;
    }
  }
  return headings;
}

export function exportReport(database, stateRoot, task, outcome) {
  return transaction(database, () => {
    const current = database.prepare("SELECT report FROM tasks WHERE id = ?").get(task.id);
    if (current?.report !== task.report) throw new Error("保存的报告已变更。");

    const location = reportLocation(task);
    const parts = ["reports", location.bucket];
    const directory = managedDirectory(stateRoot, parts, true);
    if (!directory) throw new Error("报告目录不可用。");

    const full = managedChild(directory, location.full);
    const short = managedChild(directory, location.short);
    const fullStat = lstatSync(full, { throwIfNoEntry: false });
    const shortStat = lstatSync(short, { throwIfNoEntry: false });
    const useFull = Boolean(fullStat || (shortStat && readReportIdentity(short, shortStat, location.bucket, location.short) !== location.id));
    const file = useFull ? full : short;
    const existing = useFull ? fullStat : shortStat;
    if (useFull && existing && readReportIdentity(file, existing, location.bucket, location.full) !== location.id) {
      throw new Error("报告路径与其他文件冲突。");
    }

    const fields = { task_id: location.id, session_name: task.session_name, workspace: task.workspace,
      thread_id: task.thread_id, turn_id: task.turn_id, ...(outcome && { outcome }),
      created_at: task.created_at, updated_at: task.updated_at };
    const header = ["---", ...Object.entries(fields).map(([key, value]) => `${key}: ${JSON.stringify(value ?? null)}`), "---", ""];
    const data = Buffer.from(header.join("\n") + "\n" + task.report, "utf8");
    if (existing?.size !== data.length || !readManagedFile(file, existing, data.length)?.equals(data)) {
      const staging = managedChild(directory, `.report-${randomUUID()}.tmp`);
      let staged;
      try {
        const fd = openSync(staging, "wx", 0o600);
        try {
          staged = fstatSync(fd);
          writeFileSync(fd, data);
        } finally { closeSync(fd); }
        const stat = lstatSync(file, { throwIfNoEntry: false });
        if (!managedDirectory(stateRoot, parts) || (existing ? !sameFile(existing, stat) : stat)) {
          throw new Error("报告路径在写入期间发生变化。");
        }
        renameSync(staging, file);
        staged = null;
      } finally {
        if (staged && managedDirectory(stateRoot, parts) && sameFile(staged, lstatSync(staging, { throwIfNoEntry: false }))) unlinkSync(staging);
      }
    }

    const lines = task.report.split(/\r\n|\n|\r/);
    if (lines.at(-1) === "") lines.pop();
    return { report_kind: "file", report_file: file, report_bytes: data.length,
      report_lines: header.length + lines.length, report_headings: headingsIn(lines, header.length) };
  });
}

export function clearExpiredReportFiles(database, stateRoot, ongoing) {
  const cutoff = Date.now() - staleMs;
  const taskById = database.prepare(`SELECT id, session_name, workspace, created_at, state, writer_pid,
    (julianday(coalesce(updated_at, created_at)) - 2440587.5) * 86400000 AS touched FROM tasks WHERE id = ?`);
  try {
    const root = managedDirectory(stateRoot, ["reports"]);
    if (!root) return;
    for (const bucket of readdirSync(root)) {
      if (!isProjectBucket(bucket)) continue;
      const parts = ["reports", bucket];
      const directory = managedDirectory(stateRoot, parts);
      if (!directory) continue;
      for (const name of readdirSync(directory)) {
        if (!reportName.test(name)) continue;
        transaction(database, () => {
          if (!managedDirectory(stateRoot, parts)) return;
          const file = managedChild(directory, name);
          const stat = lstatSync(file, { throwIfNoEntry: false });
          const id = readReportIdentity(file, stat, bucket, name);
          if (!id) return;
          const task = taskById.get(id);
          if (task) {
            if (ongoing.has(task.state) || task.writer_pid) return;
            const location = reportLocation(task);
            if (location.bucket !== bucket || ![location.short, location.full].includes(name)) return;
          }
          if ((task?.touched ?? stat.mtimeMs) >= cutoff) return;
          if (managedDirectory(stateRoot, parts) && sameFile(stat, lstatSync(file, { throwIfNoEntry: false }))) unlinkSync(file);
        });
      }
      transaction(database, () => {
        if (!managedDirectory(stateRoot, parts)) return;
        try { rmdirSync(directory); }
        catch (error) { if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error; }
      });
    }
  } catch (error) {
    process.stderr.write(`AGY Codex Bridge: 报告缓存清理未完成（${error.code ?? "unknown"}）。\n`);
  }
}
