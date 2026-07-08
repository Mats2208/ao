// review.js — run a test command in a worktree and gather review inputs.
import { run } from "./util/spawn.js";
import { diffStat, changedFiles } from "./worktree.js";

/**
 * Run a simple command (whitespace-split) in cwd. Good enough for `node --test`,
 * `npm test`, `pytest`. Not a full shell — keep test-cmds simple.
 * @returns {Promise<{ok:boolean, code:number, stdout:string, stderr:string, skipped:boolean}>}
 */
export async function runCommand(cwd, cmd, timeoutMs = 5 * 60 * 1000) {
  if (!cmd || !cmd.trim()) return { ok: true, code: 0, stdout: "", stderr: "", skipped: true };
  const args = cmd.trim().split(/\s+/);
  const bin = args.shift();
  let res;
  try {
    res = await run(bin, args, { cwd, timeoutMs });
  } catch (e) {
    return { ok: false, code: -1, stdout: e.stdout ?? "", stderr: e.stderr ?? String(e.message), skipped: false };
  }
  return { ok: res.code === 0, code: res.code, stdout: res.stdout, stderr: res.stderr, skipped: false };
}

/** Gather everything a reviewer needs: test result + diff summary. */
export async function gatherReview(worktree, base, testCmd) {
  const tests = await runCommand(worktree, testCmd);
  const stat = await diffStat(worktree, base);
  const files = await changedFiles(worktree, base);
  return { tests, diffStat: stat, changedFiles: files };
}

/** Tail of test stderr/stdout for compact feedback to the worker. */
export function testFailureSnippet(tests, max = 1500) {
  const s = (tests.stderr || tests.stdout || "").trim();
  if (!s) return "(no output)";
  return s.length > max ? s.slice(-max) : s;
}
