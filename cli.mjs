#!/usr/bin/env node
// cli.mjs — `ao` entry point. The brain (this Claude session, or a human, or a
// cron) drives workers through these subcommands.
import { runSelftest } from "./src/selftest.js";
import { listProviders, getProvider } from "./src/providers/index.js";
import { classifyTask, loadTierMap } from "./src/routing.js";
import * as orch from "./src/orchestrator.js";
import * as st from "./src/state.js";
import * as wt from "./src/worktree.js";
import * as sessions from "./src/sessions.js";
import { createAoServer } from "./src/serve.mjs";
import { run } from "./src/util/spawn.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { TEMPLATES_DIR } from "./src/paths.js";

async function readRouterInstructions() {
  try {
    return await readFile(join(TEMPLATES_DIR, "ROUTER_INSTRUCTIONS.md"), "utf8");
  } catch {
    return "";
  }
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) flags[key] = true;
      else {
        flags[key] = next;
        i++;
      }
    } else positional.push(a);
  }
  return { positional, flags };
}

const num = (v, d) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};
const short = (s, n = 8) => (s ? s.slice(0, n) : "-");

async function gitLog(worktree, n = 8) {
  const r = await run("git", ["-C", worktree, "log", `-${n}`, "--oneline", "--no-decorate"]);
  return r.stdout.trim();
}

function printStatusRow(s) {
  const review = s.review ? (s.review.tests?.skipped ? "-" : s.review.tests?.ok ? "PASS" : "FAIL") : "-";
  console.log(
    [
      s.id.padEnd(14),
      (s.status || "").padEnd(16),
      (s.provider || "").padEnd(9),
      `${s.round || 0}/${s.max_rounds || 0}`.padEnd(6),
      `$${(s.spent_usd ?? 0).toFixed(2)}/${s.budget_usd}`.padEnd(12),
      `tests:${review}`.padEnd(12),
      `sid:${short(s.session_id)}`,
    ].join(" ")
  );
}

const HELP = `ao — agent orchestrator (delegate real tasks to claude/codex/opencode)

Workers run in isolated git worktrees; nothing touches the target repo's base
branch until an explicit merge. Sessions persist by session_id.

Commands:
  ao selftest [--cli claude|codex|opencode]   validate the whole loop on a sandbox repo
  ao run <id> --repo <path> --cli <x> --task-file <TASK.md> [--test-cmd "..."]
           [--base B] [--model M] [--max-turns N] [--max-rounds N] [--budget-usd N]
           [--task "inline text"] [--worker X | --tier heavy|medium|small | --auto --router X]
           With --test-cmd: auto-resumes on failure, auto-merges on pass.
           Without: runs one round, then stops at "review" for the brain.
           Provider resolution: --cli/--worker > --tier > --auto (LLM classify) > default(medium).
  ao delegate <id> ...          one worker round only (alias: run without test-cmd)
  ao classify "task" [--router X]   ask the router LLM to size a task (heavy|medium|small)
  ao chat "message" [--router X] [--session ID]   one-shot turn with the brain (agnostic)
  ao resume <id> <feedback...>  send feedback to the same worker session
  ao review <id>                run tests + show diff stat for a task
  ao diff <id>                  full diff base..HEAD
  ao log <id>                   git log of the task branch
  ao status [id]                list tasks (or show one in detail)
  ao merge <id>                 approve + merge task branch into base
  ao abort <id>                 drop worktree + branch, mark aborted
  ao sessions                   list ALL sessions for this project (incl. hidden headless workers)
  ao transcript <session-id>    print a worker's full conversation log (read from disk)
  ao serve [--port 7331]        start the HTTP+SSE server the native app talks to
  ao providers                  list installed worker providers
  ao help                       this message`;

