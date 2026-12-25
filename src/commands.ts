import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { findConfigFile, loadConfig, SUB_HARNESS_NAMES } from "./config.js";
import { processHookEvent } from "./engine.js";
import { getCommitDetails, getHeadSha, getRepoRoot } from "./git.js";
import { CLI_PATH } from "./harnesses/command.js";
import { getHarnessAdapter, HARNESS_NAMES, isHarnessName, type HarnessAdapter } from "./harnesses/index.js";
import { defaultStateDir, loadSessionState } from "./state.js";
import { SUBHARNESS_GUARD_VARIABLE, summarizeCommitWithSubHarness } from "./subharness.js";
import type { HookEventName, SubHarnessName } from "./types.js";

const HOOK_EVENTS: readonly string[] = ["user-prompt", "post-tool", "stop"] satisfies HookEventName[];
/** Time that a hook gets on top of that of the sub-harness. */
const HOOK_MARGIN_MS = 60_000;

const HELP = `CounterLoops asks a coding agent, after each commit, whether the task is really complete.

Usage:
  counterloops install <harness|all> [--global | --config-dir <dir>] [--cwd <dir>] [--bin <cmd>]
  counterloops uninstall <harness|all> [--global | --config-dir <dir>] [--cwd <dir>]
  counterloops status [--global | --config-dir <dir>] [--cwd <dir>] [--session <id>]
  counterloops summarize [commit] [--cwd <dir>] [--subharness <name>]
  counterloops hook <harness> <event>

Commands:
  install     Add the hooks to a harness, for the project in the current folder
  uninstall   Remove them again, and nothing else
  status      Show the repository, the settings and where hooks are installed
  summarize   Print the summary of a commit (HEAD if unset) that the agent would get
  hook        Handle a hook: JSON on stdin, JSON on stdout. Harnesses run this

Harnesses:    ${HARNESS_NAMES.join(", ")}
Events:       ${HOOK_EVENTS.join(", ")}
Sub-harness:  ${SUB_HARNESS_NAMES.join(", ")}

Options:
  --global            Use the settings of the user instead of the project
  --config-dir <dir>  Use the harness settings in this folder only; for "all",
                      in a subfolder for each harness, such as <dir>/claude
  --cwd <dir>         Project folder, instead of the current one
  --bin <cmd>         Command that the hooks run, such as "npx --yes counterloops"
  --session <id>      Also show what is remembered of this session
  --subharness <name> Agent that writes the summary
  -h, --help          Show this help
  -v, --version       Show the version
`;

/** The surroundings of the program; those of this process where unset. */
export interface CliIo {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  home?: string;
  readStdin?: () => Promise<string>;
  /** Gets whole lines. */
  stdout?: (text: string) => void;
  /** Gets whole lines. */
  stderr?: (text: string) => void;
}

type Io = Required<CliIo>;
type Options = Partial<Record<"config-dir" | "cwd" | "bin" | "session" | "subharness", string>> & { global?: boolean };

class UsageError extends Error {}

const OPTIONS_OF: Readonly<Record<string, readonly string[]>> = {
  install: ["global", "config-dir", "cwd", "bin"],
  uninstall: ["global", "config-dir", "cwd"],
  status: ["global", "config-dir", "cwd", "session"],
  summarize: ["cwd", "subharness"],
};

/** Runs the command line `args` and resolves to the exit code. */
export async function runCli(args: readonly string[], overrides: CliIo = {}): Promise<number> {
  const io: Io = {
    env: process.env,
    cwd: process.cwd(),
    home: os.homedir(),
    readStdin,
    stdout: (text) => void process.stdout.write(`${text}\n`),
    stderr: (text) => void process.stderr.write(`${text}\n`),
    ...overrides,
  };
  if (args[0] === "hook" && !args.includes("--help") && !args.includes("-h")) {
    io.stdout(JSON.stringify(await runHookCommand(args[1] ?? "", args[2] ?? "", io)));
    return 0;
  }
  try {
    return await runCommand(args, io);
  } catch (error) {
    io.stderr(`counterloops: ${errorMessage(error)}`);
    if (!(error instanceof UsageError)) return 1;
    io.stderr("Run counterloops --help for the usage.");
    return 2;
  }
}

/**
 * Handles a hook and returns the answer for the harness. It never rejects: on
 * any problem the answer is that the agent may go on, or stop.
 */
