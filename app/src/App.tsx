import { useEffect, useRef, useState } from "react";
import {
  Terminal, Plus, Send, CornerDownLeft, Check, X, FileDiff, Cpu, Bot, Zap, FolderOpen, MonitorPlay,
} from "lucide-react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import "./App.css";

const API = "http://127.0.0.1:7331";
const WS = "ws://127.0.0.1:7331";

type Task = {
  id: string; status: string; provider?: string; round?: number; max_rounds?: number;
  spent_usd?: number; budget_usd?: number; session_id?: string; title?: string;
  tier?: string | null; tier_source?: string | null; tier_reasoning?: string | null;
};
type Ev = { ts?: number; type: string; text?: string; name?: string; status?: string; input?: any; cost?: number; isError?: boolean; round?: number; error?: string };
type ChatMsg = { role: "user" | "assistant"; text: string; cost?: number; router?: string; streaming?: boolean; error?: boolean };
type LiveCon = { id: string; provider: string };

const CLIS = ["claude", "opencode", "codex"];
const PROVIDER_COLOR: Record<string, string> = { claude: "#d97757", opencode: "#10a37f", codex: "#3b82f6" };
const TIER_COLOR: Record<string, string> = { heavy: "#e5563a", medium: "#d9882f", small: "#10a37f" };
const colorFor = (p?: string) => PROVIDER_COLOR[p || ""] || "#a1a1aa";
const tierColor = (t?: string | null) => TIER_COLOR[t || ""] || "#71717a";
const fmtTime = (ts?: number) => (ts ? new Date(ts).toLocaleTimeString([], { hour12: false }) : "");

