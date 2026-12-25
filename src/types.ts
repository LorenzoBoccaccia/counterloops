/** Agent harnesses whose hooks CounterLoops can be installed into. */
export type HarnessName = "claude" | "codex" | "gemini" | "opencode" | "pi" | "agy" | "kiro";

/** Built-in harnesses that CounterLoops can invoke directly as a commit reviewer. */
export type BuiltInSubHarnessName = "claude" | "codex" | "gemini" | "opencode" | "pi";

/**
 * Harness that runs the review. "auto" picks one that is available; "custom"
 * runs `CounterLoopsConfig.subHarnessCommand`.
 */
export type SubHarnessName = BuiltInSubHarnessName | "auto" | "custom";

/** Harness-independent name of the hook being handled. */
export type HookEventName = "user-prompt" | "post-tool" | "stop";

/** A resolved reviewer: the program to run and its arguments. */
export interface SubHarnessSpec {
  name: SubHarnessName;
  command: string;
  args: string[];
}

/** Effective settings: defaults, then `.counterloops.json`, then environment. */
export interface CounterLoopsConfig {
  subHarness: SubHarnessName;
  /** Program to run when `subHarness` is "custom". */
  subHarnessCommand?: string;
  /** Arguments of the custom program, where `{prompt}` stands for the prompt; extra ones for the others. */
  subHarnessArgs?: string[];
  /** Most times one user turn may be blocked. */
  maxIterations: number;
  /** Time limit of one review, in milliseconds. */
  timeoutMs: number;
  /** Most characters of diff handed to the reviewer. */
  diffMaxChars: number;
  /** Absolute directory for session state; a folder in the OS temp dir if unset. */
  stateDir?: string;
  enabled: boolean;
  debug: boolean;
}

/** What is remembered between hook calls, per repository and session. */
export interface SessionState {
  sessionId: string;
  repoRoot: string;
  /** Latest prompt of the user, which the commit is reviewed against. */
  lastUserMessage: string | null;
  /** HEAD when the turn started; null if there was no commit yet. */
  baselineCommit: string | null;
  /** HEAD when commits were last looked for; null if there was no commit yet. */
  lastCheckedCommit: string | null;
  /** A post-tool hook saw a successful `git commit` since the last check. */
  toolReportedCommit: boolean;
  /** Times the current turn has been blocked. */
  iterations: number;
  /** Milliseconds since the epoch. */
  turnStartedAt: number;
  /** Milliseconds since the epoch; set on every save. */
  updatedAt: number;
}

/** A commit, or a range of commits, as shown to the reviewer. */
export interface CommitDetails {
  /** Full SHA of the newest commit. */
  sha: string;
  shortSha: string;
  /** Exclusive start of the range; null when a single commit is described. */
  fromSha: string | null;
  /** Commits described: 1, or the size of the range. */
  commitCount: number;
  /** Subject of the newest commit. */
  subject: string;
  /** Message body of the newest commit, without its subject. */
  body: string;
  /** Whole message; for a range, the messages of its commits, oldest first. */
  fullMessage: string;
  /** Changed files, as `git diff --stat` shows them. */
  stat: string;
  /** Patch; when `truncated`, cut and followed by a notice. */
  diff: string;
  truncated: boolean;
}

export interface CommitDetectionResult {
  detected: boolean;
  headSha: string | null;
  /**
   * "no-head", "unchanged", "initial-commit", "tool-reported",
   * "reflog-commit" or "non-commit-head-change".
   */
  reason: string;
}

/** A harness's hook payload in the form the rest of the code works with. */
export interface NormalizedHookInput {
  harness: HarnessName;
  event: HookEventName;
  sessionId: string;
  cwd: string;
  /** user-prompt: what the user wrote. */
  prompt?: string;
  /** post-tool: name of the tool. */
  toolName?: string;
  /** post-tool: shell command, if the tool ran one. */
  toolCommand?: string;
  /** post-tool: whether it succeeded, if the harness says. */
  toolSucceeded?: boolean;
  transcriptPath?: string;
  /** stop: the turn is already continuing because of an earlier block. */
  stopHookActive?: boolean;
  /** Payload as received. */
  raw?: unknown;
}

/** Outcome of a hook, before it is put in the harness's own format. */
export interface HookDecision {
  action: "allow" | "block";
  /** Feedback for the agent. */
  message?: string;
  /** Why this was decided, for logs. */
  reason?: string;
  commitSha?: string;
  iteration?: number;
}
