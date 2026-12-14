import { lstatSync } from "node:fs";
import core from "../core.cjs";
import {
  clearManagedTaskFiles,
  managedChild,
  managedDirectory,
  markdownFrontmatter,
  readManagedFile,
  readTaskFileIdentity,
  sameTaskFileIdentity,
  taskFileIdentity,
  taskFileLocation,
  writeManagedMarkdown,
} from "./managed-files.mjs";

const { transaction } = core;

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
    headings.push({
      line: offset + i + 1,
      level: heading[1].length,
      title: characters.length > 96 ? characters.slice(0, 95).join("") + "…" : title,
    });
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
    if (current?.report !== task.report) throw new Error("The saved report changed.");

    const location = taskFileLocation(task);
    const parts = ["reports", location.bucket];
    const directory = managedDirectory(stateRoot, parts, true);
    if (!directory) throw new Error("The reports directory is unavailable.");

    const full = managedChild(directory, location.full);
    const short = managedChild(directory, location.short);
    const fullStat = lstatSync(full, { throwIfNoEntry: false });
    const shortStat = lstatSync(short, { throwIfNoEntry: false });
    const useFull = Boolean(
      fullStat ||
      (shortStat && readTaskFileIdentity(short, shortStat, location.bucket, location.short)?.id !== location.id),
    );
    const file = useFull ? full : short;
    const existing = useFull ? fullStat : shortStat;
    if (
      useFull &&
      existing &&
      readTaskFileIdentity(file, existing, location.bucket, location.full)?.id !== location.id
    ) {
      throw new Error("The report path conflicts with another file.");
    }

    const fields = {
      task_id: location.id,
      session_name: task.session_name,
      workspace: task.workspace,
      thread_id: task.thread_id,
      turn_id: task.turn_id,
      ...(outcome && { outcome }),
      created_at: task.created_at,
      updated_at: task.updated_at,
    };
    const header = markdownFrontmatter(fields);
    const data = Buffer.from(header.join("\n") + "\n" + task.report, "utf8");
    if (existing?.size !== data.length || !readManagedFile(file, existing, data.length)?.equals(data)) {
      writeManagedMarkdown(stateRoot, parts, file, existing, data);
    }

    const lines = task.report.split(/\r\n|\n|\r/);
    if (lines.at(-1) === "") lines.pop();
    return {
      report_kind: "file",
      report_file: file,
      report_bytes: data.length,
      report_lines: header.length + lines.length,
      report_headings: headingsIn(lines, header.length),
    };
  });
}

export function clearExpiredReportFiles(database, stateRoot, ongoing) {
  clearManagedTaskFiles(database, stateRoot, "reports", (task, identity, stat, cutoff) => {
    if (task && (ongoing.has(task.state) || task.writer_pid || !sameTaskFileIdentity(identity, taskFileIdentity(task))))
      return false;
    return (task?.touched ?? stat.mtimeMs) < cutoff;
  });
}
