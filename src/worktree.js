// worktree.js — isolated worktrees against an arbitrary target repo.
// Worktrees live under the orchestrator's .data/worktrees (NOT inside the
// target repo), so the user's repo is never polluted until an explicit merge.
import { run } from "./util/spawn.js";
import { worktreePath } from "./paths.js";

/** Best-effort detection of a repo's default/base branch. */
export async function defaultBranch(repo) {
  // 1) current checked-out branch (most reliable for local repos with commits)
  const head = await run("git", ["-C", repo, "symbolic-ref", "--short", "HEAD"]);
  if (head.code === 0 && head.stdout.trim()) return head.stdout.trim();
  // 2) remote default (origin/HEAD)
  const r = await run("git", ["-C", repo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (r.code === 0) {
    const m = r.stdout.trim().match(/^origin\/(.+)$/);
    if (m) return m[1];
  }
  // 3) common names that actually exist
  for (const cand of ["main", "master"]) {
    const c = await run("git", ["-C", repo, "rev-parse", "--verify", `refs/heads/${cand}`]);
    if (c.code === 0) return cand;
  }
  return "main";
}

/**
 * Create an isolated worktree on a new task branch off <base>.
 * @returns {Promise<string>} absolute worktree path
 */
export async function create(repo, taskId, base) {
  const wt = worktreePath(taskId);
  const branch = `task/${taskId}`;
  const r = await run("git", ["-C", repo, "worktree", "add", "-b", branch, wt, base]);
  if (r.code !== 0) {
    throw new Error(
      `worktree add failed\n` +
        `  cmd: git -C ${repo} worktree add -b ${branch} ${wt} ${base}\n` +
        `  err: ${r.stderr || r.stdout}`
    );
  }
  return wt;
}

export async function remove(repo, taskId) {
  const wt = worktreePath(taskId);
  await run("git", ["-C", repo, "worktree", "remove", "--force", wt]);
  // also drop the branch if it exists
  await run("git", ["-C", repo, "branch", "-D", `task/${taskId}`]);
}

/** `git diff base..HEAD` raw patch. */
export async function diff(worktree, base) {
  const r = await run("git", ["-C", worktree, "diff", `${base}..HEAD`]);
  return r.stdout;
}

/** `git diff --stat base..HEAD`. */
export async function diffStat(worktree, base) {
  const r = await run("git", ["-C", worktree, "diff", "--stat", `${base}..HEAD`]);
  return r.stdout.trim();
}

/** List of changed file paths (one per line). */
export async function changedFiles(worktree, base) {
  const r = await run("git", ["-C", worktree, "diff", "--name-only", `${base}..HEAD`]);
  return r.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
}

/** Commit all changes in a worktree (used by sandbox/programmatic steps). */
export async function commitAll(worktree, message) {
  await run("git", ["-C", worktree, "add", "-A"]);
  const r = await run("git", ["-C", worktree, "commit", "-m", message, "--allow-empty"]);
  return r.code === 0;
}

/**
 * Commit only if there are staged/unstaged changes. The orchestrator calls this
 * after each worker round so diff/tests always operate on committed state,
 * regardless of whether the worker remembered to commit.
 * @returns {Promise<boolean>} true if a commit was created.
 */
export async function commitIfChanges(worktree, message) {
  await run("git", ["-C", worktree, "add", "-A"]);
  const staged = await run("git", ["-C", worktree, "diff", "--cached", "--quiet"]);
  if (staged.code === 0) return false; // nothing staged
  const r = await run("git", ["-C", worktree, "commit", "-m", message]);
  return r.code === 0;
}

/** Merge the task branch into <base> inside the target repo (no-ff). */
export async function merge(repo, taskId, base) {
  const branch = `task/${taskId}`;
  const co = await run("git", ["-C", repo, "checkout", base]);
  if (co.code !== 0) throw new Error(`checkout ${base} failed:\n${co.stderr}`);
  const mg = await run("git", ["-C", repo, "merge", "--no-ff", branch, "-m", `merge ${branch}`]);
  if (mg.code !== 0) throw new Error(`merge ${branch} failed:\n${mg.stderr || mg.stdout}`);
  return true;
}
