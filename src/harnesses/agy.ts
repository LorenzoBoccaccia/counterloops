import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { HookEventName, NormalizedHookInput } from "../types.js";
import { shellCommand } from "./command.js";
import { readTextFile } from "./files.js";
import { parseJsonObject, updateJsonFile } from "./json-hooks.js";
import { asRecord, asText, continuationMessage } from "./payload.js";
import { DEFAULT_HOOK_TIMEOUT_MS, type ChangeResult, type HarnessAdapter, type InstallOptions, type InstallState } from "./types.js";

type JsonObject = Record<string, unknown>;

const FILE_NAME = "hooks.json";
const HOOK_KEY = "counterloops";
const TOOL_MATCHER = "run_command";
const OWN_COMMAND = / hook agy (?:user-prompt|post-tool|stop)$/;

const events = {
  PreInvocation: "user-prompt",
  PostToolUse: "post-tool",
  Stop: "stop",
} as const;

const EVENT_NAMES = Object.keys(events) as readonly (keyof typeof events)[];

export const agyAdapter: HarnessAdapter = {
  name: "agy",
  label: "Antigravity",
  events,
  note: "Antigravity runs project hooks only in a trusted folder. Restart Antigravity after installing or changing hooks.",
  parseInput: parseAgyPayload,
  formatDecision(event, decision) {
    const reason = continuationMessage(event, decision);
    return reason === null ? {} : { decision: "continue", reason };
  },
  projectConfigDir: (cwd) => path.join(cwd, ".agents"),
  globalConfigDir: (_env, home) => path.join(home, ".gemini", "config"),
  install(configDir: string, options: InstallOptions = {}): ChangeResult {
    const command = shellCommand(options, true);
    const timeout = Math.ceil(Math.max(DEFAULT_HOOK_TIMEOUT_MS, options.timeoutMs ?? 0) / 1000);

    return updateJsonFile(path.join(configDir, FILE_NAME), (settings) => {
      const entry = readEntry(settings) ?? {};
      for (const [name, event] of Object.entries(events)) {
        if (entry[name] !== undefined && !Array.isArray(entry[name])) {
          throw new Error(`"${HOOK_KEY}.${name}" is not an array`);
        }
        const handler: JsonObject = {
          type: "command",
          command: `${command} hook agy ${event}`,
          timeout,
        };
        if (event === "post-tool") {
          const wanted: JsonObject = { matcher: TOOL_MATCHER, hooks: [handler] };
          const groups = arrayOf(entry, name);
          const own = groups.filter(hasOwnGroup);
          if (own.length === 1 && isDeepStrictEqual(own[0], wanted)) continue;
          entry[name] = [...withoutOwnGrouped(groups), wanted];
        } else {
          const handlers = arrayOf(entry, name);
          const own = handlers.filter(isOwnHandler);
          if (own.length === 1 && isDeepStrictEqual(own[0], handler)) continue;
          entry[name] = [...handlers.filter((item) => !isOwnHandler(item)), handler];
        }
      }
      settings[HOOK_KEY] = entry;
    });
  },
  uninstall(configDir: string): ChangeResult {
    const file = path.join(configDir, FILE_NAME);
    if (readTextFile(file) === null) return { file, changed: false };
    return updateJsonFile(file, (settings) => {
      const entry = readEntry(settings);
      if (entry === null) return;
      let removed = false;
      for (const name of Object.keys(entry)) {
        const items = arrayOf(entry, name);
        if (name === "PostToolUse") {
          if (!items.some(hasOwnGroup)) continue;
          const kept = withoutOwnGrouped(items);
          if (kept.length > 0) entry[name] = kept;
          else delete entry[name];
          removed = true;
        } else if (items.some(isOwnHandler)) {
          const kept = items.filter((item) => !isOwnHandler(item));
          if (kept.length > 0) entry[name] = kept;
          else delete entry[name];
          removed = true;
        }
      }
      if (removed && Object.keys(entry).length === 0) delete settings[HOOK_KEY];
    });
  },
  getState(configDir: string): InstallState {
    const file = path.join(configDir, FILE_NAME);
    const entry = readEntry(parseJsonObject(file, readTextFile(file))) ?? {};
    const found = EVENT_NAMES.filter((name) => {
      const items = arrayOf(entry, name);
      return name === "PostToolUse" ? items.some(hasOwnGroup) : items.some(isOwnHandler);
    });
    if (found.length === 0) return "absent";
    return found.length === EVENT_NAMES.length ? "installed" : "incomplete";
  },
};

/** Reads Antigravity's camelCase protojson hook payload. */
function parseAgyPayload(event: HookEventName, payload: unknown): NormalizedHookInput {
  const record = asRecord(payload);
  if (record === null) throw new Error("the hook input is not a JSON object");
  const sessionId = asText(record.conversationId);
  if (sessionId === undefined) throw new Error("the hook input has no conversationId");

  // PreInvocation fires before every model round; only the first round starts a new turn.
  const isInitialInvocation =
    (record.invocationNum === undefined || record.invocationNum === 0) && record.continuationActive !== true;
  const prompt = event === "user-prompt" && isInitialInvocation ? asText(record.lastUserInput) : undefined;

  const toolCall = event === "post-tool" ? asRecord(record.toolCall) : null;
  const toolName = asText(toolCall?.name);
  const toolCommand = readAgyCommand(asRecord(toolCall?.args));
  const toolSucceeded = event === "post-tool" ? readAgySuccess(record) : undefined;
  const transcriptPath = asText(record.transcriptPath);
  const stopHookActive = record.continuationActive;

  return {
    harness: "agy",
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

function readAgyCommand(args: Record<string, unknown> | null): string | undefined {
  if (args === null) return undefined;
  const command = args.CommandLine ?? args.commandLine ?? args.command;
  if (Array.isArray(command)) return asText(command.filter((word) => typeof word === "string").join(" "));
  return asText(command);
}

function readAgySuccess(record: Record<string, unknown>): boolean | undefined {
  if (record.isError === true || record.success === false || record.error) return false;
  if (record.isError === false || record.success === true) return true;
  return undefined;
}

function readEntry(settings: JsonObject): JsonObject | null {
  if (settings[HOOK_KEY] === undefined) return null;
  const entry = asRecord(settings[HOOK_KEY]);
  if (entry === null) throw new Error(`"${HOOK_KEY}" is not an object`);
  return entry;
}

function arrayOf(entry: JsonObject, name: string): unknown[] {
  const items = entry[name];
  return Array.isArray(items) ? items : [];
}

function handlersOf(group: unknown): unknown[] {
  const handlers = asRecord(group)?.hooks;
  return Array.isArray(handlers) ? handlers : [];
}

function isOwnHandler(handler: unknown): boolean {
  const command = asRecord(handler)?.command;
  return typeof command === "string" && OWN_COMMAND.test(command.trim());
}

function hasOwnGroup(group: unknown): boolean {
  return handlersOf(group).some(isOwnHandler);
}

function withoutOwnGrouped(groups: unknown[]): unknown[] {
  return groups.flatMap((group) => {
    const handlers = handlersOf(group);
    const kept = handlers.filter((handler) => !isOwnHandler(handler));
    if (kept.length === handlers.length) return [group];
    return kept.length === 0 ? [] : [{ ...asRecord(group), hooks: kept }];
  });
}
