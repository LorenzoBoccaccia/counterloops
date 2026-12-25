import path from "node:path";
import { jsonHooks } from "./json-hooks.js";
import { continuationMessage, parseHookPayload } from "./payload.js";
import type { HarnessAdapter } from "./types.js";

const events = { UserPromptSubmit: "user-prompt", PostToolUse: "post-tool", Stop: "stop" } as const;

export const codexAdapter: HarnessAdapter = {
  name: "codex",
  label: "Codex CLI",
  events,
  note: "Codex skips new or changed hooks until you trust them: run /hooks in Codex. Project hooks also need a trusted project.",
  parseInput: (event, payload) => parseHookPayload("codex", event, payload),
  formatDecision(event, decision) {
    const reason = continuationMessage(event, decision);
    return reason === null ? {} : { decision: "block", reason };
  },
  projectConfigDir: (cwd) => path.join(cwd, ".codex"),
  globalConfigDir: (env, home) => env.CODEX_HOME || path.join(home, ".codex"),
  ...jsonHooks({
    harness: "codex",
    fileName: "hooks.json",
    events,
    toolMatcher: "Bash|mcp__.*",
    timeoutUnitMs: 1000,
    labelField: "statusMessage",
    usesCmd: true,
  }),
};
