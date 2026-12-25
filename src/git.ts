import { execFileSync } from "node:child_process";
import path from "node:path";
import { findOnPath, NATIVE_EXTENSIONS } from "./exec.js";
import type { CommitDetails, CommitDetectionResult } from "./types.js";

const GIT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const DEFAULT_DIFF_MAX_CHARS = 16_000;
/** Most commits of a range whose messages are quoted. */
const MAX_RANGE_MESSAGES = 50;

/** Settings of the user that would change the output parsed here. */
const FIXED_CONFIG = [
  "-c", "core.quotePath=false",
  "-c", "i18n.logOutputEncoding=UTF-8",
  "-c", "log.showSignature=false",
];

/** Runs git and returns its stdout; throws if it fails. */
function git(cwd: string, args: string[], maxBuffer = MAX_OUTPUT_BYTES): string {
  const program = findOnPath("git", process.env, NATIVE_EXTENSIONS);
  if (program === null) throw new Error("git was not found on PATH");
  return execFileSync(program, [...FIXED_CONFIG, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
    input: "",
    maxBuffer,
    stdio: ["pipe", "pipe", "pipe"],
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
  });
}

/** Trimmed stdout of git, or null if it fails or prints nothing. */
function tryGit(cwd: string, args: string[]): string | null {
  try {
    return git(cwd, args).trim() || null;
  } catch {
    return null;
  }
}

/** Top folder of the working tree that holds `cwd`, or null outside of one. */
export function getRepoRoot(cwd: string): string | null {
  const root = tryGit(cwd, ["rev-parse", "--show-toplevel"]);
  return root === null ? null : path.resolve(root);
}

/** Full SHA of HEAD, or null outside a repository or before its first commit. */
export function getHeadSha(cwd: string): string | null {
  return resolveCommit(cwd, "HEAD");
}

/** Subject of the newest HEAD reflog entry, such as "commit (amend): Fix typo". */
export function getReflogTopSubject(cwd: string): string | null {
  return tryGit(cwd, ["log", "--walk-reflogs", "-1", "--format=%gs", "HEAD"]);
}

/**
 * Where HEAD was before its newest reflog entry, if that is a commit made in
 * the last `maxAgeMs`; otherwise null. The `sha` is null for a first commit.
 */
export function getRecentCommitBaseline(cwd: string, maxAgeMs: number): { sha: string | null } | null {
  const log = tryGit(cwd, ["log", "--walk-reflogs", "-2", "--date=unix", "--format=%H%x00%gd%x00%gs", "HEAD"]);
  const [newest, previous] = (log ?? "").split("\n").map((line) => line.split("\0"));
  const seconds = Number(/@\{(\d+)\}$/.exec(newest?.[1] ?? "")?.[1] ?? 0);
  if (!isCommitEntry(newest?.[2] ?? "") || Date.now() - seconds * 1000 > maxAgeMs) return null;
  return { sha: previous?.[0] ?? null };
}

function isCommitEntry(reflogSubject: string): boolean {
  return /^commit(?: \([^)]*\))?:/.test(reflogSubject);
}

