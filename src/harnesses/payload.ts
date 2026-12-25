import type { HarnessName, HookDecision, HookEventName, NormalizedHookInput } from "../types.js";

/**
 * Reads a payload with the field names of Claude Code, which Codex and Gemini
 * share, and which our plugins for OpenCode and pi use as well.
 */
export function parseHookPayload(harness: HarnessName, event: HookEventName, payload: unknown): NormalizedHookInput {
  const record = asRecord(payload);
  if (record === null) throw new Error("the hook input is not a JSON object");
  const sessionId = asText(record.session_id);
  // Sessions without an id would share, and spoil, each other's state.
  if (sessionId === undefined) throw new Error("the hook input has no session_id");

  const prompt = asText(record.prompt);
  const toolName = asText(record.tool_name);
  const toolCommand = readCommand(record.tool_input);
  const toolSucceeded = event === "post-tool" ? readSuccess(record) : undefined;
  const transcriptPath = asText(record.transcript_path);
  const stopHookActive = record.stop_hook_active;
  return {
    harness,
    event,
    sessionId,
    cwd: asText(record.cwd) ?? process.cwd(),
    ...(prompt !== undefined && { prompt }),
    ...(toolName !== undefined && { toolName }),
    ...(toolCommand !== undefined && { toolCommand }),
    ...(toolSucceeded !== undefined && { toolSucceeded }),
    ...(transcriptPath !== undefined && { transcriptPath }),
    ...(typeof stopHookActive === "boolean" && { stopHookActive }),
    raw: payload,
  };
}

/** The message for the agent if this decision sends it back to work, else null. */
export function continuationMessage(event: HookEventName, decision: HookDecision): string | null {
  return event === "stop" && decision.action === "block" ? decision.message ?? null : null;
}

function readCommand(toolInput: unknown): string | undefined {
  if (typeof toolInput === "string") return asText(toolInput);
  const command = asRecord(toolInput)?.command;
  if (Array.isArray(command)) return asText(command.filter((word) => typeof word === "string").join(" "));
  return asText(command);
}

/** Whether the tool succeeded, or undefined if the payload does not say. */
function readSuccess(record: Record<string, unknown>): boolean | undefined {
  const response = asRecord(record.tool_response) ?? {};
  // Kiro sends the output as text in tool_response, and its status here.
  const details = asRecord(record.tool_response_details) ?? {};
  const result = asRecord(details.result) ?? {};
  for (const source of [record, response, details]) {
    if (source.is_error === true || source.isError === true || source.success === false || source.error) return false;
  }
  if (response.interrupted === true) return false;
  const exitCode = response.exit_code ?? response.exitCode ?? result.exit_code ?? result.exitCode;
  if (typeof exitCode === "number") return exitCode === 0;
  return record.is_error === false || response.is_error === false || response.success === true || details.success === true
    ? true
    : undefined;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function asText(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}
