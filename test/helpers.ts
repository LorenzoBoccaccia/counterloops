import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Keep the developer's own git settings and repositories out of the tests.
for (const name of Object.keys(process.env)) {
  if (name.toUpperCase().startsWith("GIT_")) delete process.env[name];
}
Object.assign(process.env, {
  // Git maps this name itself on Windows, where it rejects os.devNull.
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
});

export function makeTempDir(): string {
  // realpath: the temp dir is a symlink on macOS and may be a short name on Windows.
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "counterloops-test-")));
}

export function removeDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function initRepo(dir: string): void {
  git(dir, "init", "-q", "-b", "main");
}

/** Writes a file, commits it and returns the new HEAD. */
export function commitFile(cwd: string, name: string, content: string, message: string): string {
  fs.writeFileSync(path.join(cwd, name), content);
  git(cwd, "add", "--", name);
  git(cwd, "commit", "-q", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}
