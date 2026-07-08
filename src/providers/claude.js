// providers/claude.js — Claude Code headless worker (streaming).
// `claude -p --output-format stream-json [--resume <id>] --permission-mode <m>
//   --allowedTools "..." --disallowedTools "..." --max-turns N --model M`
// Prompt via stdin. stdout is JSONL events; we normalize each to our event
// schema (onEvent) AND capture the final `result` event for session_id/cost.
import { runStreaming } from "../util/spawn.js";
import { tryParseJson, normalizeClaudeEvent } from "../util/parse.js";

// Conservative toolsets per sandbox posture. Workers that touch untrusted
// input should run readonly; code-editing workers run workspace-write.
const PRESETS = {
  "workspace-write": {
    permissionMode: "acceptEdits",
    allow: ["Read", "Edit", "Write", "Grep", "Glob", "Bash"],
    deny: [
      "Bash(rm:*)",
      "Bash(git push:*)",
      "Bash(git reset --hard:*)",
      "Bash(git clean:*)",
      "Bash(sudo:*)",
      "Bash(curl:*)",
      "Bash(wget:*)",
      "WebFetch",
      "WebSearch",
    ],
  },
  readonly: {
    permissionMode: "default",
    allow: ["Read", "Grep", "Glob"],
    deny: ["Edit", "Write", "Bash", "WebFetch", "WebSearch"],
  },
};

export const ClaudeProvider = {
  name: "claude",

  /**
   * @param {{
   *   prompt: string, cwd: string, sessionId?: string, model?: string,
   *   sandbox?: "workspace-write"|"readonly", maxTurns?: number,
   *   allow?: string[], deny?: string[], env?: Record<string,string>,
   *   timeoutMs?: number, onEvent?: (ev:object)=>void,
   * }} opts
   */
  async run(opts) {
    const {
      prompt,
      cwd,
      sessionId,
      model,
      sandbox = "workspace-write",
      maxTurns = 40,
      allow,
      deny,
      env,
      timeoutMs = 10 * 60 * 1000,
      onEvent,
    } = opts;

    const preset = PRESETS[sandbox] ?? PRESETS["workspace-write"];
    const allowList = allow ?? preset.allow;
    const denyList = deny ?? preset.deny;

    const args = ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", preset.permissionMode];
    if (sessionId) args.push("--resume", sessionId);
    if (model) args.push("--model", model);
    if (Number.isFinite(maxTurns)) args.push("--max-turns", String(maxTurns));
    if (allowList.length) args.push("--allowedTools", allowList.join(" "));
    if (denyList.length) args.push("--disallowedTools", denyList.join(" "));

    let resultEvent = null;
    let initSessionId = null;
    const emit = (ev) => { if (onEvent) try { onEvent(ev); } catch {} };

    const res = await runStreaming("claude", args, { cwd, stdin: prompt, env, timeoutMs }, (line) => {
      const o = tryParseJson(line);
      if (!o) return;
      if (o.type === "result") resultEvent = o;
      if (o.type === "system" && o.subtype === "init" && o.session_id) initSessionId = o.session_id;
      for (const ev of normalizeClaudeEvent(o)) emit(ev);
    });

    const isError = res.code !== 0 || resultEvent?.is_error === true;

    return {
      sessionId: resultEvent?.session_id ?? initSessionId ?? null,
      result: (typeof resultEvent?.result === "string" ? resultEvent.result : "") || (res.stderr || ""),
      costUsd: typeof resultEvent?.total_cost_usd === "number" ? resultEvent.total_cost_usd : undefined,
      turns: resultEvent?.num_turns,
      isError,
      exitCode: res.code,
      raw: resultEvent ?? { stdoutTail: res.stdout.slice(-500), stderr: res.stderr },
    };
  },
};
