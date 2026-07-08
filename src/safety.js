// safety.js — project isolation for the brain/router.
//
// The brain must READ the user's project but NEVER mutate it. Because some
// providers (opencode --auto) can't be restricted to read-only tools, we
// guarantee safety structurally instead: the brain runs inside a dedicated
// git worktree (or a temp copy for non-git projects) under .data/brain/.
// Whatever the brain writes lands there and is discarded before the next turn.
// The real project is never on the agent's CWD as a writable tree.
//
// We also hard-refuse to operate on the orchestrator's OWN directory — that is
// how a router once overwrote this app's source (App.tsx) with unrelated output.
import { resolve, sep, join } from "node:path";
import { existsSync } from "node:fs";
import { mkdir, cp, rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { run } from "./util/spawn.js";
import { ORCH_ROOT, DATA_DIR } from "./paths.js";

const BRAIN_DIR = join(DATA_DIR, "brain");

/** True if p IS or is INSIDE the orchestrator's own directory. */
export function isOrchestratorDir(p) {
  if (!p) return false;
  let r;
  try { r = resolve(p); } catch { return false; }
  return r === ORCH_ROOT || r.startsWith(ORCH_ROOT + sep);
}

async function isGitRepo(repo) {
  try {
    const r = await run("git", ["-C", repo, "rev-parse", "--is-inside-work-tree"]);
    return r.code === 0 && r.stdout.trim() === "true";
  } catch {
    return false;
  }
}

/**
 * Validate a project directory the user wants to operate on.
 * @returns {string} resolved absolute path
 * @throws if empty / missing / is the orchestrator's own dir
 */
export function assertSafeProjectDir(p) {
  if (!p || !String(p).trim()) {
    throw new Error("No project directory set. Pick a working directory first.");
  }
  const r = resolve(p);
  if (isOrchestratorDir(r)) {
    throw new Error(
      `Refusing to operate on the orchestrator's own directory (${ORCH_ROOT}). ` +
        "Pick a different project — pointing it at itself is how source gets overwritten."
    );
  }
  if (!existsSync(r)) {
    throw new Error(`Project directory does not exist: ${r}`);
  }
  return r;
}

function slugFor(p) {
  const base = p.split(sep).filter(Boolean).pop() || "project";
  return base.replace(/[^a-z0-9]+/gi, "-").toLowerCase().slice(0, 40) || "project";
}

/**
 * Prepare a SAFE working directory for the brain/router to run in, given a
 * target project. The brain can read the project's code through this dir, but
 * any writes it produces are confined here and discarded.
 *
 *  - git project → a dedicated worktree at .data/brain/<slug>/ (detached HEAD),
 *                  reset to clean base state before each call.
 *  - non-git     → a fresh temp copy of the project (node_modules/.git skipped).
 *
 * @returns {Promise<string>} absolute path the router should use as cwd
 */
export async function prepareBrainDir(projectDir) {
  const r = assertSafeProjectDir(projectDir);
  const slug = slugFor(r);
  await mkdir(BRAIN_DIR, { recursive: true });

  if (await isGitRepo(r)) {
    const wt = join(BRAIN_DIR, slug);
    if (!existsSync(wt)) {
      // detached worktree off the project's current HEAD
      const res = await run("git", ["-C", r, "worktree", "add", "--detach", "--force", wt]);
      if (res.code !== 0) {
        // worktree creation can fail (no commits, etc.) → fall back to a copy
        return copyToTemp(r);
      }
    }
    // discard anything the brain wrote on a previous turn
    await run("git", ["-C", wt, "reset", "--hard", "HEAD"]).catch(() => {});
    await run("git", ["-C", wt, "clean", "-fdx"]).catch(() => {});
    return wt;
  }

  return copyToTemp(r);
}

async function copyToTemp(src) {
  const tmp = await mkdtemp(join(tmpdir(), "ao-brain-"));
  await cp(src, tmp, {
    recursive: true,
    dereference: false,
    filter: (s) => !/[\\/]node_modules([\\/]|$)|[\\/]\.git([\\/]|$)/.test(s),
  });
  return tmp;
}

/** Clean up a brain dir when it is a throwaway temp copy (best-effort). */
export async function cleanupBrainDir(dir) {
  if (!dir) return;
  try {
    if (dir.startsWith(join(tmpdir(), "ao-brain-"))) await rm(dir, { recursive: true, force: true });
  } catch { /* best-effort */ }
}
