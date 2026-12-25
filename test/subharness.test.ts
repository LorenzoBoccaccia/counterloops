import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { DEFAULT_CONFIG } from "../src/config.js";
import { findOnPath } from "../src/exec.js";
import {
  buildCommitSummaryPrompt,
  normalizeParagraph,
  resolveSubHarness,
  runSubHarness,
  summarizeCommitWithSubHarness,
} from "../src/subharness.js";
import type { CommitDetails, CounterLoopsConfig } from "../src/types.js";
import { makeTempDir, removeDir } from "./helpers.js";

const windows = process.platform === "win32";
/** Text that a shell would act on. */
const HOSTILE = 'a "b" \'c\' & echo pwned > pwned.txt | %PATH% !x! $(touch pwned.txt) `touch pwned.txt` ^ ; \\';

let dir: string;
beforeEach(() => {
  dir = makeTempDir();
});
afterEach(() => removeDir(dir));

const commit: CommitDetails = {
  sha: "a".repeat(40),
  shortSha: "aaaaaaa",
  fromSha: null,
  commitCount: 1,
  subject: "Add login",
  body: "",
  fullMessage: "Add login",
  stat: " login.ts | 2 ++\n 1 file changed, 2 insertions(+)",
  diff: `+${HOSTILE}`,
  truncated: false,
};

/** Settings for a sub-harness that is a Node script. */
function scripted(source: string, args: string[] = [], timeoutMs = 20_000): CounterLoopsConfig {
  const file = path.join(dir, "mock.cjs");
  fs.writeFileSync(file, source);
  return {
    ...DEFAULT_CONFIG,
    subHarness: "custom",
    subHarnessCommand: process.execPath,
    subHarnessArgs: [file, ...args],
    timeoutMs,
  };
}

/** Puts a program that does nothing into `folder`. */
function fakeProgram(folder: string, name: string): string {
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, windows ? `${name}.cmd` : name);
  fs.writeFileSync(file, windows ? "@exit /b 0\r\n" : "#!/bin/sh\n", { mode: 0o755 });
  return file;
}

async function summarize(config: CounterLoopsConfig, env: NodeJS.ProcessEnv = process.env) {
  const warnings: string[] = [];
  const text = await summarizeCommitWithSubHarness(commit, config, {
    cwd: dir,
    env,
    onWarning: (message) => warnings.push(message),
  });
  return { text, warnings };
}

test("normalizeParagraph makes one plain paragraph", () => {
  assert.equal(normalizeParagraph("  One\r\ntwo.\n\n  Three.\n"), "One two. Three.");
  assert.equal(normalizeParagraph("```text\nIt adds\na file.\n```\n"), "It adds a file.");
  assert.equal(normalizeParagraph('"It adds a file."'), "It adds a file.");
  assert.equal(normalizeParagraph('"a" and "b"'), '"a" and "b"');
  assert.equal(normalizeParagraph("\u001b[32mgreen\u001b[0m"), "green");
  assert.equal(normalizeParagraph("```\n```"), "");
});

test("the prompt holds the message, the files and the diff", () => {
  const prompt = buildCommitSummaryPrompt(commit);
  for (const part of [commit.fullMessage, commit.stat, commit.diff, "one concise paragraph"]) {
    assert.ok(prompt.includes(part), part);
  }
});

test("a real process reads the prompt from stdin, with the recursion guard set", async () => {
  const config = scripted(`
    const input = require("fs").readFileSync(0, "utf8");
    require("fs").writeFileSync("seen.json", JSON.stringify({ input, env: process.env }));
    console.log("It adds\\n\\na login.");
  `);
  const { text, warnings } = await summarize(config, {
    ...process.env,
    COUNTERLOOPS_SUBHARNESS: "custom",
    CLAUDECODE: "1",
  });
  assert.equal(text, "It adds a login.");
  assert.deepEqual(warnings, []);
  const seen = JSON.parse(fs.readFileSync(path.join(dir, "seen.json"), "utf8"));
  assert.equal(seen.input, buildCommitSummaryPrompt(commit));
  assert.equal(seen.env.COUNTERLOOPS_SUBHARNESS, "1");
  assert.equal(seen.env.CLAUDECODE, undefined);
});

test("runSubHarness sets the recursion guard by itself", async () => {
  const config = scripted("console.log(process.env.COUNTERLOOPS_SUBHARNESS)");
  const spec = resolveSubHarness(config, { cwd: dir });
  assert.equal((await runSubHarness({ spec, prompt: "", cwd: dir, env: {}, timeoutMs: 20_000 })).trim(), "1");
});

test("{prompt} passes the prompt as an argument, untouched", async () => {
  const config = scripted('require("fs").writeFileSync("arg.txt", process.argv[2]); console.log("ok")', ["<{prompt}>"]);
  assert.equal((await summarize(config)).text, "ok");
  assert.equal(fs.readFileSync(path.join(dir, "arg.txt"), "utf8"), `<${buildCommitSummaryPrompt(commit)}>`);
  assert.equal(fs.existsSync(path.join(dir, "pwned.txt")), false);
});

test("failure, silence, timeout and a missing program fall back to the commit message", async () => {
  const cases: [CounterLoopsConfig, RegExp][] = [
    [scripted('console.log("partial"); console.error("no key"); process.exitCode = 3'), /code 3: no key/],
    [{ ...DEFAULT_CONFIG, subHarness: "custom", subHarnessCommand: "counterloops-no-such-program" }, /not found/],
    [{ ...DEFAULT_CONFIG, subHarness: "custom" }, /no command/],
  ];
  for (const [config, warning] of cases) {
    const { text, warnings } = await summarize(config);
    assert.match(text, /^Add login \(changed files: login\.ts \| 2 \+\+; 1 file changed/);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, warning);
  }
  assert.match((await summarize(scripted('console.log("```\\n```")'))).warnings[0]!, /no answer/);
});

