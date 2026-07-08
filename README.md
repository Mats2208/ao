# `ao` — agnostic agent orchestrator

A **brain/router** delegates real coding tasks to **external CLI agents** (`claude`, `codex`, `opencode`) — each in its own isolated git worktree — reviews the work, and merges or asks for changes. There's a native desktop app (Tauri) to watch it happen live.

This is **not** internal subagents. Each worker is a real, separate CLI process. The brain is also a real CLI process — and it's **agnostic**: you pick which agent acts as the brain, and which acts as the hands.

> Status: **working prototype, actively evolving.** See [Progress](#progress).

---

## Why

The goal is a system where you talk to one **brain** that can **read your project and reason about it**, then **split work and delegate** concrete tasks to worker agents. Each worker runs in isolation, you review the result, and the brain iterates with the worker via its persistent `session_id`. You stay in control the whole time — the brain suggests, you approve.

## What it does

- **Agnostic router + workers.** Choose any of `claude` / `opencode` / `codex` as the **brain** (the one you chat with), and any as the **worker** (the one that implements). They're swappable independently.
- **Tier routing (LLM classifier).** The brain sizes each task — `heavy` / `medium` / `small` — and routes it to a provider (`heavy → claude`, `medium → opencode`, `small → codex`, editable). Manual override always wins.
- **Isolation per task.** Every worker runs in a `git worktree` on its own `task/<id>` branch under `.data/worktrees/`. The base branch is never touched until an explicit merge.
- **Persistent sessions.** Each worker's `session_id` is stored, so review rounds continue the **same** conversation (`claude --resume`, `opencode --session`, `codex exec resume`).
- **Review loop.** Run a test command, diff the branch, then approve/merge, resume with feedback, or abort.
- **Live consoles (real PTY).** Click **Live console** to open a *real* terminal running the agent's interactive TUI (`claude`/`opencode`/`codex`) via `node-pty` + `xterm.js`. Native slash-commands (`/mcps`, `/skills`), model menus, and prompts work exactly as in a terminal. Closing the console kills the agent.
- **Managed worker consoles.** The native app streams each delegated worker's events in real time (text, tool calls, results, cost). You can inject a message into any console — tagged **HUMAN ACT** — that feeds back to the router.
- **Project isolation (safety).** The brain **reads** your project but **never writes** to it: it runs inside a dedicated brain-worktree whose writes are discarded every turn. The orchestrator refuses to operate on its own directory.

---

## Architecture

```
you  ──▶  ao app (Tauri/React)  ──HTTP+SSE──▶  ao serve (Node, zero-dep core)
                                                   │
                                    brain/router (any CLI, in a brain-worktree)
                                                   │ delegates
                                    worker (any CLI, in its own task worktree)
                                                   │
                                    review (tests + diff) → merge | resume | abort
```

- **`src/`** — the orchestrator core (Node; small, mostly built-in deps + `node-pty`/`ws` for real terminals):
  - `orchestrator.js` — `runTask` / `delegateOnce` / `resumeTask` / `merge` / `abort` / `review`
  - `providers/{claude,codex,opencode}.js` — one adapter per CLI; uniform `run()` signature
  - `routing.js` — tier→provider map + LLM classifier + `resolveProvider()`
  - `safety.js` — project isolation: `assertSafeProjectDir`, `prepareBrainDir` (brain-worktree)
  - `serve.mjs` — HTTP+SSE server + WebSocket the app talks to (`/chat`, `/run`, `/classify`, `/events/:id`, `/diff/:id`, `/routing`, WS `/pty` for real terminals, …)
  - `pty.js` — spawn a provider's interactive TUI in a real pseudo-terminal (for live consoles)
  - `worktree.js`, `state.js`, `review.js`, `sessions.js`, `paths.js`, `util/`
- **`app/`** — the native desktop app (Tauri + React + TypeScript + Vite). A thin client over `ao serve`.
- **`templates/`** — `AGENT_INSTRUCTIONS.md` (worker), `ROUTER_INSTRUCTIONS.md` (brain), `TASK.md`.
- **`cli.mjs`** — the `ao` CLI (`run`, `chat`, `classify`, `status`, `diff`, `merge`, `serve`, …).
- **`.data/`** — gitignored runtime state (state, worktrees, brain dirs, events, sandbox).

---

## Getting started

### Requirements
- Node.js ≥ 20, `git`
- At least one of `claude`, `opencode`, `codex` on `PATH` (and authenticated)
- For the native app: Rust + Tauri prerequisites (`pnpm`, `cargo`)

### Run the native app
```bash
# 1) backend (leave it running)
node cli.mjs serve

# 2) app window (another terminal)
cd app && pnpm install && pnpm tauri dev
```
Pick a **project directory** (any repo you want the agents to work on — never this project's own folder), then talk to the brain or delegate a task.

### Use the CLI only
```bash
# validate the whole loop on a sandbox repo (zero risk)
node cli.mjs selftest --cli claude

# size a task with the brain
node cli.mjs classify "migrate persistence from CoreData to SwiftData" --router opencode

# one-shot turn with the brain
node cli.mjs chat "plan how to add a CSV export feature" --router opencode

# delegate a real task with auto tier-routing + a test gate
node cli.mjs run T1 --repo /path/to/repo --auto --router opencode \
  --task-file ./TASK.md --test-cmd "npm test" --max-rounds 3 --budget-usd 2
```

### Commands
| Command | Description |
|---|---|
| `serve [--port 7331]` | HTTP+SSE server the app talks to |
| `selftest [--cli X]` | end-to-end validation on a throwaway sandbox repo |
| `run <id>` | full task loop (with `--test-cmd`: auto-resume + auto-merge) |
| `delegate <id>` | one worker round only |
| `resume <id> <feedback>` | continue the same worker session |
| `classify "task"` | ask the brain to size a task (heavy/medium/small) |
| `chat "msg" [--router X]` | one-shot turn with the brain |
| `status` / `diff` / `log` / `review` | inspect tasks |
| `merge <id>` / `abort <id>` | approve or discard |
| `sessions` / `transcript <id>` | list/read stored sessions |
| `providers` | list installed worker providers |

Provider resolution for `run`: `--cli` > `--tier` > `--auto` (brain classifies) > default (`medium`).

---

## Safety model

- **Brain can't write your project.** The router runs inside `prepareBrainDir()` — a git worktree (or temp copy for non-git) reset to a clean base before every turn. Writes land there and are discarded. Your real tree is never a writable CWD for the brain.
- **No self-operation.** `assertSafeProjectDir()` refuses the orchestrator's own directory — this is how, early on, a router once overwrote this app's own `App.tsx`. It cannot happen anymore.
- **Workers are isolated.** Each task gets its own worktree + branch; they can't clobber each other or the base. Merge is explicit.
- **Tool deny-lists.** Destructive ops (`rm -rf`, `git push`, `git reset --hard`, `sudo`, network fetches) are denied where the provider supports it.

---

## Progress

| Milestone | Status |
|---|---|
| **M1** Core engine — providers, worktrees, `session_id`, review loop, `ao serve` | ✅ done |
| **M2** Native Tauri app — live worker panel, delegate, merge/abort | ✅ done |
| **M3** Agnostic router — brain can be claude/opencode/codex; MAIN chat | ✅ done |
| **M4** Tier routing — LLM classifier, `tier→provider` map, override | ✅ done |
| **P0** Safety — project isolation (brain-worktree), self-dir block, required project dir | ✅ done |
| **UI** Light theme, multi-console grid, HUMAN ACT injection | ✅ done |
| **P1** Real PTY consoles — `node-pty` + `xterm.js` over WebSocket (native `/mcps`, `/skills`, model menu) | ✅ done |
| **P2** IDE workspace — project picker, file explorer, viewer/editor | ⏳ next |
| **P3** Auto-split brain — decompose a global task → propose subtasks → approve → delegate | planned |

---

## License

MIT.
