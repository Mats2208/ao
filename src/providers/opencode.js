// providers/opencode.js — OpenCode CLI headless worker.
// Verified flags (opencode 1.17.15):
//   new:    opencode run "<prompt>" --format json --auto --dir <cwd> [-m provider/model]
//   resume: opencode run "<prompt>" --format json --session <id> --dir <cwd>
// --format json streams JSONL events (session id + assistant messages). --auto
// auto-approves permissions so it doesn't hang headless.
//
// NOTE on readonly: OpenCode has no simple read-only flag (it'd need a custom
// agent via `opencode agent create --permissions read,glob,grep`). For MVP both
// postures run with --auto; strict read-only isolation for opencode is v1.
import { runStreaming } from "../util/spawn.js";
import { tryParseJson, findSessionId, findLastAssistantText, fallbackText, normalizeOpenCodeEvent } from "../util/parse.js";

export const OpenCodeProvider = {
  name: "opencode",

  async run({
    prompt,
    cwd,
    sessionId,
    model,
    sandbox = "workspace-write",
    env,
    timeoutMs = 10 * 60 * 1000,
    onEvent,
  }) {
    const args = ["run", "--format", "json", "--auto", "--dir", cwd];
    if (sessionId) args.push("--session", sessionId);
    if (model) args.push("-m", model);
    args.push(prompt); // positional, safe via spawn (no shell)

    const events = [];
    const emit = (ev) => { if (onEvent) try { onEvent(ev); } catch {} };

    const res = await runStreaming("opencode", args, { env, timeoutMs }, (line) => {
      const o = tryParseJson(line);
      if (!o) return;
      events.push(o);
      for (const ev of normalizeOpenCodeEvent(o)) emit(ev);
    });

    const sid = findSessionId(events) ?? sessionId ?? null;
    const resultText = findLastAssistantText(events) || fallbackText(events);
    const isError = res.code !== 0;

    return {
      sessionId: sid,
      result: resultText,
      costUsd: undefined,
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
