// pty.js — spawn a REAL interactive CLI agent inside a pseudo-terminal.
// This is what makes a "real console": the agent's full TUI (claude/opencode/codex)
// runs attached to a PTY, so native slash-commands (/mcps, /skills), model menus,
// and interactive prompts all work exactly as in a terminal.
import { spawn as ptySpawn } from "node-pty";

/** Build the interactive argv for a provider's TUI. */
export function interactiveArgs(provider, { model } = {}) {
  switch (provider) {
    case "claude":
      return model ? ["--model", model] : [];
    case "opencode":
      return model ? ["-m", model] : [];
    case "codex":
      return model ? ["-m", model] : [];
    default:
      return [];
  }
}

/**
 * Spawn a provider's interactive TUI in a PTY.
 * @param {{provider:string, cwd:string, model?:string, cols?:number, rows?:number, env?:Record<string,string>}} opts
 * @returns {import("node-pty").IPty}
 */
export function spawnAgentPty({ provider, cwd, model, cols = 100, rows = 28, env }) {
  const file = provider; // 'claude' | 'opencode' | 'codex' on PATH
  const args = interactiveArgs(provider, { model });
  return ptySpawn(file, args, {
    name: "xterm-256color",
    cols,
    rows,
    cwd,
    env: env ?? process.env,
  });
}
