// selftest.js — end-to-end validation of the orchestrator on a throwaway sandbox.
// Proves: worktree isolation → delegate (provider) → commit → review (tests) →
// resume if needed → merge → verify merged code passes. No real repo is touched.
import { createSandbox, SANDBOX_TEST_CMD } from "./sandbox.js";
import { getProvider } from "./providers/index.js";
import * as wt from "./worktree.js";
import * as st from "./state.js";
import { gatherReview, testFailureSnippet, runCommand } from "./review.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TEMPLATES_DIR } from "./paths.js";

const TASK_OBJECTIVE = `
Implement a small module and its test, then verify it works.

1. Create \`src/add.js\` exporting: \`export function add(a, b) { return a + b; }\`
2. Create \`src/add.test.js\` using node's built-in test runner:
   \`\`\`js
   import { test } from "node:test";
   import assert from "node:assert/strict";
   import { add } from "./add.js";
   test("add works", () => assert.equal(add(2, 3), 5));
   \`\`\`
3. Run \`node --test\` from the worktree root and confirm the test passes.
4. Write \`RESULT.md\` per AGENT_INSTRUCTIONS.md.
`;

/**
 * @param {{ providerName?: string, model?: string, maxTurns?: number, maxRounds?: number }} opts
 * @returns {Promise<{pass:boolean, provider:string, taskId:string, repo:string, sessionId:string|null, rounds:number, mergedTestsOk:boolean, error?:string}>}
 */
export async function runSelftest({
  providerName = "claude",
  model,
  maxTurns = 30,
  maxRounds = 2,
} = {}) {
  const provider = getProvider(providerName);
  const sandboxName = `selftest-${providerName}-${Date.now()}`;
  const repo = await createSandbox(sandboxName);
  const base = await wt.defaultBranch(repo);
  const taskId = `SELF-${providerName.toUpperCase()}`;

  const state = st.initialState({
    id: taskId,
    title: "selftest: add(a,b)+test",
    repo,
    base,
    provider: providerName,
    model,
    testCmd: SANDBOX_TEST_CMD,
    maxRounds,
    budgetUsd: 3,
    maxTurns,
  });
  state.status = "running";
  await st.save(taskId, state);

  const instructions = await readFile(join(TEMPLATES_DIR, "AGENT_INSTRUCTIONS.md"), "utf8");
  const worktree = await wt.create(repo, taskId, base);
  await writeFile(join(worktree, "AGENT_INSTRUCTIONS.md"), instructions);
  await writeFile(join(worktree, "TASK.md"), `# ${taskId} — selftest\n\n## Objective\n${TASK_OBJECTIVE}`);
  await st.update(taskId, { worktree });

  let sessionId = null;
  let approved = false;
  let lastSnippet = "";
  let rounds = 0;

  for (let round = 1; round <= maxRounds && !approved; round++) {
    rounds = round;
    await st.appendEvent(taskId, { event: "round_start", round });
    const prompt =
      round === 1
        ? `${instructions}\n\n---\n\n# TASK\n${TASK_OBJECTIVE}`
        : `${instructions}\n\n---\n\n# REVIEW (round ${round}) — changes requested\nThe previous attempt did not pass \`node --test\`. Test output:\n\n\`\`\`\n${lastSnippet}\n\`\`\`\n\nFix it so the test passes, then update RESULT.md.`;

    let out;
    try {
      out = await provider.run({
        prompt,
        cwd: worktree,
        sessionId,
        model,
        sandbox: "workspace-write",
        maxTurns,
        timeoutMs: 8 * 60 * 1000,
      });
    } catch (e) {
      await st.update(taskId, { status: "blocked" });
      await st.appendEvent(taskId, { event: "worker_error", round, error: String(e.message) });
      await wt.remove(repo, taskId);
      return { pass: false, provider: providerName, taskId, repo, sessionId, rounds, mergedTestsOk: false, error: String(e.message) };
    }

    sessionId = out.sessionId;
    await st.update(taskId, { session_id: sessionId });
    if (out.costUsd) await st.addCost(taskId, out.costUsd);
    await st.appendEvent(taskId, {
      event: "worker_done",
      round,
      isError: out.isError,
      cost: out.costUsd,
      resultHead: (out.result || "").slice(0, 240),
    });

    await wt.commitIfChanges(worktree, `worker round ${round}`);

    const review = await gatherReview(worktree, base, SANDBOX_TEST_CMD);
    await st.update(taskId, {
      round,
      review: { tests: review.tests, diffStat: review.diffStat, changedFiles: review.changedFiles, round },
    });
    await st.appendEvent(taskId, { event: "review", round, tests_ok: review.tests.ok });

    if (review.tests.ok) {
      approved = true;
      break;
    }
    lastSnippet = testFailureSnippet(review.tests);
  }

  let result;
  if (approved) {
    await wt.merge(repo, taskId, base);
    await st.update(taskId, { status: "merged" });
    await st.appendEvent(taskId, { event: "merged" });
    // Strong assertion: run tests on the MERGED base repo.
    const verify = await runCommand(repo, SANDBOX_TEST_CMD);
    result = {
      pass: true,
      provider: providerName,
      taskId,
      repo,
      sessionId,
      rounds,
      mergedTestsOk: verify.ok,
      error: verify.ok ? undefined : "merged but tests failed on base: " + testFailureSnippet(verify),
    };
  } else {
    await st.update(taskId, { status: "blocked" });
    await st.appendEvent(taskId, { event: "blocked" });
    result = { pass: false, provider: providerName, taskId, repo, sessionId, rounds, mergedTestsOk: false, error: "tests did not pass within max rounds" };
  }

  await wt.remove(repo, taskId);
  return result;
}
