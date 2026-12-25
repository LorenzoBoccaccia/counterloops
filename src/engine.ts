import fs from "node:fs";
import { loadConfig } from "./config.js";
import {
  commandLooksLikeGitCommit,
  detectNewCommit,
  getCommitDetails,
  getHeadSha,
  getRecentCommitBaseline,
  getRepoRoot,
} from "./git.js";
import { createInitialState, loadSessionState, saveSessionState } from "./state.js";
import {
  SUBHARNESS_GUARD_VARIABLE,
  summarizeCommitWithSubHarness,
  warnOnStderr,
  type SubHarnessRunner,
} from "./subharness.js";
import type { CommitDetails, CounterLoopsConfig, HookDecision, NormalizedHookInput, SessionState } from "./types.js";

const PROMPT_START = "The user asked <user>";
const PROMPT_MIDDLE = "</user> The commit does <commit>";
const UNKNOWN_REQUEST = "(unknown user request)";
/** A commit made longer ago was not made by the tool call that just ended. */
const RECENT_COMMIT_MS = 10 * 60_000;

export interface EngineOptions {
  /** `process.env` if unset. */
  env?: NodeJS.ProcessEnv;
  /** Settings; loaded for the input's `cwd` if unset. */
  config?: CounterLoopsConfig;
  /** Runs the sub-harness; a real process if unset. */
  runner?: SubHarnessRunner;
  /** Told about problems that were worked around; written to stderr if unset. */
  onWarning?: (message: string) => void;
}

/** The message that sends the agent back to check its work. Its wording is fixed. */
export function formatVerificationPrompt(lastUserMessage: string, commitParagraph: string): string {
  return `The user asked <user>${lastUserMessage}</user> The commit does <commit>${commitParagraph}</commit> is the task really complete? `;
}

/** Tells whether a prompt is one of ours, which some harnesses submit as the user's. */
export function isCounterLoopsPrompt(text: string): boolean {
  const trimmed = text.trimStart();
  return trimmed.startsWith(PROMPT_START) && trimmed.includes(PROMPT_MIDDLE);
}

/** Routes a hook to its handler. It never rejects: a hook must not break its harness. */
export async function processHookEvent(input: NormalizedHookInput, options: EngineOptions = {}): Promise<HookDecision> {
  try {
    switch (input.event) {
      case "user-prompt":
        return handleUserPrompt(input, options);
      case "post-tool":
        return handlePostToolUse(input, options);
      case "stop":
        return await handleStop(input, options);
      default:
        return { action: "allow", reason: "unknown-event" };
    }
  } catch (error) {
    // This includes state that cannot be saved: blocking without counting
    // the iteration could go on forever.
    (options.onWarning ?? warnOnStderr)(`${input.event} hook failed: ${errorMessage(error)}`);
    return { action: "allow", reason: "error" };
  }
}

/** Remembers what the user asked for, and where HEAD was at that time. */
export function handleUserPrompt(input: NormalizedHookInput, options: EngineOptions = {}): HookDecision {
  const context = prepare(input, options);
  if ("action" in context) return context;
  const { repoRoot, config, state } = context;

  const prompt = input.prompt?.trim();
  if (!prompt || isCounterLoopsPrompt(prompt)) {
    if (state === null) saveSessionState(newState(context, input), config.stateDir);
    return { action: "allow" };
  }
  const started = createInitialState(repoRoot, input.sessionId, getHeadSha(repoRoot));
  saveSessionState({ ...started, lastUserMessage: prompt }, config.stateDir);
  return { action: "allow" };
}

/** Notes that a tool made a commit, for the next stop. */
export function handlePostToolUse(input: NormalizedHookInput, options: EngineOptions = {}): HookDecision {
  const context = prepare(input, options);
  if ("action" in context) return context;
  const { repoRoot, config } = context;

  const ranCommit = input.toolSucceeded !== false && commandLooksLikeGitCommit(input.toolCommand ?? "");
  let state = context.state;
  if (state === null) {
    state = newState(context, input);
    // This is the first hook seen of the session, and the commit is already in HEAD.
    const recent = ranCommit ? getRecentCommitBaseline(repoRoot, RECENT_COMMIT_MS) : null;
    if (recent !== null) state = { ...state, baselineCommit: recent.sha, lastCheckedCommit: recent.sha };
    saveSessionState(state, config.stateDir);
  }

  // The command alone proves nothing: not every harness reports that a commit
  // failed, and a later checkout would then be taken for it. HEAD must have moved.
  if (
    input.toolSucceeded !== false &&
    !state.toolReportedCommit &&
    detectNewCommit(repoRoot, state.lastCheckedCommit, ranCommit).detected
  ) {
    saveSessionState({ ...state, toolReportedCommit: true }, config.stateDir);
  }
  return { action: "allow" };
}

/**
 * Lets the agent stop if it made no commit since the last check; otherwise
 * sends it back with a summary of the commit to check against the request.
 */
