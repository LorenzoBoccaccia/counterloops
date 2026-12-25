import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { HarnessName, HookEventName } from "../types.js";
import { shellCommand } from "./command.js";
import { readTextFile, writeTextFile } from "./files.js";
import { asRecord } from "./payload.js";
import { DEFAULT_HOOK_TIMEOUT_MS, type ChangeResult, type InstallOptions, type InstallState } from "./types.js";

type JsonObject = Record<string, unknown>;

export interface JsonHooksFormat {
  harness: HarnessName;
  fileName: string;
  events: Readonly<Record<string, HookEventName>>;
  /** Which tools the post-tool hook is for. */
  toolMatcher: string;
  /** What the harness counts `timeout` in. */
  timeoutUnitMs: number;
  /** Field for a text of our own, which the harness accepts and we recognise. */
  labelField: "statusMessage" | "name";
  /** The harness runs hooks with cmd.exe on Windows. */
  usesCmd?: boolean;
}

/**
 * Hooks in a JSON file, in the form that Claude Code, Codex and Gemini share:
 * `hooks.<event>[].hooks[]`, where the inner objects are commands.
 */
export function jsonHooks(format: JsonHooksFormat) {
  const eventNames = Object.keys(format.events);
  const ownCommand = new RegExp(` hook ${format.harness} (?:user-prompt|post-tool|stop)$`);

  const isOwn = (handler: unknown): boolean => {
    const { command, [format.labelField]: label } = asRecord(handler) ?? {};
    // With --bin the command need not contain our name, but the label does.
    return typeof command === "string" && ownCommand.test(command.trim()) && /counterloops/i.test(`${command} ${label}`);
  };
  const hasOwn = (group: unknown): boolean => handlersOf(group).some(isOwn);

  return {
    install(configDir: string, options: InstallOptions = {}): ChangeResult {
      const command = shellCommand(options, format.usesCmd);
      const timeoutMs = Math.max(DEFAULT_HOOK_TIMEOUT_MS, options.timeoutMs ?? 0);

      return updateJsonFile(path.join(configDir, format.fileName), (settings) => {
        const hooks = readHooks(settings) ?? {};
        for (const [name, event] of Object.entries(format.events)) {
          const wanted: JsonObject = {
            ...(event === "post-tool" && { matcher: format.toolMatcher }),
            hooks: [
              {
                type: "command",
                command: `${command} hook ${format.harness} ${event}`,
                timeout: Math.ceil(timeoutMs / format.timeoutUnitMs),
                [format.labelField]: `CounterLoops ${event}`,
              },
            ],
          };
          if (hooks[name] !== undefined && !Array.isArray(hooks[name])) throw new Error(`"hooks.${name}" is not an array`);
          const groups = groupsOf(hooks, name);
          const own = groups.filter(hasOwn);
          if (own.length === 1 && isDeepStrictEqual(own[0], wanted)) continue;
          hooks[name] = [...withoutOwn(groups, isOwn), wanted];
        }
        settings.hooks = hooks;
      });
    },

    uninstall(configDir: string): ChangeResult {
      const file = path.join(configDir, format.fileName);
      if (readTextFile(file) === null) return { file, changed: false };
      return updateJsonFile(file, (settings) => {
        const hooks = readHooks(settings);
        if (hooks === null) return;
        const names = Object.keys(hooks).filter((name) => groupsOf(hooks, name).some(hasOwn));
        for (const name of names) {
          const kept = withoutOwn(groupsOf(hooks, name), isOwn);
          if (kept.length > 0) hooks[name] = kept;
          else delete hooks[name];
        }
        if (names.length > 0 && Object.keys(hooks).length === 0) delete settings.hooks;
      });
    },

    getState(configDir: string): InstallState {
      const file = path.join(configDir, format.fileName);
      const hooks = readHooks(parseJsonObject(file, readTextFile(file))) ?? {};
      const found = eventNames.filter((name) => groupsOf(hooks, name).some(hasOwn));
      if (found.length === 0) return "absent";
      return found.length === eventNames.length ? "installed" : "incomplete";
    },
  };
}

/** Changes the settings in `file`, which is only written if they differ. */
export function updateJsonFile(file: string, change: (settings: JsonObject) => void): ChangeResult {
  const text = readTextFile(file);
  const settings = parseJsonObject(file, text);
  const before = structuredClone(settings);
  try {
    change(settings);
  } catch (error) {
    throw new Error(`${file} was left as it is: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (isDeepStrictEqual(settings, before)) return { file, changed: false };
  const indent = /^([ \t]+)"/m.exec(text ?? "")?.[1] ?? "  ";
  const newline = text?.includes("\r\n") ? "\r\n" : "\n";
  writeTextFile(file, `${JSON.stringify(settings, null, indent)}\n`.replaceAll("\n", newline));
  return { file, changed: true };
}

export function parseJsonObject(file: string, text: string | null): JsonObject {
  if (text === null || text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    // Gemini allows comments, which writing the file anew would lose.
    throw new Error(`${file} was left as it is, for it is not plain JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const settings = asRecord(parsed);
  if (settings === null) throw new Error(`${file} was left as it is, for it does not hold a JSON object`);
  return settings;
}

function readHooks(settings: JsonObject): JsonObject | null {
  if (settings.hooks === undefined) return null;
  const hooks = asRecord(settings.hooks);
  if (hooks === null) throw new Error('"hooks" is not an object');
  return hooks;
}

function groupsOf(hooks: JsonObject, name: string): unknown[] {
  const groups = hooks[name];
  return Array.isArray(groups) ? groups : [];
}

function handlersOf(group: unknown): unknown[] {
  const handlers = asRecord(group)?.hooks;
  return Array.isArray(handlers) ? handlers : [];
}

/** The groups without our handlers, and without groups that held nothing else. */
function withoutOwn(groups: unknown[], isOwn: (handler: unknown) => boolean): unknown[] {
  return groups.flatMap((group) => {
    const handlers = handlersOf(group);
    const kept = handlers.filter((handler) => !isOwn(handler));
    if (kept.length === handlers.length) return [group];
    return kept.length === 0 ? [] : [{ ...asRecord(group), hooks: kept }];
  });
}
