// paths.js — resolve all orchestrator data locations relative to the project root.
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url)); // .../src
export const ORCH_ROOT = resolve(HERE, "..");
export const DATA_DIR = join(ORCH_ROOT, ".data");
export const STATE_DIR = join(DATA_DIR, "state");
export const WORKTREES_DIR = join(DATA_DIR, "worktrees");
export const SANDBOX_DIR = join(DATA_DIR, "sandbox");
export const EVENTS_DIR = join(DATA_DIR, "events");
export const TEMPLATES_DIR = join(ORCH_ROOT, "templates");
export const ROUTING_CONFIG_PATH = join(DATA_DIR, "routing.json");

export const worktreePath = (taskId) => join(WORKTREES_DIR, taskId);
export const statePath = (taskId) => join(STATE_DIR, `${taskId}.json`);
export const eventsPath = (taskId) => join(EVENTS_DIR, `${taskId}.jsonl`);