export async function runHookCommand(harness: string, eventName: string, overrides: CliIo = {}): Promise<Record<string, unknown>> {
  const env = overrides.env ?? process.env;
  const stderr = overrides.stderr ?? ((text: string) => void process.stderr.write(`${text}\n`));
  const onWarning = (message: string) => stderr(`counterloops: ${message}`);

  let adapter: HarnessAdapter;
  try {
    adapter = getHarnessAdapter(harness);
  } catch (error) {
    onWarning(errorMessage(error));
    return {};
  }
  const allow = adapter.formatDecision("stop", { action: "allow" });
  try {
    const text = await (overrides.readStdin ?? readStdin)();
    if (env[SUBHARNESS_GUARD_VARIABLE] === "1") return allow;
    const event = HOOK_EVENTS.includes(eventName) ? (eventName as HookEventName) : adapter.events[eventName];
    if (event === undefined) throw new Error(`unknown event "${eventName}": expected ${HOOK_EVENTS.join(", ")}`);
    if (text.trim() === "") throw new Error("the hook input is empty");

    const input = adapter.parseInput(event, JSON.parse(text.replace(/^﻿/, "")));
    const config = loadConfig(input.cwd, { env, onWarning });
    const decision = await processHookEvent(input, { config, env, onWarning });
    if (config.debug) {
      const { action, reason = "none", iteration } = decision;
      onWarning(`${harness} ${event}: ${action}, reason ${reason}${iteration ? `, iteration ${iteration}` : ""}`);
    }
    return adapter.formatDecision(event, decision);
  } catch (error) {
    onWarning(`hook ignored: ${errorMessage(error)}`);
    return allow;
  }
}

async function runCommand(args: readonly string[], io: Io): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        global: { type: "boolean" },
        "config-dir": { type: "string" },
        cwd: { type: "string" },
        bin: { type: "string" },
        session: { type: "string" },
        subharness: { type: "string" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (error) {
    throw new UsageError(errorMessage(error));
  }
  const { help, version, ...options } = parsed.values;
  const [command, ...operands] = parsed.positionals;
  if (help || (command === undefined && !version)) {
    io.stdout(HELP.trimEnd());
    return help ? 0 : 2;
  }
  if (version) {
    io.stdout(readVersion());
    return 0;
  }

  const allowed = Object.hasOwn(OPTIONS_OF, command!) ? OPTIONS_OF[command!]! : null;
  if (allowed === null) throw new UsageError(`unknown command "${command}"`);
  for (const [name, value] of Object.entries(options)) {
    if (!allowed.includes(name)) throw new UsageError(`${command} has no option --${name}`);
    if (typeof value === "string" && value.trim() === "") throw new UsageError(`--${name} needs a value`);
  }
  if (options.global && options["config-dir"] !== undefined) {
    throw new UsageError("--global and --config-dir exclude each other");
  }
  const most = command === "status" ? 0 : 1;
  if (operands.length > most) throw new UsageError(`unexpected argument "${operands[most]}"`);

  const cwd = path.resolve(io.cwd, options.cwd ?? ".");
  // Installing into a mistyped folder would create it, and report success.
  if (!fs.existsSync(cwd)) throw new Error(`there is no folder ${cwd}`);
  switch (command) {
    case "install":
      return changeHooks("install", operands[0], options, cwd, io);
    case "uninstall":
      return changeHooks("uninstall", operands[0], options, cwd, io);
    case "status":
      return showStatus(options, cwd, io);
    default:
      return summarize(operands[0] ?? "HEAD", options, cwd, io);
  }
}

function changeHooks(action: "install" | "uninstall", target: string | undefined, options: Options, cwd: string, io: Io): number {
  if (target === undefined) throw new UsageError(`${action} needs a harness: ${HARNESS_NAMES.join(", ")} or all`);
  if (target !== "all" && !isHarnessName(target)) {
    throw new UsageError(`unknown harness "${target}": expected ${HARNESS_NAMES.join(", ")} or all`);
  }
  const adapters = (target === "all" ? HARNESS_NAMES : [target]).map(getHarnessAdapter);
  const timeoutMs = loadConfig(cwd, { env: io.env }).timeoutMs + HOOK_MARGIN_MS;

  let failed = false;
  const notes: string[] = [];
  for (const adapter of adapters) {
    try {
      const dir = configDirOf(adapter, options, cwd, io, target === "all");
      if (action === "install") {
        const { file, changed } = adapter.install(dir, { timeoutMs, env: io.env, ...(options.bin && { bin: options.bin }) });
        io.stdout(`${adapter.label}: ${changed ? "installed in" : "already installed in"} ${file}`);
        if (adapter.note) notes.push(`Note: ${adapter.note}`);
      } else {
        const { file, changed } = adapter.uninstall(dir);
        io.stdout(`${adapter.label}: ${changed ? "removed from" : "nothing to remove in"} ${file}`);
      }
    } catch (error) {
      failed = true;
      io.stderr(`${adapter.label}: failed: ${errorMessage(error)}`);
    }
  }
  if (action === "install" && options.bin === undefined && /[\\/]_npx[\\/]/.test(CLI_PATH)) {
    notes.push('Note: the hooks run a copy in the cache of npx, which may be cleared. Install counterloops, or use --bin "npx --yes counterloops".');
  }
  for (const note of notes) io.stdout(note);
  return failed ? 1 : 0;
}

