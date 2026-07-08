// serve.mjs — HTTP + SSE server for the orchestrator. Zero dependencies.
// The Tauri app (or any browser/curl) talks to this over localhost.
//   GET  /health
//   GET  /tasks                 list task states
//   GET  /sessions              list Claude sessions for this project
//   GET  /transcript/:id        readable transcript of a session
//   POST /run                   start a task (body: {taskId,repo,cli|worker|tier|auto,router,task|taskFile,...})
//   POST /classify              {task,router} → {tier,provider,reasoning} (LLM tier classifier)
//   GET  /routing   PUT /routing   tier→provider map
//   GET  /diff/:id              diff of a task's branch
//   POST /resume                {taskId,feedback}
//   POST /merge/:id   /abort/:id
//   GET  /events/:id            SSE: live event stream of a task (tails .data/events/<id>.jsonl)
//   POST /chat                  SSE: MAIN chat with the ROUTER (body: {message,sessionId?,router}) — agnostic
import { createServer } from "node:http";
import { readFile, stat, appendFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import * as orch from "./orchestrator.js";
import * as st from "./state.js";
import * as sessions from "./sessions.js";
import * as wt from "./worktree.js";
import { getProvider } from "./providers/index.js";
import { classifyTask, resolveProvider, loadTierMap, saveTierMap } from "./routing.js";
import { prepareBrainDir, assertSafeProjectDir } from "./safety.js";
import { spawnAgentPty } from "./pty.js";
import { eventsPath, TEMPLATES_DIR, EVENTS_DIR } from "./paths.js";

async function readRouterInstructions() {
  try {
    return await readFile(join(TEMPLATES_DIR, "ROUTER_INSTRUCTIONS.md"), "utf8");
  } catch {
    return "";
  }
}

/** Append a raw event line to a task's live stream (used for HUMAN_ACT markers). */
async function appendTaskEvent(taskId, ev) {
  try {
    await mkdir(EVENTS_DIR, { recursive: true });
    await appendFile(eventsPath(taskId), JSON.stringify({ ts: Date.now(), ...ev }) + "\n", "utf8");
  } catch { /* best-effort */ }
}

const JSON_TYPE = { "Content-Type": "application/json" };
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Allow-Methods": "GET,POST,OPTIONS" };

const send = (res, code, body, headers = {}) => {
  res.writeHead(code, { ...CORS, ...headers });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};

const readBody = (req) =>
  new Promise((resolve) => {
    let s = "";
    req.on("data", (d) => (s += d));
    req.on("end", () => {
      try { resolve(s ? JSON.parse(s) : {}); } catch { resolve({}); }
    });
  });

// SSE helpers ---------------------------------------------------------------
function startSSE(res) {
  res.writeHead(200, { ...CORS, "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  res.write(": connected\n\n");
  const ka = setInterval(() => { try { res.write(": keepalive\n\n"); } catch {} }, 15000);
  res.on("close", () => clearInterval(ka));
  return (obj) => { try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch {} };
}

/** Tail a task's event file and push new lines over SSE. */
function streamTaskEvents(res, taskId) {
  const push = startSSE(res);
  const file = eventsPath(taskId);
  let offset = 0;
  let leftover = "";
  const tick = async () => {
    try {
      const sz = (await stat(file)).size;
      if (sz <= offset) return;
      const fd = await readFile(file, { encoding: "utf8", flag: "r" });
      // readFile whole file but only process the new slice from offset
      const chunk = fd.slice(offset);
      offset = sz;
      leftover += chunk;
      const lines = leftover.split("\n");
      leftover = lines.pop(); // keep partial last line
      for (const l of lines) if (l.trim()) push(JSON.parse(l));
    } catch { /* file may not exist yet */ }
  };
  tick();
  const iv = setInterval(tick, 250);
  res.on("close", () => clearInterval(iv));
}

// MAIN chat -----------------------------------------------------------------
// Per user message: run the chosen ROUTER provider headless against a SAFE view
// of the project (a brain-worktree whose writes are discarded). The router can
// READ the project but can never mutate it. Router is agnostic: claude|opencode|codex.
async function handleChat(req, res) {
  const body = await readBody(req);
  const { message, sessionId, router = "claude", model, projectDir } = body;
  if (!message) return send(res, 400, { error: "message required" });
  if (!projectDir || !String(projectDir).trim()) {
    return send(res, 400, { error: "projectDir required — the brain reads from your project." });
  }
  const provider = getProvider(router);
  const instructions = await readRouterInstructions();
  const prompt = instructions ? `${instructions}\n\n---\n\n# USER\n${message}` : message;
  const push = startSSE(res);
  push({ type: "status", status: "main_start", router });
  // Resolve a SAFE cwd: a brain-worktree (git) or a temp copy (non-git).
  // This is what actually prevents the router from overwriting the real project.
  let brainCwd;
  try {
    brainCwd = await prepareBrainDir(projectDir);
  } catch (e) {
    push({ type: "error", error: String(e.message) });
    push({ type: "main_done", isError: true });
    return res.end();
  }
  try {
    const out = await provider.run({
      prompt,
      cwd: brainCwd,
      sessionId,
      model,
      sandbox: "readonly",
      maxTurns: 60,
      timeoutMs: 12 * 60 * 1000,
      onEvent: (ev) => push(ev),
    });
    push({ type: "main_done", sessionId: out.sessionId, cost: out.costUsd, isError: out.isError, result: (out.result || "").slice(0, 500) });
  } catch (e) {
    push({ type: "error", error: String(e.message) });
  }
  res.end();
}

// PTY (real terminal) -------------------------------------------------------
// A live console = a real interactive agent TUI attached to a pseudo-terminal.
// Protocol (unambiguous via message type):
//   client→server : TEXT JSON  {type:"input"|"resize"|"kill", ...}
//   server→client : PTY output = BINARY frames; control (ready/exit/error) = TEXT JSON
function handlePty(ws, { provider, cwd, model }) {
  let safeCwd;
  try {
    safeCwd = assertSafeProjectDir(cwd);
  } catch (e) {
    ws.send(JSON.stringify({ type: "error", error: String(e.message) }));
    ws.close();
    return;
  }
  let pty;
  try {
    pty = spawnAgentPty({ provider, cwd: safeCwd, model });
  } catch (e) {
    ws.send(JSON.stringify({ type: "error", error: `failed to spawn ${provider}: ${e.message}` }));
    ws.close();
    return;
  }
  ws.send(JSON.stringify({ type: "pty_ready", provider, pid: pty.pid, cwd: safeCwd }));

  // PTY → client (binary frames so terminal escapes pass through untouched)
  pty.onData((d) => { try { ws.send(Buffer.from(d, "utf8")); } catch {} });
  pty.onExit(({ exitCode }) => {
    try { ws.send(JSON.stringify({ type: "exit", code: exitCode })); } catch {}
    try { ws.close(); } catch {}
  });

  // client → PTY (always JSON control; raw keystrokes via {type:"input"})
  ws.on("message", (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (msg.type === "input" && typeof msg.data === "string") pty.write(msg.data);
    else if (msg.type === "resize" && msg.cols && msg.rows) {
      try { pty.resize(msg.cols, msg.rows); } catch {}
    } else if (msg.type === "kill") {
      try { pty.kill(); } catch {}
    }
  });

  // if the browser tab/window closes, tear down the PTY so no agent is orphaned
  ws.on("close", () => { try { pty.kill(); } catch {} });
  ws.on("error", () => { try { pty.kill(); } catch {} });
}

// Router --------------------------------------------------------------------
export function createAoServer({ port = 7331 } = {}) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;
    const m = req.method;

    if (m === "OPTIONS") return send(res, 204, "");

    if (path === "/health" && m === "GET") return send(res, 200, { ok: true });

    if (path === "/tasks" && m === "GET") {
      const ids = await st.list();
      const tasks = await Promise.all(ids.map((id) => st.load(id)));
      return send(res, 200, tasks);
    }

    if (path === "/sessions" && m === "GET")
      return send(res, 200, await sessions.listSessions(process.cwd()));

    if (path.startsWith("/transcript/") && m === "GET") {
      const id = path.split("/")[2];
      const text = await sessions.readTranscript(id);
      return text == null ? send(res, 404, { error: "not found" }) : send(res, 200, { text });
    }

    if (path === "/run" && m === "POST") {
      const b = await readBody(req);
      const {
        taskId = `T${Date.now().toString(36)}`,
        repo,
        cli, worker, auto, tier, router = "claude",
        task, taskFile, testCmd = "", base, model,
        maxTurns = 40, maxRounds = 3, budgetUsd = 2,
      } = b;
      if (!task && !taskFile) return send(res, 400, { error: "task or taskFile required" });
      // The target repo must be explicit and must NOT be the orchestrator's own dir.
      let safeRepo;
      try {
        safeRepo = assertSafeProjectDir(repo);
      } catch (e) {
        return send(res, 400, { error: String(e.message) });
      }

      // Resolve which worker provider runs this (manual cli > explicit tier > auto-classify > default).
      let taskForRouting = task;
      if (!taskForRouting && taskFile) { try { taskForRouting = await readFile(taskFile, "utf8"); } catch {} }
      let resolved;
      try {
        resolved = await resolveProvider({ cli: cli || worker, tier, auto, task: taskForRouting || "", router, model, cwd: safeRepo });
      } catch (e) {
        return send(res, 500, { error: `routing failed: ${e.message}` });
      }

      // fire and forget — events stream to .data/events/<id>.jsonl
      orch.runTask({
        taskId, repo: safeRepo, providerName: resolved.provider, testCmd, base, model, maxTurns, maxRounds, budgetUsd,
        taskText: task, taskFile,
      })
        .then(async () => {
          // stamp tier metadata onto the task state for the UI badge
          try {
            await st.update(taskId, { tier: resolved.tier, tier_source: resolved.source, tier_reasoning: resolved.reasoning || null });
          } catch {}
        })
        .catch((e) => console.error("run error:", e));

      return send(res, 200, { started: true, taskId, provider: resolved.provider, tier: resolved.tier, tierSource: resolved.source, tierReasoning: resolved.reasoning || null });
    }

    if (path === "/classify" && m === "POST") {
      const b = await readBody(req);
      const { task, router = "claude", model } = b;
      if (!task) return send(res, 400, { error: "task required" });
      try {
        // Classifier only sizes the task text — run it in a neutral temp dir so it
        // never touches the user's project (or the orchestrator).
        const c = await classifyTask({ task, routerName: router, model, cwd: tmpdir() });
        const map = await loadTierMap();
        return send(res, 200, { ...c, provider: map[c.tier] });
      } catch (e) {
        return send(res, 500, { error: String(e.message) });
      }
    }

    if (path === "/routing" && m === "GET") return send(res, 200, { tiers: await loadTierMap() });
    if (path === "/routing" && m === "PUT") {
      const b = await readBody(req);
      const map = await saveTierMap({ ...(await loadTierMap()), ...b });
      return send(res, 200, { tiers: map });
    }

    if (path.startsWith("/diff/") && m === "GET") {
      const id = path.split("/")[2];
      const s = await st.load(id);
      if (!s || !s.worktree) return send(res, 404, { error: "no such task / no worktree" });
      try {
        const diff = await wt.diff(s.worktree, s.base);
        return send(res, 200, { diff });
      } catch (e) {
        return send(res, 500, { error: String(e.message) });
      }
    }

    if (path === "/resume" && m === "POST") {
      const b = await readBody(req);
      // Human injection into a worker console → stamp a HUMAN_ACT marker first so
      // the live stream (and the router, via context) shows the operator stepped in.
      if (b.human && b.feedback) await appendTaskEvent(b.taskId, { type: "human_act", text: b.feedback });
      orch.resumeTask({ taskId: b.taskId, feedback: b.feedback, autoMergeOnPass: !!b.autoMerge })
        .catch((e) => console.error("resume error:", e));
      return send(res, 200, { started: true, taskId: b.taskId });
    }

    if (path.startsWith("/merge/") && m === "POST") {
      try { return send(res, 200, await orch.mergeTask({ taskId: path.split("/")[2] })); }
      catch (e) { return send(res, 500, { error: String(e.message) }); }
    }

    if (path.startsWith("/abort/") && m === "POST") {
      try { return send(res, 200, await orch.abortTask({ taskId: path.split("/")[2] })); }
      catch (e) { return send(res, 500, { error: String(e.message) }); }
    }

    if (path.startsWith("/events/") && m === "GET") return streamTaskEvents(res, path.split("/")[2]);

    if (path === "/chat" && m === "POST") return handleChat(req, res);

    return send(res, 404, { error: `no route ${m} ${path}` });
  });

  // WebSocket for real PTY consoles (/pty?provider=opencode&cwd=<path>&model=<m>)
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const u = new URL(req.url, "http://localhost");
    if (u.pathname === "/pty") {
      wss.handleUpgrade(req, socket, head, (ws) => {
        const provider = u.searchParams.get("provider") || "opencode";
        const cwd = u.searchParams.get("cwd") || "";
        const model = u.searchParams.get("model") || undefined;
        handlePty(ws, { provider, cwd, model });
      });
    } else {
      socket.destroy();
    }
  });

  server.listen(port, "127.0.0.1", () => {
    console.log(`ao serve on http://127.0.0.1:${port}  (REST: /tasks /run /classify /routing /diff/:id /chat /events/:id …  ·  WS: /pty?provider=&cwd=)`);
  });
  return server;
}
