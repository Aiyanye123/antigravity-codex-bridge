import { execFile, spawnSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import core from "../core.cjs";
import { managedDirectory, readManagedFile } from "./managed-files.mjs";

const run = promisify(execFile);
const { sameWorkspace, workspacePath } = core;
const bridgeBranch = /^agy\/(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[a-z0-9][a-z0-9_-]{0,39}-[0-9a-f]{8})$/;
const fileLimit = 20;
const environmentCandidates = [".env", ".env.local", "local.properties", "node_modules", ".venv"];

function gitOptions(cwd, timeout = 15000) {
  return { cwd, windowsHide: true, timeout, env: { ...process.env, LC_ALL: "C" } };
}

async function git(cwd, args, timeout) {
  const { stdout } = await run("git", args, gitOptions(cwd, timeout));
  return stdout;
}

export async function localAttachmentExclude(directory, name) {
  let output;
  try {
    output = await git(directory, [
      "rev-parse",
      "--path-format=absolute",
      "--show-prefix",
      "--git-path",
      "info/exclude",
    ]);
  } catch (error) {
    if (/not a git repository/i.test(error.stderr ?? "")) return null;
    if (error.code === "ENOENT" && error.path === "git") {
      for (let parent = directory; ; parent = dirname(parent)) {
        if (lstatSync(join(parent, ".git"), { throwIfNoEntry: false })) throw error;
        if (dirname(parent) === parent) return null;
      }
    }
    throw error;
  }
  const [prefix, file, ...rest] = output.split(/\r?\n/);
  if (!isAbsolute(file ?? "") || rest.length !== 1 || rest[0] !== "") {
    throw new Error("Could not resolve the local Git exclude path.");
  }
  const escaped = prefix.replace(/[\\*?[\]]/g, "\\$&");
  return { file, pattern: `/${escaped}${name}/` };
}

export async function verifyAttachmentExclude(directory, name) {
  try {
    await git(directory, ["check-ignore", "--no-index", "--quiet", "--", `${name}/`]);
  } catch (error) {
    if (error.code === 1)
      throw new Error("Git does not ignore the attachment directory after updating its local exclude.", {
        cause: error,
      });
    throw error;
  }
}

export async function repository(directory) {
  let root;
  try {
    const top = await git(directory, ["rev-parse", "--show-toplevel"]);
    const newline = process.platform === "win32" && top.endsWith("\r\n") ? "\r\n" : "\n";
    root = workspacePath(top.endsWith(newline) ? top.slice(0, -newline.length) : top);
  } catch (error) {
    if (/not a git repository/i.test(error.stderr ?? "")) return null;
    throw error;
  }
  const listing = await git(root, ["worktree", "list", "--porcelain", "-z"]);
  const trees = listing
    .split("\0\0")
    .filter(Boolean)
    .map((record) => {
      const fields = record.split("\0");
      const head = fields.find((field) => field.startsWith("HEAD "))?.slice("HEAD ".length);
      return {
        path: fields[0].slice("worktree ".length),
        branch:
          fields.find((field) => field.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length) ?? null,
        head: head && !/^0+$/.test(head) ? head : null,
        locked: fields.some((field) => field === "locked" || field.startsWith("locked ")),
        prunable: fields.some((field) => field === "prunable" || field.startsWith("prunable ")),
        bare: fields.includes("bare"),
      };
    });
  return { root, repoRoot: workspacePath(trees[0].path), trees };
}

function gitError(error) {
  return error.killed ? "Git command timed out" : error.stderr?.trim() || error.message;
}

export async function inspectWorktree(directory) {
  try {
    const repo = await repository(directory);
    if (!repo || sameWorkspace(repo.root, repo.repoRoot)) return null;
    const tree = repo.trees.find((tree) => sameWorkspace(tree.path, repo.root));
    if (!tree) throw new Error("Git did not list the current worktree.");
    return { repo_root: repo.repoRoot, path: repo.root, branch: tree.branch, base_commit: null };
  } catch (error) {
    if (error.code === "ENOENT" && error.path === "git") return null;
    throw new Error(`Could not inspect the worktree. ${gitError(error)}`, { cause: error });
  }
}

export async function planWorktree(directory, id, sessionName) {
  try {
    const repo = await repository(directory);
    if (!repo) throw new Error("The workspace is outside a Git repository.");
    const parent = workspacePath(dirname(repo.repoRoot));
    const suffix = `${sessionName}-${id.replaceAll("-", "").slice(0, 8)}`;
    const path = join(parent, `${basename(repo.repoRoot).slice(0, 40)}-agy-${suffix}`);
    const candidate = lstatSync(path, { throwIfNoEntry: false });
    if (candidate && !candidate.isDirectory()) throw new Error("A non-directory already occupies the worktree target.");
    const destination = candidate ? workspacePath(path) : path;
    const insideWorktree = repo.trees.some((tree) => {
      const root = existsSync(tree.path) ? realpathSync.native(tree.path) : resolve(tree.path);
      const offset = relative(root, destination);
      return offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
    });
    if (insideWorktree) {
      throw new Error("No sibling location is available outside the repository worktrees.");
    }
    const baseCommit = (await git(repo.root, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
    return { repo_root: repo.repoRoot, path, branch: `agy/${suffix}`, base_commit: baseCommit };
  } catch (error) {
    throw new Error(`Could not prepare the worktree. ${gitError(error)}`, { cause: error });
  }
}

function sameTreePath(first, second) {
  return resolve(first) === resolve(second) || sameWorkspace(first, second);
}

function insideTree(root, directory) {
  const offset = relative(root, directory);
  return offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
}

async function dirtyFiles(directory) {
  const output = await git(directory, [
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignored=matching",
    "--ignore-submodules=none",
  ]);
  const records = output.split("\0");
  const files = [];
  let tracked = 0,
    untracked = 0,
    ignored = 0;
  for (let index = 0; records[index]; index++) {
    const record = records[index];
    const status = record.slice(0, 2);
    if (status === "!!") {
      ignored++;
      continue;
    }
    if (status === "??") untracked++;
    else tracked++;
    const fromPath = /[RC]/.test(status) ? records[++index] : null;
    if (files.length < fileLimit) {
      files.push({ status, path: record.slice(3), ...(fromPath && { from_path: fromPath }) });
    }
  }
  const count = tracked + untracked;
  return {
    dirty_count: count,
    dirty_files: files,
    dirty_files_truncated: count > files.length,
    tracked_change_count: tracked,
    untracked_count: untracked,
    has_ignored_files: ignored > 0,
  };
}

async function readCommit(directory, revision) {
  try {
    return (await git(directory, ["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`])).trim();
  } catch (error) {
    if (error.code === 128) return null;
    throw error;
  }
}

async function isAncestor(directory, commit, head) {
  try {
    await git(directory, ["merge-base", "--is-ancestor", commit, head]);
    return true;
  } catch (error) {
    if (error.code === 1) return false;
    throw error;
  }
}

async function summarizeWorktree(item, repo, includeAll) {
  const tree = repo?.trees?.find((tree) => sameTreePath(tree.path, item.path));
  const branch = tree ? tree.branch : item.branch;
  const result = {
    ...item,
    branch,
    exists: false,
    ahead_commits: null,
    dirty_count: null,
    dirty_files: [],
    dirty_files_truncated: false,
    committed_files: [],
    committed_files_truncated: false,
    merged_into_head: null,
    tracked_change_count: null,
    untracked_count: null,
    has_ignored_files: null,
    locked: tree?.locked ?? null,
    prunable: tree?.prunable ?? null,
    bare: tree?.bare ?? null,
    cleanup_ready: null,
    cleanup_blockers: [],
  };
  const blockers = result.cleanup_blockers;
  if (result.locked) blockers.push("locked");
  if (result.prunable) blockers.push("prunable");
  if (result.bare) blockers.push("bare");
  try {
    result.exists = statSync(item.path, { throwIfNoEntry: false })?.isDirectory() ?? false;
    if (!result.exists) blockers.push("missing_worktree");
    if (repo?.error) throw repo.error;
    if (!repo) {
      blockers.push("git_unconfirmed");
      return result;
    }
    if (!tree) blockers.push("unregistered_worktree");
    if (result.exists && tree && !tree.bare) {
      Object.assign(result, await dirtyFiles(item.path));
      if (result.tracked_change_count) blockers.push("tracked_changes");
      if (result.untracked_count) blockers.push("untracked_files");
      if (result.has_ignored_files) blockers.push("ignored_files");
    }
    const tip = tree?.head ?? (branch ? await readCommit(repo.repoRoot, `refs/heads/${branch}`) : null);
    const mainHead = repo.trees[0].head;
    if (!tip || !mainHead) {
      blockers.push("git_unconfirmed");
      return result;
    }
    result.merged_into_head = await isAncestor(repo.repoRoot, tip, mainHead);
    if (!result.merged_into_head) blockers.push("unmerged_commits");
    const base = item.base_commit ? await readCommit(repo.repoRoot, item.base_commit) : null;
    if (base) {
      const [count, paths] = await Promise.all([
        git(repo.repoRoot, ["rev-list", "--count", `${base}..${tip}`, "--"]),
        git(repo.repoRoot, ["diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", base, tip, "--"]),
      ]);
      const files = paths.split("\0").filter(Boolean);
      result.ahead_commits = Number(count.trim());
      result.committed_files = files.slice(0, fileLimit);
      result.committed_files_truncated = files.length > fileLimit;
    } else if (includeAll) {
      result.ahead_commits = Number(
        (await git(repo.repoRoot, ["rev-list", "--count", `${mainHead}..${tip}`, "--"])).trim(),
      );
    }
    if (result.exists && tree?.head && !sameTreePath(item.path, repo.repoRoot))
      result.cleanup_ready = blockers.length === 0;
    else if (sameTreePath(item.path, repo.repoRoot)) blockers.push("main_worktree");
  } catch {
    blockers.push("git_unconfirmed");
    result.note =
      "Some worktree information is unavailable. The checks failed, timed out, or exceeded the output limit.";
  }
  return result;
}

function worktreeUsage(directory, occupancy, bindings, includeOccupants) {
  const resolved = new Map();
  const canonical = (path) => {
    if (!path || !isAbsolute(path)) return null;
    if (!resolved.has(path)) {
      try {
        resolved.set(path, workspacePath(path));
      } catch {
        resolved.set(path, resolve(path));
      }
    }
    return resolved.get(path);
  };
  const threadPaths = new Map();
  const pathsOf = (row) => [canonical(row.workspace), canonical(row.worktree_path)].filter(Boolean);
  for (const row of [...occupancy, ...bindings]) {
    if (!row.thread_id) continue;
    const paths = threadPaths.get(row.thread_id) ?? new Set();
    for (const path of pathsOf(row)) paths.add(path);
    threadPaths.set(row.thread_id, paths);
  }
  return (item) => {
    const path = canonical(item.path);
    let active = 0,
      bound = 0,
      unlocated = 0;
    const occupants = [];
    for (const row of occupancy) {
      const paths = [...pathsOf(row), ...(threadPaths.get(row.thread_id) ?? [])];
      if (path && paths.some((candidate) => insideTree(path, candidate))) {
        if (row.kind === "task") active++;
        else bound++;
        if (includeOccupants)
          occupants.push({ owner: row.owner, session_name: row.session_name, task_id: row.task_id, state: row.state });
      } else if (row.kind === "binding" && row.thread_id && !paths.length) {
        unlocated++;
      }
    }
    const blockers = item.cleanup_blockers;
    if (path && insideTree(path, canonical(directory))) blockers.push("current_workspace");
    if (active) blockers.push("active_tasks");
    if (bound) blockers.push("bindings");
    if (unlocated) blockers.push("unlocated_bindings");
    let ready = item.cleanup_ready;
    if (ready !== null) ready = blockers.length ? false : true;
    if (unlocated && blockers.length === 1) ready = null;
    return {
      ...item,
      cleanup_ready: ready,
      active_task_count: active,
      binding_count: bound,
      ...(includeOccupants && { occupants }),
      ...(unlocated && { unlocated_binding_count: unlocated }),
    };
  };
}

const unsafePrune = "Git 的清理预检包含无法确认的记录，请检查 Worktree 登记。";
const pruneArgs = ["worktree", "prune"];
const pruneDryRunArgs = [...pruneArgs, "--dry-run", "--verbose"];
const missingPruneReason = "gitdir file points to non-existent location";

function pruneLines(output) {
  return output ? output.replace(/\r?\n$/u, "").split(/\r?\n/u) : [];
}

export async function planMissingWorktreePrune(directory) {
  const repo = await repository(directory);
  const eligible =
    repo?.trees
      .slice(1)
      .filter(
        (tree) =>
          tree.prunable &&
          !tree.locked &&
          !tree.bare &&
          isAbsolute(tree.path) &&
          !lstatSync(tree.path, { throwIfNoEntry: false }),
      ) ?? [];
  if (!eligible.length) return { repo_root: repo?.repoRoot ?? null, records: [] };

  const [gitDirectory, preview] = await Promise.all([
    git(repo.repoRoot, ["rev-parse", "--path-format=absolute", "--git-path", "worktrees"]),
    run("git", pruneDryRunArgs, gitOptions(repo.repoRoot)),
  ]);
  const adminRoot = gitDirectory.replace(/\r?\n$/u, "");
  const lines = pruneLines(preview.stderr);
  if (!isAbsolute(adminRoot) || preview.stdout.trim() || lines.length !== eligible.length) throw new Error(unsafePrune);

  const seen = new Set();
  // Prune can also remove duplicate or malformed registrations. Match each dry-run entry to a missing checkout.
  const records = lines.map((line) => {
    const match = /^Removing worktrees\/([^/\\\p{Cc}]+): (.+)$/u.exec(line);
    const id = match?.[2] === missingPruneReason && match[1];
    const admin = id && managedDirectory(adminRoot, [id]);
    if (!admin) throw new Error(unsafePrune);
    const backlink = join(admin, "gitdir");
    const info = lstatSync(backlink, { throwIfNoEntry: false });
    const data = info && info.size <= 32768 && readManagedFile(backlink, info, 32768);
    const target = data && data.toString("utf8").replace(/[\r\n]+$/u, "");
    if (!target || /[\r\n\0]/u.test(target)) throw new Error(unsafePrune);
    const gitfile = resolve(admin, target);
    const matches = eligible.filter((tree) => relative(tree.path, dirname(gitfile)) === "");
    const [tree] = matches;
    if (basename(gitfile) !== ".git" || matches.length !== 1 || seen.has(tree.path)) throw new Error(unsafePrune);
    seen.add(tree.path);
    return { id, path: tree.path, branch: tree.branch };
  });
  records.sort((a, b) => a.id.localeCompare(b.id));
  return { repo_root: repo.repoRoot, records };
}

export function assertMissingWorktreePruneIdle(directory, records, occupancy) {
  const addUsage = worktreeUsage(directory, occupancy, [], false);
  if (records.some((record) => addUsage({ ...record, cleanup_blockers: [] }).active_task_count > 0)) {
    throw new Error("失效工作树仍有进行中的桥接任务，请等任务结束后再清理。");
  }
}

// Call only with the freshly rechecked dry-run plan.
export function pruneMissingWorktreeRecords({ repo_root: repoRoot, records }) {
  if (!records.length) return;
  const check = spawnSync("git", pruneDryRunArgs, { ...gitOptions(repoRoot), encoding: "utf8" });
  if (check.error) throw check.error;
  const expected = new Set(records.map(({ id }) => `Removing worktrees/${id}: ${missingPruneReason}`));
  const report = pruneLines(check.stderr);
  if (
    check.status !== 0 ||
    check.stdout.trim() ||
    report.length !== expected.size ||
    !report.every((line) => expected.delete(line))
  )
    throw new Error(unsafePrune);
  if (records.some((record) => lstatSync(record.path, { throwIfNoEntry: false }))) {
    throw new Error("可清理的失效记录已变更，请重新检查后确认。");
  }
  const result = spawnSync("git", pruneArgs, { ...gitOptions(repoRoot), encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0 || result.stderr.trim()) {
    throw new Error(result.stderr.trim() || "Git worktree prune failed.");
  }
}

export async function worktreeOverview(
  directory,
  bindings,
  readOccupancy,
  { includeAll = false, includeOccupants = false } = {},
) {
  let current;
  let note;
  try {
    current = await repository(directory);
  } catch {
    note = "Could not read the repository's Git worktrees. Only bound worktrees are listed.";
  }
  let items = bindings
    .filter((binding) => binding.worktree)
    .map((binding) => ({ ...binding.worktree, session_name: binding.session_name }));
  if (includeAll) {
    const unique = [];
    for (const item of items) {
      const index = unique.findIndex((previous) => sameTreePath(previous.path, item.path));
      if (index < 0) unique.push(item);
      else if (!unique[index].base_commit && item.base_commit) unique[index] = item;
    }
    items = unique;
  }
  for (const tree of current?.trees.slice(includeAll ? 0 : 1) ?? []) {
    if (
      (!includeAll && !bridgeBranch.test(tree.branch ?? "")) ||
      items.some((item) => sameTreePath(item.path, tree.path))
    )
      continue;
    items.push({
      path: includeAll ? resolve(tree.path) : tree.path,
      branch: tree.branch,
      repo_root: current.repoRoot,
      base_commit: null,
      session_name: null,
    });
  }
  const repositories = new Map(current ? [[current.repoRoot, current]] : []);
  const summaries = new Map();
  const worktrees = [];
  for (const item of items) {
    if (item.repo_root && !repositories.has(item.repo_root)) {
      repositories.set(item.repo_root, await repository(item.repo_root).catch((error) => ({ error })));
    }
    const key = JSON.stringify([item.repo_root, item.path, item.base_commit]);
    if (!summaries.has(key))
      summaries.set(key, await summarizeWorktree(item, repositories.get(item.repo_root), includeAll));
    const summary = summaries.get(key);
    worktrees.push({ ...summary, session_name: item.session_name, cleanup_blockers: [...summary.cleanup_blockers] });
  }
  const addUsage = worktreeUsage(directory, readOccupancy(), bindings, includeOccupants);
  return {
    worktrees: worktrees.map(addUsage),
    ...(!current && {
      worktrees_note: note ?? "The workspace is outside a Git repository. Only bound worktrees are listed.",
    }),
  };
}

export async function worktreeEnvironment({ repo_root: source, path: target }) {
  try {
    const candidates = environmentCandidates.filter((path) => {
      const entry = lstatSync(join(source, path), { throwIfNoEntry: false });
      return (entry?.isFile() || entry?.isDirectory()) && !lstatSync(join(target, path), { throwIfNoEntry: false });
    });
    if (!candidates.length) return {};
    // Keep this optional probe short enough for the dispatch lease after worktree creation.
    const tracked = (await git(source, ["--no-optional-locks", "ls-files", "-z", "--", ...candidates], 2000)).split(
      "\0",
    );
    const missing = candidates.filter(
      (path) => !tracked.some((entry) => entry === path || entry.startsWith(`${path}/`)),
    );
    return missing.length ? { worktree_environment: { missing_local_paths: missing } } : {};
  } catch {
    return { worktree_environment: { note: "Could not check local environment differences." } };
  }
}

export async function addWorktree(worktree) {
  try {
    const noHooks = process.platform === "win32" ? "NUL" : "/dev/null";
    await git(worktree.repo_root, [
      "-c",
      `core.hooksPath=${noHooks}`,
      "worktree",
      "add",
      "-b",
      worktree.branch,
      "--",
      worktree.path,
      worktree.base_commit,
    ]);
  } catch (error) {
    throw new Error(`Could not create the Git worktree. ${gitError(error)}`, { cause: error });
  }
}
