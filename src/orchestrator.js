// orchestrator.js — the brain's machinery for real tasks on any repo.
// Operations: runTask (full loop), delegateOnce, resumeTask, reviewTask,
// mergeTask, abortTask. State is persisted per task; the brain drives via the CLI.
import { getProvider } from "./providers/index.js";
import * as wt from "./worktree.js";
import * as st from "./state.js";
import { gatherReview, testFailureSnippet, runCommand } from "./review.js";
import { readFile, writeFile, appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { TEMPLATES_DIR, EVENTS_DIR, eventsPath } from "./paths.js";

/** Append one event (stamped) to the task's live event stream + forward to onEvent. */
function makeEmitter(taskId, round, onEvent) {
  return async (ev) => {
    const stamped = { ts: Date.now(), taskId, round: round ?? null, ...ev };
    try {
      await mkdir(EVENTS_DIR, { recursive: true });
      await appendFile(eventsPath(taskId), JSON.stringify(stamped) + "\n", "utf8");
    } catch { /* best-effort */ }
    if (onEvent) {
      try { onEvent(stamped); } catch {}
    }
  };
}

async function readInstructions() {
  try {
    return await readFile(join(TEMPLATES_DIR, "AGENT_INSTRUCTIONS.md"), "utf8");
  } catch {
    return "";
  }
}

/** Read task content from a file path or use inline text. */
async function resolveTaskContent({ taskFile, taskText }) {
  if (taskFile) return await readFile(taskFile, "utf8");
  if (taskText) return taskText;
  throw new Error("No task provided: pass --task-file <path> or --task \"<text>\".");
}

function reviewFeedbackText(round, review) {
  const lines = [];
  lines.push(`# REVIEW (round ${round}) — changes requested`);
  lines.push(
    review.tests.skipped
      ? "Tests: (no test command configured)"
      : `Tests: ${review.tests.ok ? "PASS" : "FAIL"} (exit ${review.tests.code})`
  );
  if (!review.tests.skipped && !review.tests.ok) {
    lines.push("Test output (tail):\n```\n" + testFailureSnippet(review.tests) + "\n```");
  }
  lines.push("Diff stat:\n" + (review.diffStat || "(no changes)"));
  lines.push("Changed files: " + (review.changedFiles.join(", ") || "(none)"));
  lines.push(
    "\nAddress the failures above (make the test command pass, stay in scope), then update RESULT.md."
  );
  return lines.join("\n");
}

/**
 * Full task loop on a real repo.
 * - With --test-cmd: auto-resumes on failure, auto-merges on pass (up to max_rounds).
 * - Without --test-cmd: runs ONE round then stops at status "review" for the brain.
 */
export async function runTask(opts) {
  const {
    taskId,
    repo,
    providerName = "claude",
    base,
    testCmd = "",
    model,
    maxTurns = 40,
    maxRounds = 3,
    budgetUsd = 2.0,
    taskFile,
    taskText,
    timeoutMs = 10 * 60 * 1000,
    onEvent,
  } = opts;

  const provider = getProvider(providerName);
  const resolvedBase = base || (await wt.defaultBranch(repo));
  const instructions = await readInstructions();
  const taskContent = await resolveTaskContent({ taskFile, taskText });

  const state = st.initialState({
    id: taskId,
    title: taskContent.split("\n").find((l) => l.trim().startsWith("#"))?.trim() || taskId,
    repo,
    base: resolvedBase,
    provider: providerName,
    model,
    testCmd,
    maxRounds,
    budgetUsd,
    maxTurns,
  });
  state.status = "running";
  await st.save(taskId, state);

  const worktree = await wt.create(repo, taskId, resolvedBase);
  state.worktree = worktree;
  await writeFile(join(worktree, "AGENT_INSTRUCTIONS.md"), instructions);
  await writeFile(join(worktree, "TASK.md"), taskContent);
  await st.update(taskId, { worktree });

  await st.appendEvent(taskId, { event: "task_start", base: resolvedBase, testCmd });
  const emit0 = makeEmitter(taskId, 0, onEvent);
  emit0({ type: "status", status: "task_start", repo, base: resolvedBase, cli: providerName });
  return _loop(taskId, provider, { instructions, taskContent, maxTurns, maxRounds, timeoutMs, autoMergeOnPass: !!testCmd, onEvent });
}

/** One delegate round only (no review loop). Useful for fire-and-track. */
export async function delegateOnce(opts) {
  const created = await runTask({ ...opts, testCmd: "", maxRounds: 1 });
  return created;
}

/** Resume an existing task's session with feedback; commit + review. */
export async function resumeTask({ taskId, feedback, timeoutMs = 10 * 60 * 1000, autoMergeOnPass = false, onEvent }) {
  const state = await st.load(taskId);
  if (!state) throw new Error(`No such task: ${taskId}`);
  if (!state.session_id) throw new Error(`Task ${taskId} has no session_id to resume.`);
  const provider = getProvider(state.provider);
  const instructions = await readInstructions();
  const worktree = state.worktree;
  const round = (state.round || 0) + 1;
  const emit = makeEmitter(taskId, round, onEvent);

  await st.appendEvent(taskId, { event: "round_start", round, via: "resume" });
  emit({ type: "status", status: "round_start", round, via: "resume" });
  const out = await provider.run({
    prompt: `${instructions}\n\n---\n\n# FEEDBACK\n${feedback}`,
    cwd: worktree,
    sessionId: state.session_id,
    model: state.model || undefined,
    sandbox: "workspace-write",
    maxTurns: state.max_turns || 40,
    timeoutMs,
    onEvent: (ev) => emit(ev),
  });
  if (out.costUsd) await st.addCost(taskId, out.costUsd);
  await st.appendEvent(taskId, { event: "worker_done", round, isError: out.isError, cost: out.costUsd });
  emit({ type: "status", status: "worker_done", round, isError: out.isError, cost: out.costUsd });

  await wt.commitIfChanges(worktree, `worker round ${round} (resume)`);
  const review = await gatherReview(worktree, state.base, state.test_cmd);
  // Without a test gate (skipped), we never auto-approve — the brain decides.
  const status = review.tests.skipped ? "review" : review.tests.ok ? "approved" : "review";
  await st.update(taskId, { round, review: { ...review, round }, status });
  await st.appendEvent(taskId, { event: "review", round, tests_ok: review.tests.ok });
  emit({ type: "status", status, round, testsOk: review.tests.ok });

  if (autoMergeOnPass && review.tests.ok && !review.tests.skipped) {
    await mergeTask({ taskId });
    emit({ type: "status", status: "merged" });
  }
  return { taskId, round, sessionId: out.sessionId, review, status };
}

/** Internal: the delegate→review→(resume) loop. */
async function _loop(taskId, provider, { instructions, taskContent, maxTurns, maxRounds, timeoutMs, autoMergeOnPass, onEvent }) {
  const state0 = await st.load(taskId);
  let sessionId = null;
  let lastSnippet = "";
  let lastReview = null;
  let approved = false;

  for (let round = 1; round <= maxRounds && !approved; round++) {
    const emit = makeEmitter(taskId, round, onEvent);
    await st.appendEvent(taskId, { event: "round_start", round });
    emit({ type: "status", status: "round_start", round });
    const prompt =
      round === 1
        ? `${instructions}\n\n---\n\n# TASK\n${taskContent}`
        : `${instructions}\n\n---\n\n${reviewFeedbackText(round, lastReview)}`;

    const out = await provider.run({
      prompt,
      cwd: state0.worktree,
      sessionId,
      model: state0.model || undefined,
      sandbox: "workspace-write",
      maxTurns,
      timeoutMs,
      onEvent: (ev) => emit(ev),
    });
    sessionId = out.sessionId;
    await st.update(taskId, { session_id: sessionId });
    if (out.costUsd) await st.addCost(taskId, out.costUsd);
    await st.appendEvent(taskId, { event: "worker_done", round, isError: out.isError, cost: out.costUsd, resultHead: (out.result || "").slice(0, 240) });
    emit({ type: "status", status: "worker_done", round, isError: out.isError, cost: out.costUsd });

    // budget guard
    const cur = await st.load(taskId);
    if (cur.spent_usd > cur.budget_usd) {
      await st.update(taskId, { status: "blocked" });
      await st.appendEvent(taskId, { event: "blocked", reason: "budget exceeded" });
      emit({ type: "status", status: "blocked", reason: "budget exceeded" });
      return { taskId, status: "blocked", sessionId, round };
    }

    await wt.commitIfChanges(state0.worktree, `worker round ${round}`);

    const review = await gatherReview(state0.worktree, state0.base, state0.test_cmd);
    lastReview = review;
    await st.update(taskId, { round, review: { ...review, round } });
    await st.appendEvent(taskId, { event: "review", round, tests_ok: review.tests.ok });

    if (review.tests.skipped) {
      // No test gate → stop after this round and hand off to the brain.
      await st.update(taskId, { status: "review" });
      emit({ type: "status", status: "review", round, testsOk: false, skipped: true });
      return { taskId, status: "review", sessionId, round };
    }
    if (review.tests.ok) {
      approved = true;
      emit({ type: "status", status: "approved", round });
      break;
    }
    emit({ type: "status", status: "changes_requested", round });
    lastSnippet = testFailureSnippet(review.tests);
  }

  if (approved && autoMergeOnPass) {
    await mergeTask({ taskId });
    const e = makeEmitter(taskId, null, onEvent);
    e({ type: "status", status: "merged" });
    return { taskId, status: "merged", sessionId };
  }
  if (approved) {
    await st.update(taskId, { status: "approved" });
    return { taskId, status: "approved", sessionId };
  }
  await st.update(taskId, { status: "blocked" });
  await st.appendEvent(taskId, { event: "blocked", reason: "max rounds exceeded" });
  const e = makeEmitter(taskId, null, onEvent);
  e({ type: "status", status: "blocked", reason: "max rounds exceeded" });
  return { taskId, status: "blocked", sessionId };
}

/** Merge a task's branch into base (approval). */
export async function mergeTask({ taskId }) {
  const state = await st.load(taskId);
  if (!state) throw new Error(`No such task: ${taskId}`);
  await wt.merge(state.repo, taskId, state.base);
  await st.update(taskId, { status: "merged" });
  await st.appendEvent(taskId, { event: "merged" });
  return { taskId, status: "merged" };
}

/** Abort: drop the worktree + branch, mark aborted. */
export async function abortTask({ taskId }) {
  const state = await st.load(taskId);
  if (!state) throw new Error(`No such task: ${taskId}`);
  try {
    await wt.remove(state.repo, taskId);
  } catch (e) {
    // worktree may already be gone; ignore
  }
  await st.update(taskId, { status: "aborted" });
  await st.appendEvent(taskId, { event: "aborted" });
  return { taskId, status: "aborted" };
}

/** Gather + return the current review inputs for a task (no LLM). */
export async function reviewTask({ taskId }) {
  const state = await st.load(taskId);
  if (!state) throw new Error(`No such task: ${taskId}`);
  const review = await gatherReview(state.worktree, state.base, state.test_cmd);
  return { taskId, ...review };
}
