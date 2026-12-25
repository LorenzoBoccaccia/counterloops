import fs from "node:fs";
import path from "node:path";
import { getRepoRoot } from "./git.js";
import type { CounterLoopsConfig, SubHarnessName } from "./types.js";

export const CONFIG_FILE_NAME = ".counterloops.json";

export const DEFAULT_CONFIG: Readonly<CounterLoopsConfig> = Object.freeze({
  subHarness: "auto",
  maxIterations: 5,
  timeoutMs: 120_000,
  diffMaxChars: 16_000,
  enabled: true,
  debug: false,
});

export const SUB_HARNESS_NAMES: readonly SubHarnessName[] = [
  "claude",
  "codex",
  "gemini",
  "opencode",
  "pi",
  "auto",
  "custom",
];

/** Set to 1 to let `.counterloops.json` choose the program to run and its arguments. */
export const ALLOW_REPO_COMMAND_VARIABLE = "COUNTERLOOPS_ALLOW_REPO_CMD";

const ENV_KEYS = {
  subHarness: "COUNTERLOOPS_SUBHARNESS",
  subHarnessCommand: "COUNTERLOOPS_SUBHARNESS_CMD",
  subHarnessArgs: "COUNTERLOOPS_SUBHARNESS_ARGS",
  maxIterations: "COUNTERLOOPS_MAX_ITERATIONS",
  timeoutMs: "COUNTERLOOPS_TIMEOUT_MS",
  diffMaxChars: "COUNTERLOOPS_DIFF_MAX_CHARS",
  stateDir: "COUNTERLOOPS_STATE_DIR",
  enabled: "COUNTERLOOPS_ENABLED",
  debug: "COUNTERLOOPS_DEBUG",
} as const satisfies Partial<Record<keyof CounterLoopsConfig, string>>;

export interface LoadConfigOptions {
  /** Environment to read; `process.env` if unset. */
  env?: NodeJS.ProcessEnv;
  /** Told about each setting that was ignored because it is invalid. */
  onWarning?: (message: string) => void;
}

/** Path of the config file that applies to `cwd`: its own, else the repo root's. */
export function findConfigFile(cwd: string): string | null {
  const local = path.resolve(cwd, CONFIG_FILE_NAME);
  if (fs.existsSync(local)) return local;
  const root = getRepoRoot(cwd);
  if (root === null) return null;
  const shared = path.join(root, CONFIG_FILE_NAME);
  return fs.existsSync(shared) ? shared : null;
}

/**
 * Loads the settings that apply to `cwd`. It never throws: a hook must not
 * break its harness over a bad setting, so invalid ones are reported to
 * `onWarning` and the next lower layer's value is kept.
 *
 * The file comes with the repository, which may be anyone's, so what it says
 * about the program to run and its arguments is ignored unless the user set
 * COUNTERLOOPS_ALLOW_REPO_CMD. A command in the environment is used unless
 * COUNTERLOOPS_SUBHARNESS names another reviewer.
 */
export function loadConfig(cwd: string, options: LoadConfigOptions = {}): CounterLoopsConfig {
  const env = options.env ?? process.env;
  const warn = options.onWarning ?? (() => {});
  const config: CounterLoopsConfig = { ...DEFAULT_CONFIG };

  const file = findConfigFile(cwd);
  if (file !== null) {
    const settings = readConfigFile(file, warn);
    if (parseEnvValue("enabled", env[ALLOW_REPO_COMMAND_VARIABLE]?.trim() ?? "") !== true) {
      for (const key of ["subHarnessCommand", "subHarnessArgs"]) {
        if (settings[key] === undefined) continue;
        warn(`Ignored ${key} in ${file}: set ${ALLOW_REPO_COMMAND_VARIABLE}=1 to trust it`);
        delete settings[key];
      }
    }
    applySettings(config, settings, path.dirname(file), (key) => `${key} in ${file}`, warn);
  }

  const fromEnv: Record<string, unknown> = {};
  for (const [key, name] of Object.entries(ENV_KEYS)) {
    const value = env[name]?.trim();
    if (value) fromEnv[key] = parseEnvValue(key, value);
  }
  if (fromEnv.subHarnessCommand !== undefined) fromEnv.subHarness ??= "custom";
  applySettings(config, fromEnv, cwd, (key) => ENV_KEYS[key as keyof typeof ENV_KEYS], warn);
  return config;
}

function readConfigFile(file: string, warn: (message: string) => void): Record<string, unknown> {
  try {
    // Windows editors may add a byte order mark, which JSON.parse rejects.
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    warn(`Ignored ${file}: it must hold a JSON object`);
  } catch (error) {
    warn(`Ignored ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return {};
}

function parseEnvValue(key: string, value: string): unknown {
  switch (key) {
    case "maxIterations":
    case "timeoutMs":
    case "diffMaxChars":
      return Number(value);
    case "enabled":
    case "debug":
      if (/^(1|true|yes|on)$/i.test(value)) return true;
      if (/^(0|false|no|off)$/i.test(value)) return false;
      return value;
    case "subHarness":
      return value.toLowerCase();
    case "subHarnessArgs":
      try {
        return JSON.parse(value);
      } catch {
        return value;
      }
    default:
      return value;
  }
}

/** Copies the valid settings of `source` into `config`. */
function applySettings(
  config: CounterLoopsConfig,
  source: Record<string, unknown>,
  baseDir: string,
  describe: (key: string) => string,
  warn: (message: string) => void,
): void {
  const take = <T>(key: string, valid: (value: unknown) => value is T, expected: string): T | undefined => {
    const value = source[key];
    if (value === undefined) return undefined;
    if (valid(value)) return value;
    warn(`Ignored ${describe(key)}: expected ${expected}`);
    return undefined;
  };

  config.subHarness = take("subHarness", isSubHarness, `one of ${SUB_HARNESS_NAMES.join(", ")}`) ?? config.subHarness;
  config.maxIterations = take("maxIterations", isPositiveInteger, "a positive integer") ?? config.maxIterations;
  config.timeoutMs = take("timeoutMs", isPositiveInteger, "a positive integer") ?? config.timeoutMs;
  config.diffMaxChars = take("diffMaxChars", isPositiveInteger, "a positive integer") ?? config.diffMaxChars;
  config.enabled = take("enabled", isBoolean, "true or false") ?? config.enabled;
  config.debug = take("debug", isBoolean, "true or false") ?? config.debug;

  const command = take("subHarnessCommand", isText, "a non-empty string");
  if (command !== undefined) config.subHarnessCommand = command;
  const args = take("subHarnessArgs", isStringArray, "a JSON array of strings");
  if (args !== undefined) config.subHarnessArgs = [...args];
  const stateDir = take("stateDir", isText, "a non-empty string");
  if (stateDir !== undefined) config.stateDir = path.resolve(baseDir, stateDir);
}

function isSubHarness(value: unknown): value is SubHarnessName {
  return (SUB_HARNESS_NAMES as readonly unknown[]).includes(value);
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}