test("a timeout ends the sub-harness and everything it started", async () => {
  const config = scripted(
    `
    const { spawn } = require("child_process");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
    require("fs").writeFileSync("pid.txt", String(child.pid));
    setInterval(() => {}, 1000);
  `,
    [],
    1_500,
  );
  const started = Date.now();
  const { text, warnings } = await summarize(config);
  assert.match(text, /^Add login/);
  assert.match(warnings[0]!, /timed out after 1500 ms/);
  assert.ok(Date.now() - started < 15_000);

  const pid = Number(fs.readFileSync(path.join(dir, "pid.txt"), "utf8"));
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let i = 0; i < 50 && alive(); i++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(alive(), false);
});

test("auto prefers the active harness, then goes by the fixed order", () => {
  const bin = path.join(dir, "bin");
  const codex = fakeProgram(bin, "codex");
  const pi = fakeProgram(bin, "pi");
  const env = { PATH: bin };
  const resolve = (activeHarness: "pi" | "claude" | "agy") => resolveSubHarness({ ...DEFAULT_CONFIG }, { env, activeHarness });
  assert.deepEqual(resolve("pi"), { name: "pi", command: pi, args: ["-p", "--no-tools"] });
  assert.deepEqual(resolve("claude"), { name: "codex", command: codex, args: ["exec", "--sandbox", "read-only", "-"] });
  assert.deepEqual(resolve("agy"), { name: "codex", command: codex, args: ["exec", "--sandbox", "read-only", "-"] });
  assert.throws(() => resolveSubHarness({ ...DEFAULT_CONFIG }, { env: { PATH: "" } }), /not found on PATH/);
  assert.throws(() => resolveSubHarness({ ...DEFAULT_CONFIG, subHarness: "gemini" }, { env }), /gemini not found/);
});

test("auto passes over Kiro CLI, which is no built-in sub-harness", () => {
  const bin = path.join(dir, "bin");
  fakeProgram(bin, "kiro-cli");
  fakeProgram(bin, "kiro");
  const pi = fakeProgram(bin, "pi");
  const env = { PATH: bin };
  assert.deepEqual(resolveSubHarness({ ...DEFAULT_CONFIG }, { env, activeHarness: "kiro" }), {
    name: "pi",
    command: pi,
    args: ["-p", "--no-tools"],
  });
  assert.throws(() => resolveSubHarness({ ...DEFAULT_CONFIG }, { env: { PATH: path.join(dir, "none") }, activeHarness: "kiro" }), (error: Error) => {
    assert.match(error.message, /not found on PATH/);
    assert.doesNotMatch(error.message, /kiro/);
    return true;
  });
});

test("programs are not taken from relative PATH entries", () => {
  fakeProgram(dir, "codex");
  const relative = path.relative(process.cwd(), dir);
  // On another drive there is no relative path.
  if (!path.isAbsolute(relative)) assert.equal(findOnPath("codex", { PATH: relative }), null);
  assert.equal(findOnPath("codex", { PATH: ["", "."].join(path.delimiter) }), null);
  assert.notEqual(findOnPath("codex", { PATH: dir }), null);
});

test("git is not taken from the working directory", { skip: !windows }, () => {
  // As git.exe, Node prints its own version, which is no path of a repository.
  fs.copyFileSync(process.execPath, path.join(dir, "git.exe"));
  const script = `import(${JSON.stringify(new URL("../src/git.js", import.meta.url).href)}).then((m) => console.log(m.getRepoRoot(".")))`;
  const init = execFileSync(findOnPath("git", process.env, [".exe"])!, ["init", "-q", dir], { encoding: "utf8" });
  assert.equal(init, "");
  const root = execFileSync(process.execPath, ["-e", script], { cwd: dir, encoding: "utf8" }).trim();
  assert.equal(root.toLowerCase(), dir.toLowerCase());
});

test("batch files get the prompt on stdin only, and fixed arguments intact", { skip: !windows }, async () => {
  const folder = path.join(dir, "with space & co");
  fs.mkdirSync(folder);
  fs.writeFileSync(
    path.join(folder, "mock.cjs"),
    `require("fs").writeFileSync("seen.json", JSON.stringify([process.argv.slice(2), require("fs").readFileSync(0, "utf8")]));
     console.log("Done.");`,
  );
  const shim = path.join(folder, "mock.cmd");
  fs.writeFileSync(shim, `@"${process.execPath}" "%~dp0mock.cjs" %*\r\n`);
  const args = ["-p", "", "a b", "x&y|z^<>", "end\\"];
  const config: CounterLoopsConfig = {
    ...DEFAULT_CONFIG,
    subHarness: "custom",
    subHarnessCommand: shim,
    subHarnessArgs: args,
    timeoutMs: 20_000,
  };
  const { text, warnings } = await summarize(config);
  assert.deepEqual(warnings, []);
  assert.equal(text, "Done.");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "seen.json"), "utf8")), [
    args,
    buildCommitSummaryPrompt(commit),
  ]);

  for (const bad of ["{prompt}", "%PATH%", 'a"b']) {
    const refused = await summarize({ ...config, subHarnessArgs: [bad] });
    assert.match(refused.warnings[0] ?? "", /safely/);
  }
  assert.equal(fs.existsSync(path.join(dir, "pwned.txt")), false);
});