const ls = {
  get: <T,>(k: string, d: T): T => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set: (k: string, v: unknown) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

async function streamChat(body: object, onEvent: (e: any) => void) {
  const res = await fetch(`${API}/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!res.body) return;
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = "";
  const handle = (line: string) => { if (line.startsWith("data: ")) { try { onEvent(JSON.parse(line.slice(6))); } catch {} } };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) { const c = buf.slice(0, i); buf = buf.slice(i + 2); c.split("\n").forEach(handle); }
  }
  if (buf.trim()) buf.split("\n").forEach(handle);
}

export default function App() {
  const [router, setRouter] = useState<string>(() => ls.get("ao.router", "opencode"));
  const [worker, setWorker] = useState<string>(() => ls.get("ao.worker", "auto"));
  const [repo, setRepo] = useState<string>(() => ls.get("ao.repo", ""));

  const [tasks, setTasks] = useState<Task[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [health, setHealth] = useState<boolean | null>(null);

  const [messages, setMessages] = useState<ChatMsg[]>(() => ls.get("ao.chat", []));
  const [chatInput, setChatInput] = useState("");
  const [routerSession, setRouterSession] = useState<string | null>(() => ls.get("ao.session", null));
  const [chatBusy, setChatBusy] = useState(false);

  const [taskText, setTaskText] = useState("");
  const [delegateLast, setDelegateLast] = useState("");
  const [diff, setDiff] = useState<{ id: string; text: string } | null>(null);
  const [err, setErr] = useState<string>("");
  const [live, setLive] = useState<LiveCon[]>([]);

  const chatEnd = useRef<HTMLDivElement>(null);
  const delegateRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => ls.set("ao.router", router), [router]);
  useEffect(() => ls.set("ao.worker", worker), [worker]);
  useEffect(() => ls.set("ao.repo", repo), [repo]);
  useEffect(() => ls.set("ao.chat", messages), [messages]);
  useEffect(() => ls.set("ao.session", routerSession), [routerSession]);

  useEffect(() => {
    const tick = async () => {
      try {
        const h = await fetch(`${API}/health`); setHealth(h.ok);
        const t = await fetch(`${API}/tasks`); setTasks(await t.json());
      } catch { setHealth(false); }
    };
    tick(); const iv = setInterval(tick, 1500); return () => clearInterval(iv);
  }, []);

  useEffect(() => { chatEnd.current?.scrollIntoView({ behavior: "smooth" }); }, [messages]);

  const repoOk = repo.trim().length > 0;

  async function sendChat() {
    const text = chatInput.trim();
    if (!text || chatBusy) return;
    if (!repoOk) { setErr("Pick a project directory first — the brain reads from there."); return; }
    setErr(""); setChatInput(""); setChatBusy(true);
    setMessages((m) => [...m, { role: "user", text }, { role: "assistant", text: "", router, streaming: true }]);
    try {
      await streamChat({ message: text, router, sessionId: routerSession, projectDir: repo }, (e) => {
        if (e.type === "text" && e.text) {
          setMessages((m) => { const l = m[m.length - 1]; return l.role === "assistant" ? [...m.slice(0, -1), { ...l, text: l.text + e.text }] : m; });
        } else if (e.type === "main_done") {
          if (e.sessionId) setRouterSession(e.sessionId);
          setMessages((m) => { const l = m[m.length - 1]; return l.role === "assistant" ? [...m.slice(0, -1), { ...l, streaming: false, cost: e.cost, error: e.isError }] : m; });
          if (e.result) setDelegateLast(typeof e.result === "string" ? e.result : "");
        } else if (e.type === "error") {
          setMessages((m) => { const l = m[m.length - 1]; return l.role === "assistant" ? [...m.slice(0, -1), { ...l, streaming: false, error: true, text: l.text || `error: ${e.error}` }] : m; });
        }
      });
    } catch (err: any) {
      setMessages((m) => { const l = m[m.length - 1]; return l.role === "assistant" ? [...m.slice(0, -1), { ...l, streaming: false, error: true, text: `network: ${err?.message || err}` }] : m; });
    } finally { setChatBusy(false); }
  }

  async function runWorker() {
    if (!taskText.trim()) return;
    if (!repoOk) { setErr("Pick a project directory first."); return; }
    setErr("");
    const body: any = { repo, router, maxTurns: 30, budgetUsd: 2, task: taskText };
    if (worker === "auto") body.auto = true; else body.cli = worker;
    const r = await fetch(`${API}/run`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok || j.error) { setErr(j.error || `run failed (${r.status})`); return; }
    setSelected(j.taskId); setTaskText("");
  }

  async function act(path: string) { await fetch(`${API}${path}`, { method: "POST" }); }
  async function openDiff(id: string) {
    const r = await fetch(`${API}/diff/${id}`); const j = await r.json();
    setDiff({ id, text: j.diff ?? `(no diff / ${j.error || "empty"})` });
  }

  function addLive() {
    if (!repoOk) { setErr("Pick a project directory first — the live console runs there."); return; }
    setErr("");
    const provider = worker !== "auto" ? worker : router;
    setLive((l) => [...l, { id: `live-${Date.now().toString(36)}`, provider }]);
  }
  const closeLive = (id: string) => setLive((l) => l.filter((c) => c.id !== id));

  const totalCost = tasks.reduce((s, t) => s + (t.spent_usd ?? 0), 0);
  const active = tasks.filter((t) => ["running", "review", "changes_requested"].includes(t.status || "")).length;
  const sorted = [...tasks].sort((a, b) => (selected === b.id ? 1 : 0) - (selected === a.id ? 1 : 0));

  return (
    <div className="app">
      <header>
        <div className="brand">
          <div className="logo"><Terminal /></div>
          <div>
            <h1>ao</h1>
            <div className="sub">agent orchestrator</div>
          </div>
        </div>

        <div className="hdr-selectors">
          <div className="sel">
            <label>router · brain</label>
            <select value={router} onChange={(e) => setRouter(e.target.value)}>
              {CLIS.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
          <div className="sel">
            <label>worker · hands</label>
            <select value={worker} onChange={(e) => setWorker(e.target.value)}>
              <option value="auto">auto · classify</option>
              {CLIS.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
        </div>

        <div className="hdr-right">
          <span className="pill"><Zap size={13} /> ${totalCost.toFixed(3)}</span>
          <span className="pill"><span className={"dot" + (active ? " on" : "")} />{active} active</span>
          <span className={"serve " + (health ? "ok" : "bad")}><span className="sdot" />{health === null ? "…" : health ? "serve" : "offline"}</span>
        </div>
      </header>

      <div className="body">
        {/* LEFT — tasks */}
        <div className="col col-side">
          <div className="col-head"><h2>Workers</h2><span className="count">{tasks.length}</span></div>
          <div className="side-actions">
            <button className="btn-primary btn-accent" onClick={() => delegateRef.current?.focus()}>
              <Plus size={15} /> New task
            </button>
          </div>
          <div className="task-scroll">
            {tasks.length === 0 && <p className="muted" style={{ fontSize: 12.5, padding: "4px 2px" }}>No workers yet. Delegate one →</p>}
            {tasks.map((t) => (
              <button key={t.id} className={"task" + (t.id === selected ? " sel" : "")} onClick={() => setSelected(t.id)}>
                <span className="pdot" style={{ background: colorFor(t.provider) }} />
                <span className="tbody">
                  <span className="tid">{t.id}{t.tier && <span className="tag tag-tier" style={{ color: tierColor(t.tier) }}>{t.tier}</span>}</span>
                  <span className="tmeta">
                    <span className={"tag tag-st " + t.status}>{t.status}</span>
                    <span className="tag-prov" style={{ color: colorFor(t.provider) }}>{t.provider}</span>
                    {t.spent_usd ? <span>${t.spent_usd.toFixed(2)}</span> : null}
                  </span>
                </span>
              </button>
            ))}
          </div>
        </div>

        {/* CENTER — router chat */}
        <div className="col col-chat">
          <div className="col-head">
            <h2><Bot size={13} style={{ display: "inline", verticalAlign: "-2px", marginRight: 5 }} />Main · brain</h2>
            <span className="count" style={{ fontFamily: "var(--mono)" }}>{router}{routerSession ? ` · ${routerSession.slice(0, 8)}` : ""}</span>
          </div>
          <div className="chat-scroll">
            {messages.length === 0 && (
              <div className="chat-empty">
                <div className="big"><Cpu /></div>
                Talk to the <b>{router}</b> brain. It can read your project (never write) and propose delegations. You approve workers on the right.
                <br /><br />
                <span className="muted" style={{ fontSize: 11.5 }}>Pick a project directory below to start.</span>
              </div>
            )}
            {messages.map((m, i) => (
              <div key={i} className={"msg msg-" + (m.role === "user" ? "user" : "brain") + (m.error ? " msg-err" : "")}>
                <div className="msg-head">{m.role === "user" ? "you" : m.router || "brain"}{m.cost != null && <span>· ${m.cost.toFixed(3)}</span>}</div>
                <div className={"msg-text" + (m.streaming ? " cursor" : "")}>{m.text}</div>
              </div>
            ))}
            <div ref={chatEnd} />
          </div>
          <div className="chat-input">
            <textarea
              value={chatInput} onChange={(e) => setChatInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendChat(); } }}
              placeholder={repoOk ? `Message the ${router} brain…` : "Pick a project directory first…"}
            />
            <button className="btn-send" onClick={sendChat} disabled={chatBusy || !chatInput.trim() || !repoOk}>
              <Send size={14} /> Send
            </button>
          </div>
        </div>

        {/* RIGHT — consoles */}
        <div className="col col-cons">
          <div className="col-head"><h2>Consoles</h2><span className="count">live · real CLIs</span></div>

          <div className="delegate">
            <div className="drow">
              <FolderOpen size={14} className="muted" />
              <input className="grow" value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="/path/to/your/project  (required — never the app's own dir)" />
            </div>
            <div className="drow">
              <textarea ref={delegateRef} value={taskText} onChange={(e) => setTaskText(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); runWorker(); } }}
                placeholder={worker === "auto" ? "Describe a task — the brain will classify & route it…" : `Describe a task → ${worker}`} />
            </div>
            {err && <div className="warn">{err}</div>}
            <div className="drow">
              <span className="mini">→ {worker}{worker === "auto" ? " (classify)" : ""}</span>
              <span style={{ flex: 1 }} />
              {delegateLast && <button className="btn-send" style={{ background: "var(--surface-2)", color: "var(--ink)", border: "1px solid var(--line)" }} onClick={() => setTaskText(delegateLast.slice(0, 240))}>↥ last reply</button>}
              <button className="btn-send" style={{ background: "var(--surface-2)", color: "var(--ink)", border: "1px solid var(--line)" }} onClick={addLive} disabled={!repoOk} title="Open a REAL interactive terminal (PTY) on the project">
                <MonitorPlay size={14} /> Live console
              </button>
              <button className="btn-primary btn-accent" onClick={runWorker} disabled={!taskText.trim() || !repoOk} style={{ width: "auto" }}>
                <Plus size={14} /> Run worker
              </button>
            </div>
          </div>

          <div className="cons-scroll">
            {tasks.length === 0 && live.length === 0 ? (
              <div className="cons-empty">
                <div className="big"><Terminal /></div>
                No consoles open yet.<br />
                Pick a project, then <b>Run worker</b> (managed) or <b>Live console</b> (real interactive terminal) above.<br />
                Live consoles give you the agent's real TUI — native <span className="kbd">/mcps</span>, <span className="kbd">/skills</span>, model menus, everything.<br />
                Managed workers stream here in real time; type into one to step in <span className="kbd">▸ HUMAN ACT</span>.
              </div>
            ) : (
              <div className="cons-grid">
                {live.map((lc) => (
                  <LiveConsole key={lc.id} lc={lc} cwd={repo} onClose={() => closeLive(lc.id)} />
                ))}
                {sorted.map((t) => (
                  <ConsoleCard key={t.id} task={t} focused={t.id === selected} onFocus={() => setSelected(t.id)}
                    onDiff={() => openDiff(t.id)} onMerge={() => act(`/merge/${t.id}`)} onAbort={() => act(`/abort/${t.id}`)} />
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {diff && (
        <div className="modal" onClick={() => setDiff(null)}>
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h3>diff · {diff.id}</h3>
              <button className="modal-x" onClick={() => setDiff(null)}><X size={15} /></button>
            </div>
            <pre className="diff-view">{diff.text}</pre>
          </div>
        </div>
      )}
    </div>
  );
}

function LiveConsole({ lc, cwd, onClose }: { lc: LiveCon; cwd: string; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState("connecting");

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const term = new XTerm({
      fontFamily: '"JetBrains Mono", ui-monospace, Menlo, monospace',
      fontSize: 12, lineHeight: 1.4, cursorBlink: true, convertEol: true,
      theme: { background: "#0e1116", foreground: "#e6edf3", cursor: "#e5563a", selectionBackground: "#264f78" },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    try { fit.fit(); } catch {}

    const url = `${WS}/pty?provider=${encodeURIComponent(lc.provider)}&cwd=${encodeURIComponent(cwd)}`;
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";

    ws.onmessage = (e) => {
      if (e.data instanceof ArrayBuffer) {
        term.write(new Uint8Array(e.data));
      } else {
        try {
          const msg = JSON.parse(typeof e.data === "string" ? e.data : "");
          if (msg.type === "pty_ready") {
            setStatus("live");
            try { fit.fit(); } catch {}
            if (ws.readyState === 1) ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
            term.focus();
          } else if (msg.type === "error") {
            setStatus("error");
            term.write(`\r\n\x1b[31m✗ ${msg.error}\x1b[0m\r\n`);
          } else if (msg.type === "exit") {
            setStatus(`exited (code ${msg.code})`);
          }
        } catch { /* ignore */ }
      }
    };
    ws.onerror = () => setStatus("error");
    ws.onclose = () => setStatus((s) => (s === "live" ? "closed" : s));

    term.onData((d) => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: "input", data: d })); });

    const ro = new ResizeObserver(() => {
      try {
        fit.fit();
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
      } catch { /* ignore */ }
    });
    ro.observe(el);

    return () => { ro.disconnect(); try { ws.close(); } catch { /* ignore */ } term.dispose(); };
  }, [lc.provider, cwd]);

  return (
    <div className="console live">
      <div className="con-head">
        <div className="con-lights"><i /><i /><i /></div>
        <div className="con-title">
          <span className="pdot" style={{ background: colorFor(lc.provider) }} />
          <span className="id">{lc.provider} · live</span>
        </div>
        <div className="con-meta">
          <span className={"tag tag-st " + (status === "live" ? "running" : status === "error" ? "blocked" : "")}>{status}</span>
          <button title="close" onClick={onClose}><X size={14} /></button>
        </div>
      </div>
      <div className="con-xterm" ref={ref} />
    </div>
  );
}

function ConsoleCard({ task, focused, onFocus, onDiff, onMerge, onAbort }: {
  task: Task; focused: boolean; onFocus: () => void; onDiff: () => void; onMerge: () => void; onAbort: () => void;
}) {
  const [lines, setLines] = useState<Ev[]>([]);
  const [input, setInput] = useState("");
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setLines([]);
    const es = new EventSource(`${API}/events/${task.id}`);
    es.onmessage = (m) => { try { setLines((l) => [...l, JSON.parse(m.data)]); } catch {} };
    return () => es.close();
  }, [task.id]);

  useEffect(() => { bodyRef.current?.scrollTo({ top: bodyRef.current.scrollHeight }); }, [lines]);

  async function inject() {
    const t = input.trim();
    if (!t) return;
    setInput("");
    await fetch(`${API}/resume`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ taskId: task.id, feedback: t, human: true }) });
  }

  return (
    <div className={"console" + (focused ? " focused" : "")} onClick={onFocus}>
      <div className="con-head">
        <div className="con-lights"><i /><i /><i /></div>
        <div className="con-title">
          <span className="pdot" style={{ background: colorFor(task.provider) }} />
          <span className="id">{task.id}</span>
          {task.round ? <span style={{ color: "var(--term-muted)", fontWeight: 400 }}>r{task.round}/{task.max_rounds ?? 0}</span> : null}
        </div>
        <div className="con-meta">
          {task.tier && <span className="tag tag-tier" style={{ color: tierColor(task.tier) }}>{task.tier}</span>}
          <span className={"tag tag-st " + task.status}>{task.status}</span>
          <button title="diff" onClick={(e) => { e.stopPropagation(); onDiff(); }}><FileDiff size={13} /></button>
          <button title="merge" onClick={(e) => { e.stopPropagation(); onMerge(); }}><Check size={14} /></button>
          <button title="abort" onClick={(e) => { e.stopPropagation(); onAbort(); }}><X size={14} /></button>
        </div>
      </div>

      <div className="con-body" ref={bodyRef}>
        {lines.length === 0 && <div className="ln-status"><span className="k">●</span> waiting for events…</div>}
        {lines.map((e, i) => <Line key={i} e={e} />)}
      </div>

      <div className="con-input">
        <span className="prompt">▸</span>
        <input value={input} onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); inject(); } }}
          placeholder="type to step in — sent as HUMAN ACT to the router" />
        <button title="inject" onClick={inject}><CornerDownLeft size={14} /></button>
      </div>
    </div>
  );
}

function Line({ e }: { e: Ev }) {
  const ts = <span className="ln-ts">{fmtTime(e.ts)}</span>;
  if (e.type === "human_act") return <div className="con-line ln-human">{e.text}</div>;
  if (e.type === "text") return <div className="con-line ln-text">{ts}{e.text}</div>;
  if (e.type === "tool_use") {
    const tgt = e.input?.file_path || e.input?.command || (e.input ? JSON.stringify(e.input).slice(0, 70) : "");
    return <div className="con-line ln-tool">{ts}→ <span className="t">{e.name}</span>{tgt ? ` · ${tgt}` : ""}</div>;
  }
  if (e.type === "tool_result") return null;
  if (e.type === "result") return <div className="con-line ln-result">{ts}✓ done{e.isError ? " (error)" : ""}{typeof e.cost === "number" ? ` · $${e.cost.toFixed(4)}` : ""}</div>;
  if (e.type === "error") return <div className="con-line ln-err">{ts}✗ {e.error}</div>;
  if (e.type === "status") return <div className="con-line ln-status">{ts}<span className="k">{e.status}</span>{e.round ? ` · round ${e.round}` : ""}{typeof e.cost === "number" ? ` · $${e.cost.toFixed(3)}` : ""}{e.isError ? " · error" : ""}</div>;
  return <div className="con-line ln-status">{ts}{e.type}</div>;
}
