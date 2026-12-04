import { execFile } from "node:child_process";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import core from "../core.cjs";

const run = promisify(execFile);
const { sameWorkspace, workspacePath } = core;
const bridgeBranch = /^agy\/(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[a-z0-9][a-z0-9_-]{0,39}-[0-9a-f]{8})$/;
const fileLimit = 20;
const environmentCandidates = [".env", ".env.local", "local.properties", "node_modules", ".venv"];

async function git(cwd, args, timeout = 15000) {
  const { stdout } = await run("git", args, {
    cwd, windowsHide: true, timeout, env: { ...process.env, LC_ALL: "C" },
  });
  return stdout;
}

export async function readOnlyGit(cwd) {
  const env = { ...process.env, LC_ALL: "C", GIT_NO_LAZY_FETCH: "1" };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_EXTERNAL_DIFF"]) delete env[key];
  const options = { cwd, env, windowsHide: true, timeout: 5000, maxBuffer: 512 * 1024 };
  const read = async args => (await run("git", ["--no-pager", "--no-optional-locks", "--literal-pathspecs",
    "-c", "core.fsmonitor=false", ...args], options)).stdout;
  const filters = await read(["config", "--null", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|process|required)$"])
    .catch(error => { if (error.code === 1) return ""; throw error; });
  // Reading a changed file can invoke a repository's clean filter unless it is disabled.
  const overrides = [...new Set(filters.split("\0").filter(Boolean))].flatMap(key =>
    ["-c", `${key}=${key.endsWith(".required") ? "false" : ""}`]);
  return args => read([...overrides, ...args]);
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
  const trees = listing.split("\0\0").filter(Boolean).map(record => {
    const fields = record.split("\0");
    const head = fields.find(field => field.startsWith("HEAD "))?.slice("HEAD ".length);
    return {
      path: fields[0].slice("worktree ".length),
      branch: fields.find(field => field.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length) ?? null,
      head: head && !/^0+$/.test(head) ? head : null,
      locked: fields.some(field => field === "locked" || field.startsWith("locked ")),
      prunable: fields.some(field => field === "prunable" || field.startsWith("prunable ")),
      bare: fields.includes("bare"),
    };
  });
  return { root, repoRoot: workspacePath(trees[0].path), trees };
}

function gitError(error) {
  return error.killed ? "Git command timed out" : (error.stderr?.trim() || error.message);
}

export async function inspectWorktree(directory) {
  try {
    const repo = await repository(directory);
    if (!repo || sameWorkspace(repo.root, repo.repoRoot)) return null;
    const tree = repo.trees.find(tree => sameWorkspace(tree.path, repo.root));
    if (!tree) throw new Error("Git did not list the current worktree.");
    return { repo_root: repo.repoRoot, path: repo.root, branch: tree.branch, base_commit: null };
  } catch (error) {
    if (error.code === "ENOENT" && error.path === "git") return null;
    throw new Error(`Could not inspect the worktree. ${gitError(error)}`);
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
    const insideWorktree = repo.trees.some(tree => {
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
    throw new Error(`Could not prepare the worktree. ${gitError(error)}`);
  }
}

function sameTreePath(first, second) {
  return resolve(first) === resolve(second) || sameWorkspace(first, second);
}

function insideTree(root, directory) {
  const offset = relative(root, directory);
  return offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
}

async function dirtyFiles(directory, consoleRead) {
  const args = ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"];
  const output = consoleRead ? await (await readOnlyGit(directory))([...args, "--ignore-submodules=all"]) :
    await git(directory, ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args, "--ignore-submodules=none"]);
  const records = output.split("\0");
  const files = [];
  let tracked = 0, untracked = 0, ignored = 0;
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
  return { dirty_count: count, dirty_files: files, dirty_files_truncated: count > files.length,
    tracked_change_count: tracked, untracked_count: untracked, has_ignored_files: ignored > 0 };
}

async function readCommit(directory, revision) {
  try { return (await git(directory, ["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`])).trim(); }
  catch (error) {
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

async function summarizeWorktree(item, repo, consoleRead) {
  const tree = repo?.trees?.find(tree => sameTreePath(tree.path, item.path));
  const branch = tree ? tree.branch : item.branch;
  const result = {
    ...item, branch, exists: false, ahead_commits: null,
    dirty_count: null, dirty_files: [], dirty_files_truncated: false,
    committed_files: [], committed_files_truncated: false, merged_into_head: null,
    tracked_change_count: null, untracked_count: null, has_ignored_files: null,
    locked: tree?.locked ?? null, prunable: tree?.prunable ?? null, bare: tree?.bare ?? null,
    cleanup_ready: null, cleanup_blockers: [],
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
      Object.assign(result, await dirtyFiles(item.path, consoleRead));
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
    }
    if (result.exists && tree?.head && !sameTreePath(item.path, repo.repoRoot)) result.cleanup_ready = blockers.length === 0;
    else if (sameTreePath(item.path, repo.repoRoot)) blockers.push("main_worktree");
  } catch (error) {
    blockers.push("git_unconfirmed");
    result.note = "Some worktree information is unavailable. The checks failed, timed out, or exceeded the output limit.";
  }
  return result;
}

function worktreeUsage(directory, occupancy, bindings, includeDetails) {
  const resolved = new Map();
  const canonical = path => {
    if (!path || !isAbsolute(path)) return null;
    if (!resolved.has(path)) {
      try { resolved.set(path, workspacePath(path)); }
      catch { resolved.set(path, resolve(path)); }
    }
    return resolved.get(path);
  };
  const threadPaths = new Map();
  const pathsOf = row => [canonical(row.workspace), canonical(row.worktree_path)].filter(Boolean);
  for (const row of [...occupancy, ...bindings]) {
    if (!row.thread_id) continue;
    const paths = threadPaths.get(row.thread_id) ?? new Set();
    for (const path of pathsOf(row)) paths.add(path);
    threadPaths.set(row.thread_id, paths);
  }
  return item => {
    const path = canonical(item.path);
    let active = 0, bound = 0, unlocated = 0;
    const occupants = new Map();
    for (const row of occupancy) {
      const paths = [...pathsOf(row), ...(threadPaths.get(row.thread_id) ?? [])];
      if (path && paths.some(candidate => insideTree(path, candidate))) {
        if (row.kind === "task") active++;
        else bound++;
        if (includeDetails) {
          const key = JSON.stringify([row.kind, row.owner, row.session_name]);
          occupants.set(key, { kind: row.kind, owner_short: row.owner.slice(0, 8), session_name: row.session_name });
        }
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
    return { ...item, cleanup_ready: ready, active_task_count: active, binding_count: bound,
      ...(includeDetails && { occupants: [...occupants.values()] }),
      ...(unlocated && { unlocated_binding_count: unlocated }) };
  };
}

export async function worktreeOverview(directory, bindings, readOccupancy, { includeAll = false } = {}) {
  let current;
  let note;
  try { current = await repository(directory); }
  catch {
    note = "Could not read the repository's Git worktrees. Only bound worktrees are listed.";
  }
  const items = [];
  for (const binding of bindings) {
    if (!binding.worktree) continue;
    const item = { ...binding.worktree, session_name: binding.session_name };
    const duplicate = includeAll && items.find(candidate => sameTreePath(candidate.path, item.path));
    if (duplicate) {
      if (!duplicate.base_commit) duplicate.base_commit = item.base_commit;
    } else items.push(item);
  }
  for (const tree of current?.trees.slice(includeAll ? 0 : 1) ?? []) {
    if ((!includeAll && !bridgeBranch.test(tree.branch ?? "")) || items.some(item => sameTreePath(item.path, tree.path))) continue;
    items.push({ path: tree.path, branch: tree.branch, repo_root: current.repoRoot, base_commit: null, session_name: null });
  }
  const repositories = new Map(current ? [[current.repoRoot, current]] : []);
  const summaries = new Map();
  const worktrees = [];
  for (const item of items) {
    if (item.repo_root && !repositories.has(item.repo_root)) {
      repositories.set(item.repo_root, await repository(item.repo_root).catch(error => ({ error })));
    }
    const key = JSON.stringify([item.repo_root, item.path, item.base_commit]);
    if (!summaries.has(key)) summaries.set(key, await summarizeWorktree(item, repositories.get(item.repo_root), includeAll));
    const summary = summaries.get(key);
    worktrees.push({ ...summary, session_name: item.session_name, cleanup_blockers: [...summary.cleanup_blockers] });
  }
  const addUsage = worktreeUsage(directory, readOccupancy(), bindings, includeAll);
  return {
    worktrees: worktrees.map(addUsage),
    ...(!current && { worktrees_note: note ?? "The workspace is outside a Git repository. Only bound worktrees are listed." }),
  };
}

export async function worktreeEnvironment({ repo_root: source, path: target }) {
  try {
    const candidates = environmentCandidates.filter(path => {
      const entry = lstatSync(join(source, path), { throwIfNoEntry: false });
      return (entry?.isFile() || entry?.isDirectory()) && !lstatSync(join(target, path), { throwIfNoEntry: false });
    });
    if (!candidates.length) return {};
    // Keep this optional probe short enough for the dispatch lease after worktree creation.
    const tracked = (await git(source, ["--no-optional-locks", "ls-files", "-z", "--", ...candidates], 2000)).split("\0");
    const missing = candidates.filter(path => !tracked.some(entry => entry === path || entry.startsWith(`${path}/`)));
    return missing.length ? { worktree_environment: { missing_local_paths: missing } } : {};
  } catch {
    return { worktree_environment: { note: "Could not check local environment differences." } };
  }
}

export async function addWorktree(worktree) {
  try {
    const noHooks = process.platform === "win32" ? "NUL" : "/dev/null";
    await git(worktree.repo_root, ["-c", `core.hooksPath=${noHooks}`, "worktree", "add", "-b",
      worktree.branch, "--", worktree.path, worktree.base_commit]);
  } catch (error) {
    throw new Error(`Could not create the Git worktree. ${gitError(error)}`);
  }
}
