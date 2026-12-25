import path from "node:path";
import { parseHookPayload } from "./payload.js";
import { formatPluginDecision, pluginFile } from "./plugin-file.js";
import type { HarnessAdapter } from "./types.js";

const EXTENSION_BODY = `export default function counterloops(pi: any) {
  // Set for the agent that summarizes a commit, which must not be reviewed itself.
  if (process.env.COUNTERLOOPS_SUBHARNESS === "1") return;

  let review: AbortController | undefined;
  const base = (ctx: any) => ({
    session_id: ctx.sessionManager.getSessionId(),
    transcript_path: ctx.sessionManager.getSessionFile(),
    cwd: ctx.cwd,
  });

  pi.on("input", async (event: any, ctx: any) => {
    // Messages of extensions, such as the one below, are not the user's.
    if (event.source === "extension") return;
    // The user did not wait for the review, which is about the previous request.
    review?.abort();
    await runHook("user-prompt", { ...base(ctx), prompt: event.text });
  });

  pi.on("tool_result", async (event: any, ctx: any) => {
    const command = event.input?.command;
    if (typeof command !== "string") return;
    await runHook("post-tool", {
      ...base(ctx),
      tool_name: event.toolName,
      tool_input: { command },
      is_error: event.isError === true,
    });
  });

  pi.on("agent_end", async (event: any, ctx: any) => {
    // After an error pi may try again, and after an abort the user wants it to stop.
    const last = [...(event.messages ?? [])].reverse().find((message: any) => message.role === "assistant");
    if (last?.stopReason === "aborted" || last?.stopReason === "error") return;

    const current = new AbortController();
    review = current;
    const decision = await runHook("stop", base(ctx), current.signal);
    if (decision?.action !== "block" || !decision.message || current.signal.aborted) return;
    pi.sendUserMessage(decision.message, { deliverAs: "followUp" });
    // It is queued a moment later, and pi looks at the queue once this returns.
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  pi.on("session_shutdown", () => review?.abort());
}
`;

export const piAdapter: HarnessAdapter = {
  name: "pi",
  label: "Pi",
  events: { input: "user-prompt", tool_result: "post-tool", agent_end: "stop" },
  note: "Pi loads project extensions only in a trusted project. Run /reload or restart pi to load it.",
  parseInput: (event, payload) => parseHookPayload("pi", event, payload),
  formatDecision: formatPluginDecision,
  projectConfigDir: (cwd) => path.join(cwd, ".pi"),
  globalConfigDir: (env, home) => env.PI_CODING_AGENT_DIR || path.join(home, ".pi", "agent"),
  ...pluginFile("pi", "extensions", EXTENSION_BODY),
};
