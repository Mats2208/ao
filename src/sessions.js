// sessions.js — read Claude Code's per-project session transcripts from disk.
// The native `claude --resume` picker filters out headless (-p) worker sessions,
// so this is the reliable way to list/view what the workers actually did.
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";

export function projectDir(cwd) {
  return join(homedir(), ".claude", "projects", cwd.replaceAll("/", "-"));
}

const flatten = (c) =>
  typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => (typeof p === "string" ? p : p.text ?? "")).join("") : "";

export async function listSessions(cwd) {
  const dir = projectDir(cwd);
  let files;
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith(".jsonl"));
  } catch {
    return [];
  }
  const out = [];
  for (const f of files) {
    const id = f.replace(/\.jsonl$/, "");
    const path = join(dir, f);
    const st = await stat(path);
    const lines = (await readFile(path, "utf8")).split(/\r?\n/).filter(Boolean);
    let firstEvent = null;
    let firstUser = "";
    let turns = 0;
    for (const line of lines) {
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (!firstEvent) firstEvent = ev.type;
      if (ev.type === "user") {
        const t = flatten(ev.message?.content).trim();
        if (t && !t.startsWith("<") && !firstUser) firstUser = t.replace(/\s+/g, " ").slice(0, 72);
      }
      if (ev.type === "assistant") turns++;
    }
    out.push({
      id,
      mtime: st.mtime.toISOString().replace("T", " ").slice(0, 19),
      firstEvent,
      firstUser: firstUser || "(no user msg)",
      turns,
      kb: Math.round(st.size / 1024),
      headless: firstEvent === "queue-operation",
    });
  }
  out.sort((a, b) => b.mtime.localeCompare(a.mtime));
  return out;
}

async function findTranscriptFile(id) {
  const root = join(homedir(), ".claude", "projects");
  for (const d of await readdir(root)) {
    const p = join(root, d, `${id}.jsonl`);
    try { await stat(p); return p; } catch {}
  }
  return null;
}

/** Render a session transcript as a readable conversation log. */
export async function readTranscript(id) {
  const path = await findTranscriptFile(id);
  if (!path) return null;
  const lines = (await readFile(path, "utf8")).split(/\r?\n/).filter(Boolean);
  const out = [`(file: ${path})\n`];
  for (const line of lines) {
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type === "user") {
      const t = flatten(ev.message?.content).trim();
      if (t && !t.startsWith("<")) out.push(`\n👤 USER: ${t}`);
    } else if (ev.type === "assistant") {
      for (const p of ev.message?.content || []) {
        if (p.type === "text" && p.text?.trim()) out.push(`🤖 ASSISTANT: ${p.text.trim()}`);
        else if (p.type === "tool_use") {
          const i = p.input || {};
          const fp = i.file_path || i.command || i.pattern || "";
          const prev = i.content ? " «" + String(i.content).slice(0, 70).replace(/\n/g, " ") + "…»" : "";
          out.push(`   🔧 tool[${p.name}] ${fp}${prev}`);
        }
      }
    }
  }
  return out.join("\n");
}
