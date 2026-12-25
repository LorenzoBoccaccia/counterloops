import path from "node:path";
import { jsonHooks } from "./json-hooks.js";
import { continuationMessage, parseHookPayload } from "./payload.js";
import type { HarnessAdapter } from "./types.js";

const events = { BeforeAgent: "user-prompt", AfterTool: "post-tool", AfterAgent: "stop" } as const;

export const geminiAdapter: HarnessAdapter = {
  name: "gemini",
  label: "Gemini CLI",
  events,
  note: "Gemini runs project hooks only in a trusted folder.",
  parseInput: (event, payload) => parseHookPayload("gemini", event, payload),
  formatDecision(event, decision) {
    const reason = continuationMessage(event, decision);
    return reason === null ? {} : { decision: "deny", reason };
  },
  projectConfigDir: (cwd) => path.join(cwd, ".gemini"),
  globalConfigDir: (env, home) => path.join(env.GEMINI_CLI_HOME || home, ".gemini"),
  ...jsonHooks({
    harness: "gemini",
    fileName: "settings.json",
    events,
    toolMatcher: "run_shell_command|mcp_.*",
    timeoutUnitMs: 1,
    labelField: "name",
  }),
};
