import path from "node:path";
import { parseHookPayload } from "./payload.js";
import { formatPluginDecision, pluginFile } from "./plugin-file.js";
import type { HarnessAdapter } from "./types.js";

const PLUGIN_BODY = `export const CounterLoops = async ({ client, directory }: any) => {
  // Set for the agent that summarizes a commit, which must not be reviewed itself.
  if (process.env.COUNTERLOOPS_SUBHARNESS === "1") return {};

  /** Agent and model of each session, without which a new prompt gets the default ones. */
  const choices = new Map<string, { agent?: string; model?: unknown }>();
  const aborted = new Set<string>();
  const reviews = new Map<string, AbortController>();

  const stop = async (sessionID: string) => {
    if (aborted.delete(sessionID) || reviews.has(sessionID)) return;
    const review = new AbortController();
    reviews.set(sessionID, review);
    try {
      // The session of a sub-agent has a parent, which is the one to be reviewed.
      const session = await client.session.get({ path: { id: sessionID } });
      if (session?.data?.parentID) return;
      const decision = await runHook("stop", { session_id: sessionID, cwd: directory }, review.signal);
      if (decision?.action !== "block" || !decision.message || review.signal.aborted) return;
      await client.session.promptAsync({
        path: { id: sessionID },
        body: { ...choices.get(sessionID), parts: [{ type: "text", text: decision.message }] },
      });
    } catch {
      // Without a review, the session stays idle.
    } finally {
      if (reviews.get(sessionID) === review) reviews.delete(sessionID);
    }
  };

  return {
    "chat.message": async (input: any, output: any) => {
      const sessionID = input.sessionID;
      const { agent, model } = output.message ?? {};
      choices.set(sessionID, { ...(agent && { agent }), ...(model && { model }) });
      aborted.delete(sessionID);
      // The user did not wait for the review, which is about the previous request.
      reviews.get(sessionID)?.abort();
      reviews.delete(sessionID);
      const prompt = (output.parts ?? [])
        .filter((part: any) => part.type === "text" && !part.synthetic && !part.ignored)
        .map((part: any) => part.text)
        .join("\\n");
      await runHook("user-prompt", { session_id: sessionID, cwd: directory, prompt });
    },

    "tool.execute.after": async (input: any, output: any) => {
      const command = input.args?.command;
      if (typeof command !== "string") return;
      await runHook("post-tool", {
        session_id: input.sessionID,
        cwd: directory,
        tool_name: input.tool,
        tool_input: { command },
        tool_response: { exit_code: output?.metadata?.exit },
      });
    },

    event: async ({ event }: any) => {
      const sessionID = event.properties?.sessionID;
      if (!sessionID) return;
      if (event.type === "session.error" && event.properties.error?.name === "MessageAbortedError") aborted.add(sessionID);
      if (event.type === "session.idle") await stop(sessionID);
    },
  };
};
`;

export const opencodeAdapter: HarnessAdapter = {
  name: "opencode",
  label: "OpenCode",
  events: { "chat.message": "user-prompt", "tool.execute.after": "post-tool", "session.idle": "stop" },
  note: "This plugin is for OpenCode 1; OpenCode 2 does not load it. Restart OpenCode to load it.",
  parseInput: (event, payload) => parseHookPayload("opencode", event, payload),
  formatDecision: formatPluginDecision,
  projectConfigDir: (cwd) => path.join(cwd, ".opencode"),
  globalConfigDir: (env, home) =>
    env.OPENCODE_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "opencode"),
  ...pluginFile("opencode", "plugins", PLUGIN_BODY),
};
