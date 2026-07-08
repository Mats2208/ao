// parse.js — defensive parsing helpers.
// Codex/OpenCode emit undocumented JSONL event shapes, so we scan broadly
// rather than relying on fixed field names.

export const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{8,}/i;

// Provider-specific session id prefixes (e.g. OpenCode uses ses_... tokens).
const SESSION_PREFIX_RE = /^(ses|msg|prt|sess|sid)_[A-Za-z0-9_-]{6,}$/;
const SESSION_KEYS = ["sessionID", "sessionId", "session_id", "session"];

/** Safe single-object JSON parse. Returns null on failure. */
export function tryParseJson(s) {
  if (s == null) return null;
  const t = typeof s === "string" ? s.trim() : s;
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

/**
 * Parse newline-delimited JSON. Lines that aren't valid JSON are skipped
 * (CLIs sometimes print log lines / banners into the stream).
 * @returns {object[]}
 */
export function parseJsonl(s) {
  if (!s) return [];
  const out = [];
  for (const line of s.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const obj = tryParseJson(t);
    if (obj && typeof obj === "object") out.push(obj);
  }
  return out;
}

/**
 * Find a session id in a stream of events. Handles UUIDs (claude/codex) and
 * provider token ids like OpenCode's `ses_...`.
 */
export function findSessionId(events) {
  // 1) prefer explicit session keys (any non-empty string value)
  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    for (const k of SESSION_KEYS) {
      const v = ev[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
  }
  // 2) UUID-shaped value anywhere
  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    for (const v of Object.values(ev)) {
      if (typeof v === "string") {
        const m = v.match(UUID_RE);
        if (m) return m[0];
      }
    }
  }
  // 3) provider-prefixed token (ses_..., etc.)
  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    for (const v of Object.values(ev)) {
      if (typeof v === "string" && SESSION_PREFIX_RE.test(v)) return v;
    }
  }
  return null;
}

const TEXT_KEYS = ["text", "content", "message", "output", "response", "answer"];

const isAssistantish = (ev) => {
  const t = String(ev?.type ?? "").toLowerCase();
  const role = String(ev?.role ?? "").toLowerCase();
  return (
    role.includes("assistant") ||
    t.includes("assistant") ||
    t === "text" ||
    (t.includes("message") && !t.includes("user") && !t.includes("tool"))
  );
};

/** Collect candidate text from one event across known shapes (incl. `part.text`). */
function textFromEvent(ev) {
  const out = [];
  if (!ev || typeof ev !== "object") return out;
  for (const k of TEXT_KEYS) {
    const v = ev[k];
    if (typeof v === "string" && v.trim()) out.push(v);
    else if (Array.isArray(v)) {
      for (const part of v) {
        if (part && typeof part === "object") {
          const txt = part.text ?? part.content;
          if (typeof txt === "string" && txt.trim()) out.push(txt);
        }
      }
    }
  }
  // OpenCode shape: { type:"text", part:{ text:"..." } }
  const part = ev.part;
  if (part && typeof part === "object") {
    const txt = part.text ?? part.content;
    if (typeof txt === "string" && txt.trim()) out.push(txt);
  }
  return out;
}

/** Pull the last assistant-looking message text from a stream of events. */
export function findLastAssistantText(events) {
  let last = "";
  for (const ev of events) {
    if (!isAssistantish(ev)) continue;
    for (const t of textFromEvent(ev)) last = t;
  }
  return last;
}

/** Best-effort: get SOME text result from events if no assistant message found. */
export function fallbackText(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    const texts = textFromEvent(events[i]);
    if (texts.length) return texts[texts.length - 1];
  }
  return "";
}

// ---------------------------------------------------------------------------
// Event normalization for the live stream. Each normalizer takes one parsed
// JSONL object from a provider and returns an ARRAY of our common events:
//   { type: "text"|"tool_use"|"tool_result"|"result"|"error", text?, name?, input?, cost?, turns?, sessionId?, isError? }
// ---------------------------------------------------------------------------

const str = (v) => (typeof v === "string" ? v : v == null ? "" : String(v));

/** Claude `--output-format stream-json` events. */
export function normalizeClaudeEvent(o) {
  if (!o || typeof o !== "object") return [];
  const out = [];
  if (o.type === "assistant" && Array.isArray(o.message?.content)) {
    for (const p of o.message.content) {
      if (p.type === "text" && p.text?.trim()) out.push({ type: "text", text: p.text });
      else if (p.type === "tool_use")
        out.push({ type: "tool_use", name: p.name, input: p.input });
    }
  } else if (o.type === "user" && Array.isArray(o.message?.content)) {
    for (const p of o.message.content) {
      if (p.type === "tool_result") out.push({ type: "tool_result", name: p.name });
    }
  } else if (o.type === "result") {
    out.push({
      type: "result",
      sessionId: o.session_id,
      cost: typeof o.total_cost_usd === "number" ? o.total_cost_usd : undefined,
      turns: o.num_turns,
      isError: o.is_error === true,
      text: typeof o.result === "string" ? o.result : undefined,
    });
  }
  return out;
}

/** Codex `--json` events (best-effort across schema versions). */
export function normalizeCodexEvent(o) {
  if (!o || typeof o !== "object") return [];
  const out = [];
  const t = str(o.type).toLowerCase();
  const item = o.item ?? o.payload ?? o;
  if (t.includes("message") || item?.type === "message") {
    const content = item?.content ?? o.content;
    if (Array.isArray(content)) {
      for (const c of content) {
        const txt = c.text ?? c.output_text ?? c.content;
        if (typeof txt === "string" && txt.trim()) out.push({ type: "text", text: txt });
      }
    } else if (typeof content === "string" && content.trim()) {
      out.push({ type: "text", text: content });
    }
  } else if (t.includes("function_call") || item?.type === "function_call") {
    out.push({ type: "tool_use", name: item?.name ?? o.name ?? "call", input: parseInput(item?.arguments ?? o.arguments) });
  } else if (t.includes("reasoning") || t.includes("think")) {
    const txt = item?.summary?.[0]?.text ?? item?.text;
    if (typeof txt === "string" && txt.trim()) out.push({ type: "text", text: txt });
  }
  return out;
}

/** OpenCode `--format json` events. */
export function normalizeOpenCodeEvent(o) {
  if (!o || typeof o !== "object") return [];
  const out = [];
  const t = str(o.type).toLowerCase();
  const part = o.part ?? {};
  if (t === "text" || part.type === "text") {
    const txt = part.text ?? o.text;
    if (typeof txt === "string" && txt.trim()) out.push({ type: "text", text: txt });
  } else if (t.includes("tool") || part.type?.includes("tool")) {
    if (t.includes("result") || part.type?.includes("result")) out.push({ type: "tool_result" });
    else out.push({ type: "tool_use", name: part.tool ?? o.tool ?? part.name ?? "tool", input: parseInput(part.input ?? o.input) });
  }
  return out;
}

function parseInput(x) {
  if (x == null) return undefined;
  if (typeof x === "object") return x;
  try { return JSON.parse(x); } catch { return { raw: str(x) }; }
}