export async function handleStop(input: NormalizedHookInput, options: EngineOptions = {}): Promise<HookDecision> {
  const context = prepare(input, options);
  if ("action" in context) return context;
  const { repoRoot, config, env, warn } = context;
  const state = context.state ?? newState(context, input);

  const { detected, headSha } = detectNewCommit(repoRoot, state.lastCheckedCommit, state.toolReportedCommit);
  if (!detected || headSha === null) {
    saveSessionState({ ...state, toolReportedCommit: false }, config.stateDir);
    return { action: "allow", reason: "no-commit" };
  }
  const checked: SessionState = { ...state, lastCheckedCommit: headSha, toolReportedCommit: false };
  if (config.maxIterations > 0 && state.iterations >= config.maxIterations) {
    saveSessionState(checked, config.stateDir);
    return { action: "allow", reason: "max-iterations" };
  }

  const lastUserMessage =
    state.lastUserMessage ?? extractLastUserMessageFromTranscript(input.transcriptPath) ?? UNKNOWN_REQUEST;

  let commit: CommitDetails | null = null;
  try {
    commit = getCommitDetails(repoRoot, state.lastCheckedCommit, headSha, config.diffMaxChars);
  } catch (error) {
    warn(`Could not read commit ${headSha}: ${errorMessage(error)}`);
  }
  const paragraph = commit === null
    ? `Commit ${headSha} (its details could not be read)`
    : await summarizeCommitWithSubHarness(commit, config, {
        cwd: repoRoot,
        activeHarness: input.harness,
        env,
        onWarning: warn,
        ...(options.runner && { runner: options.runner }),
      });

  const iteration = state.iterations + 1;
  saveSessionState({ ...checked, iterations: iteration }, config.stateDir);
  return {
    action: "block",
    message: formatVerificationPrompt(lastUserMessage, paragraph),
    reason: "new-commit",
    commitSha: headSha,
    iteration,
  };
}

/**
 * Latest message the user wrote, from the transcript of Claude Code, Codex,
 * Gemini or pi: a file with one JSON record per line, or for older versions of
 * Gemini a single JSON object. Null if there is none.
 */
export function extractLastUserMessageFromTranscript(transcriptPath?: string): string | null {
  if (!transcriptPath) return null;
  let content: string;
  try {
    content = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return null;
  }
  const whole = asRecord(parseJson(content));
  if (Array.isArray(whole?.messages)) return findLast(whole.messages, userText);
  return findLast(content.split("\n"), (line) => userText(parseJson(line)));
}

interface Context {
  repoRoot: string;
  config: CounterLoopsConfig;
  env: NodeJS.ProcessEnv;
  warn: (message: string) => void;
  state: SessionState | null;
}

/** What every handler needs, or the decision if there is nothing to do. */
function prepare(input: NormalizedHookInput, options: EngineOptions): Context | HookDecision {
  const env = options.env ?? process.env;
  if (env[SUBHARNESS_GUARD_VARIABLE] === "1") return { action: "allow", reason: "subharness-guard" };
  const warn = options.onWarning ?? warnOnStderr;
  const config = options.config ?? loadConfig(input.cwd, { env, onWarning: warn });
  if (!config.enabled) return { action: "allow", reason: "disabled" };
  const repoRoot = getRepoRoot(input.cwd);
  if (repoRoot === null) return { action: "allow", reason: "no-repository" };
  return { repoRoot, config, env, warn, state: loadSessionState(repoRoot, input.sessionId, config.stateDir) };
}

function newState({ repoRoot }: Context, input: NormalizedHookInput): SessionState {
  return createInitialState(repoRoot, input.sessionId, getHeadSha(repoRoot));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function findLast<T>(items: readonly T[], read: (item: T) => string | null): string | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const found = read(items[i]!);
    if (found !== null) return found;
  }
  return null;
}

/** Text that a transcript record shows the user wrote, or null if it is something else. */
function userText(value: unknown): string | null {
  const record = asRecord(value);
  // Notes of the harness, messages between agents, and summaries of the conversation.
  if (record === null || record.isMeta || record.isSidechain || record.isCompactSummary) return null;
  const message = asRecord(record.message) ?? asRecord(record.payload) ?? record;

  let content: unknown;
  if (message.role === "user" || (message.role === undefined && message.type === "user")) content = message.content;
  else if (message.type === "user_message") content = message.message;
  else return null;

  const blocks = Array.isArray(content) ? content.map(asRecord) : [{ text: content }];
  if (blocks.some((block) => block?.type === "tool_result")) return null;
  const text = blocks
    .map((block) => block?.text)
    .filter((part): part is string => typeof part === "string" && !isHarnessText(part))
    .join("\n")
    .trim();
  return text || null;
}

/** Text that harnesses record in the user's name. */
function isHarnessText(text: string): boolean {
  return (
    (text.includes(PROMPT_START) && text.includes(PROMPT_MIDDLE)) ||
    /^\s*(?:<(?:system-reminder|environment_context|user_instructions|command-name|command-message|local-command-\w+|task-notification)>|# AGENTS\.md instructions|\[Request interrupted by user)/.test(text)
  );
}