function resolveCommit(cwd: string, revision: string): string | null {
  // Anything starting with a dash would be read as an option.
  if (revision === "" || revision.startsWith("-")) return null;
  return tryGit(cwd, ["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]);
}

/**
 * Tells whether HEAD moved since `lastCheckedCommit` because of a commit,
 * rather than a checkout, pull or reset.
 */
export function detectNewCommit(
  cwd: string,
  lastCheckedCommit: string | null,
  toolReportedCommit: boolean,
): CommitDetectionResult {
  const headSha = getHeadSha(cwd);
  if (headSha === null) return { detected: false, headSha: null, reason: "no-head" };
  if (headSha === lastCheckedCommit) return { detected: false, headSha, reason: "unchanged" };
  if (lastCheckedCommit === null) return { detected: true, headSha, reason: "initial-commit" };
  if (toolReportedCommit) return { detected: true, headSha, reason: "tool-reported" };
  if (isCommitEntry(getReflogTopSubject(cwd) ?? "")) {
    return { detected: true, headSha, reason: "reflog-commit" };
  }
  return { detected: false, headSha, reason: "non-commit-head-change" };
}

/**
 * Describes `toSha`, or all of `fromSha..toSha` when that is several commits.
 * After an amend `fromSha` is not an ancestor, so only `toSha` is described.
 * Merges are compared with their first parent. Throws if `toSha` is not a commit.
 */
export function getCommitDetails(
  cwd: string,
  fromSha: string | null,
  toSha: string,
  maxDiffChars: number = DEFAULT_DIFF_MAX_CHARS,
): CommitDetails {
  const sha = resolveCommit(cwd, toSha);
  if (sha === null) throw new Error(`Not a commit in ${cwd}: ${toSha}`);

  const from = fromSha === null ? null : resolveCommit(cwd, fromSha);
  const rangeSize = from !== null && isAncestor(cwd, from, sha)
    ? Number(git(cwd, ["rev-list", "--count", `${from}..${sha}`]).trim())
    : 0;
  const rangeStart = rangeSize > 1 ? from : null;

  const message = git(cwd, ["log", "-1", "--format=%B", sha]).trim();
  const [subject = "", body = ""] = git(cwd, ["log", "-1", "--format=%s%x00%b", sha]).split("\0");

  const base = rangeStart ?? resolveCommit(cwd, `${sha}^1`) ?? emptyTree(cwd);
  // diff-tree, unlike diff, ignores the user's display settings.
  const diffArgs = ["diff-tree", "-r", "-M", "--no-ext-diff", "--no-textconv", "--no-color"];
  const stat = git(cwd, [...diffArgs, "--stat=120,90,200", base, sha]).trimEnd();
  const { diff, truncated } = readDiff(cwd, [...diffArgs, "-p", base, sha], maxDiffChars);

  return {
    sha,
    shortSha: git(cwd, ["rev-parse", "--short", sha]).trim(),
    fromSha: rangeStart,
    commitCount: rangeStart === null ? 1 : rangeSize,
    subject: subject.trim(),
    body: body.trim(),
    fullMessage: rangeStart === null ? message : rangeMessages(cwd, rangeStart, sha, rangeSize),
    stat,
    diff,
    truncated,
  };
}

function isAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  try {
    git(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}

/** Id of the empty tree, which depends on the repository's hash algorithm. */
function emptyTree(cwd: string): string {
  return git(cwd, ["hash-object", "-t", "tree", "--stdin"]).trim();
}

function rangeMessages(cwd: string, from: string, to: string, count: number): string {
  const log = git(cwd, [
    "log", "--reverse", `--max-count=${MAX_RANGE_MESSAGES}`, "--format=%h %B%x00", `${from}..${to}`,
  ]);
  const messages = log.split("\0").map((message) => message.trim()).filter(Boolean);
  if (count > messages.length) messages.unshift(`[${count - messages.length} older commits not shown]`);
  return messages.join("\n\n");
}

function readDiff(cwd: string, args: string[], maxChars: number): { diff: string; truncated: boolean } {
  let output: string;
  let incomplete = false;
  try {
    // UTF-8 needs at most 4 bytes per character, so this holds all that is kept.
    output = git(cwd, args, Math.max(maxChars, 0) * 4 + 1024);
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stdout?: unknown };
    if (failure.code !== "ENOBUFS" || typeof failure.stdout !== "string") throw error;
    output = failure.stdout;
    incomplete = true;
  }
  output = output.trimEnd();
  if (!incomplete && output.length <= maxChars) return { diff: output, truncated: false };

  let kept = output.slice(0, Math.max(maxChars, 0));
  const lastLine = kept.lastIndexOf("\n");
  // Cut between lines, unless one very long line would lose most of the text.
  if (lastLine > kept.length / 2) kept = kept.slice(0, lastLine);
  else kept = kept.replace(/[\uD800-\uDBFF]$/, "");
  return { diff: `${kept}\n[diff truncated: limit of ${maxChars} characters reached]`, truncated: true };
}

/** Words that may stand before a command without changing what it runs. */
const COMMAND_PREFIXES = new Set([
  "sudo", "command", "env", "time", "nohup", "exec", "builtin",
  "if", "then", "else", "elif", "do", "while", "until", "!", "{",
]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "pwsh", "powershell", "cmd"]);
const GIT_OPTIONS_WITH_VALUE = new Set([
  "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--attr-source", "--super-prefix",
]);
const COMMIT_OPTIONS_WITH_VALUE = new Set([
  "--message", "--file", "--author", "--date", "--template", "--reuse-message", "--reedit-message",
  "--fixup", "--squash", "--trailer", "--cleanup", "--pathspec-from-file",
]);
/** Options with which `git commit` only prints something. */
const COMMIT_OPTIONS_WITHOUT_EFFECT = new Set(["--dry-run", "--short", "--porcelain", "--long", "--help", "-h"]);

/**
 * Tells whether a shell command (POSIX, PowerShell or cmd) runs `git commit`.
 * It reads the text only: aliases, scripts and variables are not followed.
 */
export function commandLooksLikeGitCommit(command: string): boolean {
  return splitCommands(stripHeredocs(command)).some(isGitCommit);
}

function isGitCommit(words: string[]): boolean {
  let index = 0;
  let afterPrefix = false;
  for (; index < words.length; index++) {
    const word = words[index]!;
    if (COMMAND_PREFIXES.has(word)) afterPrefix = true;
    else if (!/^[A-Za-z_]\w*=/.test(word) && !(afterPrefix && word.startsWith("-"))) break;
  }
  const program = programName(words[index] ?? "");
  const args = words.slice(index + 1);

  if (SHELLS.has(program)) {
    const flag = args.findIndex((arg) => /^(-[a-z]*c|-command|\/c)$/i.test(arg));
    return flag !== -1 && commandLooksLikeGitCommit(args.slice(flag + 1).join(" "));
  }
  if (program !== "git") return false;

  let sub = 0;
  while (args[sub]?.startsWith("-")) {
    if (args[sub] === "--help" || args[sub] === "--version") return false;
    sub += GIT_OPTIONS_WITH_VALUE.has(args[sub]!) ? 2 : 1;
  }
  if (args[sub] !== "commit") return false;

  for (let i = sub + 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (COMMIT_OPTIONS_WITHOUT_EFFECT.has(arg)) return false;
    // A short option takes the next word when it ends the cluster, as in -am.
    if (COMMIT_OPTIONS_WITH_VALUE.has(arg) || /^-[a-zA-Z]*[mFCct]$/.test(arg)) i++;
  }
  return true;
}

function programName(word: string): string {
  return word.split(/[\\/]/).pop()!.toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
}

/** Removes the text of here-documents, which is data and may hold any quotes. */
function stripHeredocs(command: string): string {
  return command.replace(
    /(?<!<)<<(?!<)-?[ \t]*(['"]?)(\w+)\1([^\n]*)\n(?:[\s\S]*?\n)??[ \t]*\2(?=\s|\)|$)/g,
    "$3\n",
  );
}

/** Splits shell text into its simple commands, each a list of unquoted words. */
function splitCommands(text: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word: string | null = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };

  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    const next = text[i + 1] ?? "";
    if (char === "'" || char === '"') {
      word ??= "";
      for (i++; i < text.length && text[i] !== char; i++) {
        if (char === '"' && text[i] === "\\" && /["\\$`]/.test(text[i + 1] ?? "")) i++;
        word += text[i];
      }
    } else if ((char === "\\" || char === "`") && /[\r\n]/.test(next)) {
      // Line continuation, in POSIX shells and in PowerShell.
      i += next === "\r" && text[i + 2] === "\n" ? 2 : 1;
    } else if (char === "\\" && /[\s"'\\;&|()<>$`#]/.test(next)) {
      word = (word ?? "") + next;
      i++;
    } else if (char === "#" && word === null) {
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
    } else if (/[\n;&|()`]/.test(char)) {
      endCommand();
    } else if (/\s/.test(char)) {
      endWord();
    } else {
      word = (word ?? "") + char;
    }
  }
  endCommand();
  return commands;
}
