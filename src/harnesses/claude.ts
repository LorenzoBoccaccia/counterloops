import path from "node:path";
import { jsonHooks } from "./json-hooks.js";
import { continuationMessage, parseHookPayload } from "./payload.js";
import type { HarnessAdapter } from "./types.js";

const events = { UserPromptSubmit: "user-prompt", PostToolUse: "post-tool", Stop: "stop" } as const;

export const claudeAdapter: HarnessAdapter = {
  name: "claude",
  label: "Claude Code",
  events,
  parseInput: (event, payload) => parseHookPayload("claude", event, payload),
  formatDecision(event, decision) {
    const reason = continuationMessage(event, decision);
    return reason === null ? {} : { decision: "block", reason };
  },
  projectConfigDir: (cwd) => path.join(cwd, ".claude"),
  globalConfigDir: (env, home) => env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"),
  ...jsonHooks({
    harness: "claude",
    fileName: "settings.json",
    events,
    toolMatcher: "Bash|PowerShell|mcp__.*",
    timeoutUnitMs: 1000,
    labelField: "statusMessage",
  }),
};
