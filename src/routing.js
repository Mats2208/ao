// routing.js — tier-based provider routing with an LLM classifier.
// The brain (router) classifies a task's size; the tier map resolves it to a
// concrete worker provider. All overrideable: explicit --cli or --tier wins.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { getProvider } from "./providers/index.js";
import { ROUTING_CONFIG_PATH } from "./paths.js";

// Default tier → provider map. Overridable via .data/routing.json.
const DEFAULT_TIER_MAP = {
  heavy: "claude",
  medium: "opencode",
  small: "codex",
};

export const TIERS = ["heavy", "medium", "small"];

/** Load the tier→provider map from disk, falling back to the default. */
export async function loadTierMap() {
  try {
    const raw = await readFile(ROUTING_CONFIG_PATH, "utf8");
    const obj = JSON.parse(raw);
    // merge so partial overrides still get defaults
    return { ...DEFAULT_TIER_MAP, ...obj };
  } catch {
    return { ...DEFAULT_TIER_MAP };
  }
}

/** Persist a tier→provider map (used by UI/settings). */
export async function saveTierMap(map) {
  await mkdir(dirname(ROUTING_CONFIG_PATH), { recursive: true });
  await writeFile(ROUTING_CONFIG_PATH, JSON.stringify(map, null, 2) + "\n", "utf8");
  return map;
}

function buildClassifyPrompt(task) {
  return `You are a task router for a coding orchestrator. Classify the SIZE of this task.

TASK:
"""
${task}
"""

Tiers:
- heavy: architecture changes, migrations, large refactors, multi-file features, deep design work
- medium: a focused feature, an endpoint, a non-trivial bug fix, a small new module
- small: a typo, a comment, an isolated test, a rename, a one-line change

Respond with ONLY one JSON object — no prose, no markdown fences, nothing else:
{"tier":"heavy|medium|small","reasoning":"one short sentence"}`;
}

/**
 * Pull a JSON object out of an LLM text response that may include fences,
 * surrounding prose, or TRUNCATED output (some providers stream incomplete
 * final chunks). Returns null if nothing usable is found.
 */
export function extractJson(text) {
  if (!text) return null;
  // strip ```json ... ``` or ``` ... ``` fences
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [];
  if (fenced) candidates.push(fenced[1]);
  candidates.push(text);
  for (const c of candidates) {
    // try direct parse
    try { const v = JSON.parse(c.trim()); if (v && typeof v === "object") return v; } catch {}
    // try to locate the first {...} block
    const start = c.indexOf("{");
    const end = c.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        const v = JSON.parse(c.slice(start, end + 1));
        if (v && typeof v === "object") return v;
      } catch {}
    }
  }
  // last resort: recover fields via regex even from truncated / messy text
  const tierMatch = text.match(/"tier"\s*:\s*"(heavy|medium|small)"/i);
  if (tierMatch) {
    const reasoningMatch = text.match(/"reasoning"\s*:\s*"((?:[^"\\]|\\.)*)"/i);
    return { tier: tierMatch[1].toLowerCase(), reasoning: reasoningMatch ? reasoningMatch[1] : "(recovered)" };
  }
  return null;
}

function normalizeTier(t) {
  const s = String(t ?? "").trim().toLowerCase();
  return TIERS.includes(s) ? s : null;
}

/**
 * Ask the router LLM to classify a task's size.
 * @returns {Promise<{tier:string, reasoning:string, source:"auto"}>}
 */
export async function classifyTask({ task, routerName = "claude", model, cwd }) {
  const provider = getProvider(routerName);
  const out = await provider.run({
    prompt: buildClassifyPrompt(task),
    cwd: cwd || process.cwd(),
    model,
    sandbox: "readonly",
    maxTurns: 2,
    timeoutMs: 60 * 1000,
  });
  const text = out.result || "";
  const parsed = extractJson(text);
  const tier = normalizeTier(parsed?.tier) || "medium"; // safe fallback
  const reasoning =
    (parsed && typeof parsed.reasoning === "string" && parsed.reasoning.trim()) ||
    text.slice(0, 160) ||
    (out.isError ? `(classifier error: exit ${out.exitCode})` : "(no reasoning)");
  return { tier, reasoning, source: "auto", classifierError: out.isError || !parsed };
}

/**
 * Resolve which worker provider runs a task, honoring explicit overrides first.
 *
 * @param {{cli?:string, tier?:string, auto?:boolean, task:string, router?:string, model?:string, cwd?:string}} input
 * @returns {Promise<{provider:string, tier:string|null, reasoning?:string, source:"manual"|"tier"|"auto"|"default"}>}
 */
export async function resolveProvider(input) {
  const { cli, tier, auto, task, router = "claude", model, cwd } = input || {};
  const map = await loadTierMap();

  // 1) explicit provider wins
  if (cli) {
    try {
      getProvider(cli); // validate
      return { provider: cli, tier: null, source: "manual" };
    } catch {
      // fall through if invalid
    }
  }
  // 2) explicit tier
  const t = normalizeTier(tier);
  if (t) return { provider: map[t] || DEFAULT_TIER_MAP[t], tier: t, source: "tier" };
  // 3) auto → classify
  if (auto) {
    const c = await classifyTask({ task, routerName: router, model, cwd });
    return { provider: map[c.tier] || DEFAULT_TIER_MAP[c.tier], tier: c.tier, reasoning: c.reasoning, source: "auto" };
  }
  // 4) default → medium
  return { provider: map.medium, tier: "medium", source: "default" };
}
