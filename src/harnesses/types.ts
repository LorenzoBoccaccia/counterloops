import type { HarnessName, HookDecision, HookEventName, NormalizedHookInput } from "../types.js";

export interface InstallOptions {
  /**
   * Command that runs CounterLoops, written as in a shell, such as
   * `npx --yes counterloops`. This copy of it, run by node, if unset.
   */
  bin?: string;
  /** Time limit of a hook; at least, and if unset, `DEFAULT_HOOK_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Used to find the program of `bin`; `process.env` if unset. */
  env?: NodeJS.ProcessEnv;
}

export interface ChangeResult {
  /** File that holds the hooks. */
  file: string;
  /** False if it already was as wanted. */
  changed: boolean;
}

/** "incomplete" means that only some of the hooks are there. */
export type InstallState = "installed" | "incomplete" | "absent";

/** What CounterLoops has to know about one harness. */
export interface HarnessAdapter {
  readonly name: HarnessName;
  readonly label: string;
  /** The harness's own name of each event, and ours. */
  readonly events: Readonly<Record<string, HookEventName>>;
  /** What the user must do or know for the hooks to run. */
  readonly note?: string;

  /** Reads the payload of a hook; throws if it does not identify the session. */
  parseInput(event: HookEventName, payload: unknown): NormalizedHookInput;
  /** The JSON object with which the harness is told the decision. */
  formatDecision(event: HookEventName, decision: HookDecision): Record<string, unknown>;

  /** Folder with the harness's settings for the project in `cwd`. */
  projectConfigDir(cwd: string): string;
  /** Folder with the user's settings for all projects. */
  globalConfigDir(env: NodeJS.ProcessEnv, home: string): string;

  /** Adds the hooks to the settings in `configDir`, or brings them up to date. */
  install(configDir: string, options?: InstallOptions): ChangeResult;
  /** Removes the hooks, and nothing else, from the settings in `configDir`. */
  uninstall(configDir: string): ChangeResult;
  getState(configDir: string): InstallState;
}

/** Hooks must outlast the sub-harness, whose own limit is 120 s by default. */
export const DEFAULT_HOOK_TIMEOUT_MS = 180_000;