function configDirOf(adapter: HarnessAdapter, options: Options, cwd: string, io: Io, all: boolean): string {
  if (options.global) return path.resolve(io.cwd, adapter.globalConfigDir(io.env, io.home));
  if (options["config-dir"] === undefined) return adapter.projectConfigDir(cwd);
  const dir = path.resolve(io.cwd, options["config-dir"]);
  // Otherwise Claude Code and Gemini would share a settings.json.
  return all ? path.join(dir, adapter.name) : dir;
}

function showStatus(options: Options, cwd: string, io: Io): number {
  const repoRoot = getRepoRoot(cwd);
  io.stdout(`Folder:      ${cwd}`);
  io.stdout(`Repository:  ${repoRoot ?? "none"}`);
  io.stdout(`HEAD:        ${(repoRoot && getHeadSha(repoRoot)) ?? "none"}`);

  const config = loadConfig(cwd, { env: io.env, onWarning: (message) => io.stderr(`counterloops: ${message}`) });
  io.stdout(`Config file: ${findConfigFile(cwd) ?? "none"}`);
  io.stdout("\nSettings:");
  for (const [key, value] of Object.entries({ ...config, stateDir: config.stateDir ?? defaultStateDir() })) {
    io.stdout(`  ${key}: ${typeof value === "object" ? JSON.stringify(value) : value}`);
  }

  let failed = false;
  const scopes: { title: string; from: Options; all?: boolean }[] = [];
  if (options["config-dir"] !== undefined) {
    scopes.push({ title: "--config-dir", from: options });
    scopes.push({ title: "--config-dir, subfolders", from: options, all: true });
  } else {
    if (!options.global) scopes.push({ title: "project", from: {} });
    scopes.push({ title: "global", from: { global: true } });
  }
  for (const { title, from, all = false } of scopes) {
    io.stdout(`\nHooks (${title}):`);
    for (const adapter of HARNESS_NAMES.map(getHarnessAdapter)) {
      const dir = configDirOf(adapter, from, cwd, io, all);
      try {
        const state = adapter.getState(dir);
        io.stdout(`  ${adapter.label}: ${state === "absent" ? "not installed" : `${state} (${dir})`}`);
      } catch (error) {
        failed = true;
        io.stdout(`  ${adapter.label}: unknown (${errorMessage(error)})`);
      }
    }
  }

  if (options.session !== undefined) {
    const state = repoRoot === null ? null : loadSessionState(repoRoot, options.session, config.stateDir);
    io.stdout(`\nSession ${options.session}:${state === null ? " nothing remembered" : ""}`);
    for (const [key, value] of Object.entries(state ?? {})) {
      const shown = key.endsWith("At") ? new Date(value as number).toISOString() : JSON.stringify(value);
      io.stdout(`  ${key}: ${shown}`);
    }
  }
  return failed ? 1 : 0;
}

async function summarize(revision: string, options: Options, cwd: string, io: Io): Promise<number> {
  const onWarning = (message: string) => io.stderr(`counterloops: ${message}`);
  const config = loadConfig(cwd, { env: io.env, onWarning });
  if (options.subharness !== undefined) {
    if (!(SUB_HARNESS_NAMES as readonly string[]).includes(options.subharness)) {
      throw new UsageError(`unknown sub-harness "${options.subharness}": expected ${SUB_HARNESS_NAMES.join(", ")}`);
    }
    config.subHarness = options.subharness as SubHarnessName;
  }
  const repoRoot = getRepoRoot(cwd);
  if (repoRoot === null) throw new Error(`${cwd} is not in a git repository`);
  const commit = getCommitDetails(repoRoot, null, revision, config.diffMaxChars);
  io.stdout(await summarizeCommitWithSubHarness(commit, config, { cwd: repoRoot, env: io.env, onWarning }));
  return 0;
}

export function readVersion(): string {
  const file = new URL("../package.json", import.meta.url);
  return (JSON.parse(fs.readFileSync(file, "utf8")) as { version: string }).version;
}

async function readStdin(): Promise<string> {
  // Someone trying the command by hand would otherwise wait forever.
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
