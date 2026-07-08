// providers/index.js — factory + registry of worker providers.
import { ClaudeProvider } from "./claude.js";
import { CodexProvider } from "./codex.js";
import { OpenCodeProvider } from "./opencode.js";

const REGISTRY = {
  claude: ClaudeProvider,
  codex: CodexProvider,
  opencode: OpenCodeProvider,
};

export function getProvider(name) {
  const p = REGISTRY[name];
  if (!p) {
    throw new Error(
      `Unknown provider "${name}". Known: ${Object.keys(REGISTRY).join(", ")}`
    );
  }
  return p;
}

export function listProviders() {
  return Object.keys(REGISTRY);
}
