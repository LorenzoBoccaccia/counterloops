import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionState } from "./types.js";

/** Where state is kept when no `stateDir` is configured. */
export function defaultStateDir(): string {
  return path.join(os.tmpdir(), "counterloops-state");
}

/** File that holds the state of one session in one repository. */
export function getStatePath(repoRoot: string, sessionId: string, stateDir = defaultStateDir()): string {
  // Windows paths ignore case, and harnesses disagree on that of the drive letter.
  const resolved = path.resolve(repoRoot);
  const root = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const key = createHash("sha256").update(`${root}\0${sessionId}`).digest("hex");
  return path.join(stateDir, `${key}.json`);
}

/** State for a session whose turn starts now, at `headSha`. */
export function createInitialState(repoRoot: string, sessionId: string, headSha: string | null): SessionState {
  const now = Date.now();
  return {
    sessionId,
    repoRoot,
    lastUserMessage: null,
    baselineCommit: headSha,
    lastCheckedCommit: headSha,
    toolReportedCommit: false,
    iterations: 0,
    turnStartedAt: now,
    updatedAt: now,
  };
}

/** The saved state, or null if there is none or it is not usable. */
export function loadSessionState(repoRoot: string, sessionId: string, stateDir?: string): SessionState | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(getStatePath(repoRoot, sessionId, stateDir), "utf8"));
    return isSessionState(parsed) && parsed.sessionId === sessionId ? parsed : null;
  } catch {
    return null;
  }
}

/** Saves the state atomically, and returns it as saved, with `updatedAt` set to now. */
export function saveSessionState(state: SessionState, stateDir?: string): SessionState {
  const saved: SessionState = { ...state, updatedAt: Date.now() };
  const file = getStatePath(state.repoRoot, state.sessionId, stateDir);
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  // Prompts are private, so other users of the machine get no access.
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(temp, `${JSON.stringify(saved, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameWithRetry(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
  return saved;
}

/** Forgets the saved state; does nothing if there is none. */
export function clearSessionState(repoRoot: string, sessionId: string, stateDir?: string): void {
  fs.rmSync(getStatePath(repoRoot, sessionId, stateDir), { force: true, maxRetries: 5, retryDelay: 20 });
}

/** Windows refuses to replace a file that another process has open for a moment. */
function renameWithRetry(from: string, to: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (attempt >= 10 || !["EPERM", "EACCES", "EBUSY"].includes(code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 5);
    }
  }
}

function isSessionState(value: unknown): value is SessionState {
  if (typeof value !== "object" || value === null) return false;
  const state = value as Record<keyof SessionState, unknown>;
  const textOrNull = (item: unknown) => item === null || typeof item === "string";
  return (
    typeof state.sessionId === "string" &&
    typeof state.repoRoot === "string" &&
    textOrNull(state.lastUserMessage) &&
    textOrNull(state.baselineCommit) &&
    textOrNull(state.lastCheckedCommit) &&
    typeof state.toolReportedCommit === "boolean" &&
    typeof state.iterations === "number" &&
    typeof state.turnStartedAt === "number" &&
    typeof state.updatedAt === "number"
  );
}