async function main() {
  const [, , subcommand, ...rest] = process.argv;
  const { positional, flags } = parseArgs(rest);

  switch (subcommand) {
    case "selftest": {
      const res = await runSelftest({
        providerName: flags.cli || "claude",
        model: flags.model,
        maxTurns: num(flags["max-turns"], 30),
        maxRounds: num(flags["max-rounds"], 2),
      });
      console.log("\n=== SELFTEST ===\n" + JSON.stringify(res, null, 2));
      process.exit(res.pass && res.mergedTestsOk ? 0 : 1);
    }

    case "providers":
      console.log(listProviders().join("\n"));
      break;

    case "classify": {
      const task = positional.join(" ");
      if (!task) return void (console.error("usage: ao classify \"task\" [--router claude|opencode|codex]"), process.exit(2));
      const routerName = flags.router || "claude";
      const c = await classifyTask({ task, routerName, model: flags.model });
      const map = await loadTierMap();
      console.log(JSON.stringify({ ...c, provider: map[c.tier] }, null, 2));
      break;
    }

    case "chat": {
      const message = positional.join(" ");
      if (!message) return void (console.error("usage: ao chat \"message\" [--router claude|opencode|codex] [--session ID]"), process.exit(2));
      const routerName = flags.router || "claude";
      const provider = getProvider(routerName);
      const instructions = await readRouterInstructions();
      const prompt = instructions ? `${instructions}\n\n---\n\n# USER\n${message}` : message;
      let cost = 0;
      const out = await provider.run({
        prompt,
        cwd: process.cwd(),
        sessionId: flags.session,
        model: flags.model,
        sandbox: "readonly",
        maxTurns: num(flags["max-turns"], 60),
        timeoutMs: 12 * 60 * 1000,
        onEvent: (ev) => {
          if (ev.type === "text" && ev.text) process.stdout.write(ev.text);
          else if (ev.type === "result" && typeof ev.cost === "number") cost = ev.cost;
        },
      });
      console.log("");
      console.log(`[router=${routerName} session=${out.sessionId} cost=$${(cost || 0).toFixed(4)} ${out.isError ? "ERROR" : "ok"}]`);
      break;
    }

    case "serve": {
      const port = num(flags.port, 7331);
      createAoServer({ port });
      break;
    }

    case "sessions": {
      // List every session Claude stored for the current project — including
      // headless worker sessions that the native `claude --resume` picker hides.
      const rows = await sessions.listSessions(process.cwd());
      if (!rows.length) return void console.log("(no sessions found for this project)");
      console.log("session-id                             when                 kind        turns  size  first message");
      for (const r of rows) {
        const kind = r.headless ? "WORKER-hl" : "interactive";
        console.log(`${r.id}  ${r.mtime}  ${kind}  ${String(r.turns).padStart(5)}  ${String(r.kb).padStart(4)}k  ${r.firstUser}`);
      }
      break;
    }

    case "transcript": {
      const id = positional[0];
      if (!id) return void (console.error("usage: ao transcript <session-id>"), process.exit(2));
      const text = await sessions.readTranscript(id);
      if (text == null) return void console.error(`no transcript found for ${id}`);
      console.log(text);
      break;
    }

    case "run":
    case "delegate": {
      const id = positional[0];
      if (!id) return void (console.error("usage: ao run <id> --repo ... --task-file ..."), process.exit(2));
      const fn = subcommand === "delegate" ? orch.delegateOnce : orch.runTask;
      const res = await fn({
        taskId: id,
        repo: flags.repo || process.cwd(),
        providerName: flags.cli || "claude",
        base: flags.base,
        testCmd: subcommand === "delegate" ? "" : flags["test-cmd"] || "",
        model: flags.model,
        maxTurns: num(flags["max-turns"], 40),
        maxRounds: num(flags["max-rounds"], 3),
        budgetUsd: num(flags["budget-usd"], 2.0),
        taskFile: flags["task-file"],
        taskText: flags.task,
      });
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "resume": {
      const id = positional[0];
      const feedback = positional.slice(1).join(" ");
      if (!id || !feedback) return void (console.error("usage: ao resume <id> <feedback>"), process.exit(2));
      const res = await orch.resumeTask({
        taskId: id,
        feedback,
        autoMergeOnPass: flags["auto-merge"] === true || flags["auto-merge"] === "true",
      });
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "review": {
      const id = positional[0];
      const r = await orch.reviewTask({ taskId: id });
      console.log(`# review ${id}\ntests: ${r.tests.skipped ? "(none)" : r.tests.ok ? "PASS" : "FAIL"} (exit ${r.tests.code})`);
      console.log("changed files:", r.changedFiles.join(", ") || "(none)");
      console.log("diff stat:\n" + (r.diffStat || "(no changes)"));
      if (!r.tests.skipped && !r.tests.ok) console.log("\ntest output (tail):\n" + r.tests.stderr.slice(-1200));
      break;
    }

    case "diff": {
      const s = await st.load(positional[0]);
      if (!s) return void console.error("no such task");
      console.log(await wt.diff(s.worktree, s.base));
      break;
    }

    case "log": {
      const s = await st.load(positional[0]);
      if (!s) return void console.error("no such task");
      console.log(await gitLog(s.worktree));
      break;
    }

    case "status": {
      if (positional[0]) {
        const s = await st.load(positional[0]);
        if (!s) return void console.error("no such task");
        console.log(JSON.stringify(s, null, 2));
      } else {
        const ids = await st.list();
        if (!ids.length) return void console.log("(no tasks yet)");
        console.log("id             status          provider  round spent/budget tests        session");
        for (const id of ids) printStatusRow(await st.load(id));
      }
      break;
    }

    case "merge": {
      console.log(JSON.stringify(await orch.mergeTask({ taskId: positional[0] }), null, 2));
      break;
    }

    case "abort": {
      console.log(JSON.stringify(await orch.abortTask({ taskId: positional[0] }), null, 2));
      break;
    }

    case undefined:
    case "help":
      console.log(HELP);
      break;

    default:
      console.error(`Unknown command: ${subcommand}\n\n${HELP}`);
      process.exit(2);
  }
}

main().catch((e) => {
  console.error("fatal:", e?.stack || e);
  process.exit(1);
});
