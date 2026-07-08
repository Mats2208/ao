// state.js — per-task state in .data/state/<id>.json.
// This JSON is the orchestrator's source of truth (the filesystem + git is the
// work's source of truth; this tracks progress, session_id, cost, verdicts).
import { mkdir, readFile, writeFile, readdir } from "node:fs/promises";
import { statePath, STATE_DIR } from "./paths.js";

const nowIso = () => new Date().toISOString();

/** Create a fresh state object for a task. */
export function initialState({
  id,
  title = "",
  repo,
  base,
  provider,
  model,
  testCmd = "",
  maxRounds = 3,
  budgetUsd = 2.0,
  maxTurns = 40,
}) {
  return {
    id,
    title,
    status: "pending",
    repo,
    base,
    branch: `task/${id}`,
    worktree: null,
    provider,
    model: model || null,
    session_id: null,
    round: 0,
    max_rounds: maxRounds,
    budget_usd: budgetUsd,
    spent_usd: 0,
    test_cmd: testCmd,
    max_turns: maxTurns,
    review: null,
    created_at: nowIso(),
    history: [],
  };
}

export async function load(taskId) {
  try {
    const raw = await readFile(statePath(taskId), "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function save(taskId, obj) {
  await mkdir(STATE_DIR, { recursive: true });
  obj.updated_at = nowIso();
  await writeFile(statePath(taskId), JSON.stringify(obj, null, 2) + "\n", "utf8");
  return obj;
}

/** Shallow-merge a patch into the stored state. */
export async function update(taskId, patch) {
  const cur = (await load(taskId)) ?? {};
  const next = { ...cur, ...patch };
  await save(taskId, next);
  return next;
}

/** Append a history event ({at, event, ...extra}). */
export async function appendEvent(taskId, event) {
  const cur = (await load(taskId)) ?? { history: [] };
  cur.history = cur.history || [];
  cur.history.push({ at: nowIso(), ...event });
  await save(taskId, cur);
  return cur;
}

/** Add cost spent (accumulates across rounds). Returns new spent_usd. */
export async function addCost(taskId, amount) {
  if (!amount || !Number.isFinite(amount)) return (await load(taskId))?.spent_usd ?? 0;
  const cur = (await load(taskId)) ?? { spent_usd: 0 };
  cur.spent_usd = Number(((cur.spent_usd ?? 0) + amount).toFixed(6));
  await save(taskId, cur);
  return cur.spent_usd;
}

/** List all task ids (filenames without .json). */
export async function list() {
  try {
    const files = await readdir(STATE_DIR);
    return files.filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, ""));
  } catch {
    return [];
  }
}
