import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { HookEventName } from "../types.js";
import { shellCommand } from "./command.js";
import { readTextFile, writeTextFile } from "./files.js";
import { asRecord, continuationMessage, parseHookPayload } from "./payload.js";
import { DEFAULT_HOOK_TIMEOUT_MS, type HarnessAdapter, type InstallState } from "./types.js";

type JsonObject = Record<string, unknown>;

const events = { UserPromptSubmit: "user-prompt", PostToolUse: "post-tool", Stop: "stop" } as const;
/** The shell tools of Kiro: execute_pwsh on Windows, execute_bash elsewhere, shell in newer builds. */
const TOOL_MATCHER = "^(execute_bash|execute_pwsh|shell)$";
const OWN_COMMAND = / hook kiro (?:user-prompt|post-tool|stop)$/;

/**
 * Kiro CLI reads every `*.json` in `.kiro/hooks` (and `$KIRO_HOME/hooks`) as
 * a standalone hook file of schema "v1": `{ version, hooks: [{ name, trigger,
 * matcher?, action: { type: "command", command }, timeout }] }`, where
 * `timeout` counts seconds. Ours is a file of its own, so that the user's
 * files are never touched; it runs commands with cmd.exe on Windows.
 */
const fileIn = (configDir: string) => path.join(configDir, "hooks", "counterloops.json");

const isOwn = (hook: unknown): boolean => {
  const record = asRecord(hook);
  const command = asRecord(record?.action)?.command;
  return (
    typeof record?.name === "string" &&
    /^CounterLoops /.test(record.name) &&
    typeof command === "string" &&
    OWN_COMMAND.test(command.trim())
  );
};

/** The file's settings and hooks; null if there is nothing, or nothing that we wrote. */
function readFile(file: string): { settings: JsonObject; hooks: unknown[] } | null {
  const text = readTextFile(file);
  if (text === null) return null;
  if (text.trim() === "") return { settings: {}, hooks: [] };
  let settings: JsonObject | null;
  try {
    settings = asRecord(JSON.parse(text));
  } catch {
    settings = null;
  }
  const hooks = settings?.hooks;
  if (settings === null || !Array.isArray(hooks) || !hooks.some(isOwn)) {
    throw new NotOursError(`${file} was left as it is, for CounterLoops did not write it`);
  }
  return { settings, hooks };
}

class NotOursError extends Error {}

function write(file: string, settings: JsonObject): void {
  writeTextFile(file, `${JSON.stringify(settings, null, 2)}\n`);
}

export const kiroAdapter: HarnessAdapter = {
  name: "kiro",
  label: "Kiro CLI",
  events,
  note:
    "Kiro CLI runs project hooks only in a trusted workspace: trust it when asked, or pass --trust-workspace. Hook files are read by the v3 engine: add --v3 to kiro-cli chat --no-interactive.",
  parseInput: (event, payload) => parseHookPayload("kiro", event, payload),
  formatDecision(event, decision) {
    const reason = continuationMessage(event, decision);
    return reason === null ? {} : { decision: "block", reason };
  },
  projectConfigDir: (cwd) => path.join(cwd, ".kiro"),
  // Kiro ignores a KIRO_HOME that is not absolute.
  globalConfigDir: (env, home) => (env.KIRO_HOME && path.isAbsolute(env.KIRO_HOME) ? env.KIRO_HOME : path.join(home, ".kiro")),

  install(configDir, options = {}) {
    const file = fileIn(configDir);
    const existing = readFile(file);
    const command = shellCommand(options, true);
    const timeout = Math.ceil(Math.max(DEFAULT_HOOK_TIMEOUT_MS, options.timeoutMs ?? 0) / 1000);
    const ours = Object.entries(events).map(([trigger, event]: [string, HookEventName]) => ({
      name: `CounterLoops ${event}`,
      trigger,
      ...(event === "post-tool" && { matcher: TOOL_MATCHER }),
      action: { type: "command", command: `${command} hook kiro ${event}` },
      timeout,
    }));
    const settings = existing?.settings ?? {};
    const wanted = { ...settings, version: "v1", hooks: [...(existing?.hooks ?? []).filter((hook) => !isOwn(hook)), ...ours] };
    if (existing !== null && isDeepStrictEqual(wanted, settings)) return { file, changed: false };
    write(file, wanted);
    return { file, changed: true };
  },

  uninstall(configDir) {
    const file = fileIn(configDir);
    let existing;
    try {
      existing = readFile(file);
    } catch (error) {
      if (error instanceof NotOursError) return { file, changed: false };
      throw error;
    }
    if (existing === null || !existing.hooks.some(isOwn)) return { file, changed: false };
    const kept = existing.hooks.filter((hook) => !isOwn(hook));
    if (kept.length === 0) fs.rmSync(file);
    else write(file, { ...existing.settings, hooks: kept });
    return { file, changed: true };
  },

  getState(configDir): InstallState {
    let existing;
    try {
      existing = readFile(fileIn(configDir));
    } catch (error) {
      if (error instanceof NotOursError) return "absent";
      throw error;
    }
    const triggers = new Set((existing?.hooks ?? []).filter(isOwn).map((hook) => asRecord(hook)?.trigger));
    const found = Object.keys(events).filter((trigger) => triggers.has(trigger));
    if (found.length === 0) return "absent";
    return found.length === Object.keys(events).length ? "installed" : "incomplete";
  },
};
