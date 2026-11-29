import { execFile } from "node:child_process";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import core from "../core.cjs";

const run = promisify(execFile);
const { sameWorkspace, workspacePath } = core;
const bridgeBranch = /^agy\/(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[a-z0-9][a-z0-9_-]{0,39}-[0-9a-f]{8})$/;
const fileLimit = 20;

async function git(cwd, args) {
  const { stdout } = await run("git", args, {
    cwd, windowsHide: true, timeout: 15000, env: { ...process.env, LC_ALL: "C" },
  });
  return stdout;
}

async function repository(directory) {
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
    };
  });
  return { root, repoRoot: workspacePath(trees[0].path), trees };
}

function gitError(error) {
  return error.killed ? "Git 命令超时" : (error.stderr?.trim() || error.message);
}

export async function inspectWorktree(directory) {
  try {
    const repo = await repository(directory);
    if (!repo || sameWorkspace(repo.root, repo.repoRoot)) return null;
    const tree = repo.trees.find(tree => sameWorkspace(tree.path, repo.root));
    if (!tree) throw new Error("Git 未列出当前工作树。");
    return { repo_root: repo.repoRoot, path: repo.root, branch: tree.branch, base_commit: null };
  } catch (error) {
    if (error.code === "ENOENT" && error.path === "git") return null;
    throw new Error(`无法检查工作树。 ${gitError(error)}`);
  }
}

export async function planWorktree(directory, id, sessionName) {
  try {
    const repo = await repository(directory);
    if (!repo) throw new Error("当前工作目录不在 Git 仓库中。");
    const parent = workspacePath(dirname(repo.repoRoot));
    const suffix = `${sessionName}-${id.replaceAll("-", "").slice(0, 8)}`;
    const path = join(parent, `${basename(repo.repoRoot).slice(0, 40)}-agy-${suffix}`);
    const candidate = lstatSync(path, { throwIfNoEntry: false });
    if (candidate && !candidate.isDirectory()) throw new Error("工作树目标已存在且不是普通目录。");
    const destination = candidate ? workspacePath(path) : path;
    const insideWorktree = repo.trees.some(tree => {
      const root = existsSync(tree.path) ? realpathSync.native(tree.path) : resolve(tree.path);
      const offset = relative(root, destination);
      return offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
    });
    if (insideWorktree) {
      throw new Error("找不到仓库工作树之外的同级位置。");
    }
    const baseCommit = (await git(repo.root, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
    return { repo_root: repo.repoRoot, path, branch: `agy/${suffix}`, base_commit: baseCommit };
  } catch (error) {
    throw new Error(`无法准备独立 Git 工作树。 ${gitError(error)}`);
  }
}

function sameTreePath(first, second) {
  return resolve(first) === resolve(second) || sameWorkspace(first, second);
}

async function dirtyFiles(directory) {
  const output = await git(directory, ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const records = output.split("\0");
  const files = [];
  let count = 0;
  for (let index = 0; records[index]; index++) {
    const record = records[index];
    const status = record.slice(0, 2);
    const fromPath = /[RC]/.test(status) ? records[++index] : null;
    if (files.length < fileLimit) {
      files.push({ status, path: record.slice(3), ...(fromPath && { from_path: fromPath }) });
    }
    count++;
  }
  return { dirty_count: count, dirty_files: files, dirty_files_truncated: count > files.length };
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

async function summarizeWorktree(item, repo) {
  const tree = repo?.trees?.find(tree => sameTreePath(tree.path, item.path));
  const branch = tree ? tree.branch : item.branch;
  const result = {
    ...item, branch, exists: false, ahead_commits: null,
    dirty_count: null, dirty_files: [], dirty_files_truncated: false,
    committed_files: [], committed_files_truncated: false, merged_into_head: null,
  };
  try {
    result.exists = statSync(item.path, { throwIfNoEntry: false })?.isDirectory() ?? false;
    if (repo?.error) throw repo.error;
    if (!repo) return result;
    if (result.exists && tree) Object.assign(result, await dirtyFiles(item.path));
    const tip = tree?.head ?? (branch ? await readCommit(repo.repoRoot, `refs/heads/${branch}`) : null);
    if (!tip) return result;
    const mainHead = repo.trees[0].head;
    if (branch && mainHead) result.merged_into_head = await isAncestor(repo.repoRoot, tip, mainHead);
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
  } catch (error) {
    result.note = `部分工作树信息不可用。 ${gitError(error).slice(0, 240)}`;
  }
  return result;
}

export async function worktreeOverview(directory, bindings) {
  let current;
  try { current = await repository(directory); }
  catch (error) {
    return { worktrees: [], worktrees_note: `无法读取 Git 工作树。 ${gitError(error).slice(0, 240)}` };
  }
  const items = bindings.filter(binding => binding.worktree)
    .map(binding => ({ ...binding.worktree, session_name: binding.session_name }));
  for (const tree of current?.trees.slice(1) ?? []) {
    if (!bridgeBranch.test(tree.branch ?? "") || items.some(item => sameTreePath(item.path, tree.path))) continue;
    items.push({ path: tree.path, branch: tree.branch, repo_root: current.repoRoot, base_commit: null, session_name: null });
  }
  const repositories = new Map(current ? [[current.repoRoot, current]] : []);
  const worktrees = [];
  for (const item of items) {
    if (item.repo_root && !repositories.has(item.repo_root)) {
      repositories.set(item.repo_root, await repository(item.repo_root).catch(error => ({ error })));
    }
    worktrees.push(await summarizeWorktree(item, repositories.get(item.repo_root)));
  }
  return {
    worktrees,
    ...(!current && { worktrees_note: "当前工作目录不在 Git 仓库中，结果仅包含已绑定的工作树。" }),
  };
}

export async function addWorktree(worktree) {
  try {
    const noHooks = process.platform === "win32" ? "NUL" : "/dev/null";
    await git(worktree.repo_root, ["-c", `core.hooksPath=${noHooks}`, "worktree", "add", "-b",
      worktree.branch, "--", worktree.path, worktree.base_commit]);
  } catch (error) {
    throw new Error(`创建 Git 工作树失败。 ${gitError(error)}`);
  }
}
