// providers/codex.js — OpenAI Codex CLI headless worker.
// Verified flags (codex-cli 0.142.1):
//   new:    codex exec -s workspace-write -C <cwd> --json -o <file> "<prompt>"
//   resume: codex exec resume <SESSION_ID> "<prompt>"   (resume is a SUBCOMMAND, not a flag)
//   sandbox: read-only | workspace-write | danger-full-access
// `codex exec` is inherently non-interactive (no approval flag, unlike the TUI).
// Prompt passed as a positional argv element via spawn (no shell) — safe.
// --json streams JSONL events; -o writes the final assistant message to a file.
import { runStreaming } from "../util/spawn.js";
import { tryParseJson, findSessionId, fallbackText, normalizeCodexEvent } from "../util/parse.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SANDBOX_MAP = {
  "workspace-write": "workspace-write",
  readonly: "read-only",
};

export const CodexProvider = {
  name: "codex",

  async run({
    prompt,
    cwd,
    sessionId,
    model,
    sandbox = "workspace-write",
    env,
    timeoutMs = 10 * 60 * 1000,
    onEvent,
    // maxTurns not supported by codex; ignored.
  }) {
    const sb = SANDBOX_MAP[sandbox] ?? "workspace-write";
    const dir = await mkdtemp(join(tmpdir(), "codex-"));
    const lastFile = join(dir, "last.txt");

    const args = sessionId ? ["exec", "resume", sessionId] : ["exec"];
    // codex exec is non-interactive by nature (no approval flag). Sandbox governs
    // what shell commands the agent may run; workspace-write allows file edits.
    args.push("-s", sb, "-C", cwd, "--json", "-o", lastFile);
    if (model) args.push("-m", model);
    args.push(prompt); // positional, safe via spawn (no shell)

    const events = [];
    const emit = (ev) => { if (onEvent) try { onEvent(ev); } catch {} };

    const res = await runStreaming("codex", args, { env, timeoutMs }, (line) => {
      const o = tryParseJson(line);
      if (!o) return;
      events.push(o);
      for (const ev of normalizeCodexEvent(o)) emit(ev);
    });

    let resultText = "";
    try {
      resultText = (await readFile(lastFile, "utf8")).trim();
    } catch {
      resultText = "";
    }
    if (!resultText) resultText = fallbackText(events);

    const sid = findSessionId(events) ?? sessionId ?? null;
    const isError = res.code !== 0;

    await rm(dir, { recursive: true, force: true });

    return {
      sessionId: sid,
      result: resultText,
      costUsd: undefined, // codex doesn't report cost in JSONL
      turns: undefined,
      isError,
      exitCode: res.code,
      raw: {
        events: events.length,
        stderrTail: (res.stderr || "").slice(-500),
        head: events.slice(0, 3),
      },
    };
  },
};
