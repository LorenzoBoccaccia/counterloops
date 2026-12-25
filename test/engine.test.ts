import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { DEFAULT_CONFIG } from "../src/config.js";
import {
  extractLastUserMessageFromTranscript,
  formatVerificationPrompt,
  isCounterLoopsPrompt,
  processHookEvent,
  type EngineOptions,
} from "../src/engine.js";
import { loadSessionState } from "../src/state.js";
import type { HookDecision, HookEventName, NormalizedHookInput } from "../src/types.js";
import { commitFile, git, initRepo, makeTempDir, removeDir } from "./helpers.js";

let dir: string;
let repo: string;
let stateDir: string;
let options: EngineOptions;
let warnings: string[];

beforeEach(() => {
  dir = makeTempDir();
  repo = path.join(dir, "repo");
  stateDir = path.join(dir, "state");
  fs.mkdirSync(repo);
  initRepo(repo);
  // Answers with the subject of the commit, which is the first line of <message>.
  const mock = path.join(dir, "mock.cjs");
  fs.writeFileSync(
    mock,
    `const text = require("fs").readFileSync(0, "utf8");
     console.log("It does:\\n" + /<message>\\n(.*)/.exec(text)[1]);`,
  );
  warnings = [];
  options = {
    env: {},
    config: {
      ...DEFAULT_CONFIG,
      subHarness: "custom",
      subHarnessCommand: process.execPath,
      subHarnessArgs: [mock],
      stateDir,
    },
    onWarning: (message) => warnings.push(message),
  };
});
afterEach(() => removeDir(dir));

function send(
  event: HookEventName,
  extra: Partial<NormalizedHookInput> = {},
  overrides: EngineOptions = {},
): Promise<HookDecision> {
  return processHookEvent(
    { harness: "claude", event, sessionId: "s1", cwd: repo, ...extra },
    { ...options, ...overrides },
  );
}

const commit = (name: string, message = `Add ${name}`) => commitFile(repo, name, name, message);
const committed = () => send("post-tool", { toolName: "Bash", toolCommand: "git commit -m x", toolSucceeded: true });

function writeTranscript(...records: unknown[]): string {
  const file = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(file, records.map((record) => JSON.stringify(record)).join("\n") + "\n{ cut of");
  return file;
}

test("the verification prompt has the exact wording, and is recognised", () => {
  const prompt = formatVerificationPrompt("do X", "It does X.");
  assert.equal(
    prompt,
    "The user asked <user>do X</user> The commit does <commit>It does X.</commit> is the task really complete? ",
  );
  assert.equal(isCounterLoopsPrompt(prompt), true);
  assert.equal(isCounterLoopsPrompt("The user asked <user> to log in"), false);
});

test("the loop goes on until a turn without a commit", async () => {
  commit("base");
  await send("user-prompt", { prompt: "  Build the thing\n" });

  const c1 = commit("one");
  await committed();
  const first = await send("stop");
  assert.deepEqual(first, {
    action: "block",
    message:
      "The user asked <user>Build the thing</user> The commit does <commit>It does: Add one</commit> is the task really complete? ",
    reason: "new-commit",
    commitSha: c1,
    iteration: 1,
  });

  // Some harnesses submit the message above as if the user had written it.
  await send("user-prompt", { prompt: first.message! });
  const c2 = commit("two");
  await committed();
  const second = await send("stop", { stopHookActive: true });
  assert.equal(second.message, formatVerificationPrompt("Build the thing", "It does: Add two"));
  assert.equal(second.commitSha, c2);
  assert.equal(second.iteration, 2);

  assert.deepEqual(await send("stop"), { action: "allow", reason: "no-commit" });
  assert.deepEqual(warnings, []);
});

test("commits are found without a post-tool hook, the first of a repository too", async () => {
  await send("user-prompt", { prompt: "Start" });
  commit("one");
  assert.equal((await send("stop")).action, "block");
  commit("two");
  assert.equal((await send("stop")).action, "block");
});

test("a turn without a commit, or with only a checkout, may end", async () => {
  commit("base");
  git(repo, "branch", "other");
  commit("more");
  await send("user-prompt", { prompt: "Look around" });
  assert.deepEqual(await send("stop"), { action: "allow", reason: "no-commit" });

  // The commit fails, but the harness does not say so.
  await send("post-tool", { toolCommand: "git commit -m nothing" });
  git(repo, "checkout", "-q", "other");
  await send("post-tool", { toolCommand: "git checkout other", toolSucceeded: true });
  assert.deepEqual(await send("stop"), { action: "allow", reason: "no-commit" });
});

test("a commit followed by a checkout is still noticed", async () => {
  commit("base");
  git(repo, "branch", "other");
  await send("user-prompt", { prompt: "Work" });
  commit("one");
  await committed();
  git(repo, "checkout", "-q", "-b", "third");
  assert.equal((await send("stop")).action, "block");
});

test("a new request starts over", async () => {
  commit("base");
  await send("user-prompt", { prompt: "First" });
  commit("one");
  await send("stop");
  await send("user-prompt", { prompt: "Second" });
  commit("two");
  const decision = await send("stop");
  assert.equal(decision.iteration, 1);
  assert.match(decision.message!, /<user>Second<\/user>/);
});

test("maxIterations ends the loop", async () => {
  commit("base");
  const limited = { config: { ...options.config!, maxIterations: 1 } };
  await send("user-prompt", { prompt: "Go" }, limited);
  commit("one");
  assert.equal((await send("stop", {}, limited)).action, "block");
  const last = commit("two");
  assert.deepEqual(await send("stop", {}, limited), { action: "allow", reason: "max-iterations" });
  assert.equal(loadSessionState(repo, "s1", stateDir)?.lastCheckedCommit, last);
  assert.deepEqual(await send("stop", {}, limited), { action: "allow", reason: "no-commit" });
});

test("inside a sub-harness, when disabled and outside a repository nothing happens", async () => {
  const guarded = { env: { COUNTERLOOPS_SUBHARNESS: "1" } };
  for (const event of ["user-prompt", "post-tool", "stop"] as const) {
    assert.deepEqual(await send(event, { prompt: "x" }, guarded), { action: "allow", reason: "subharness-guard" });
  }
  const disabled = { config: { ...options.config!, enabled: false } };
  assert.deepEqual(await send("stop", {}, disabled), { action: "allow", reason: "disabled" });
  assert.deepEqual(await send("stop", { cwd: dir }), { action: "allow", reason: "no-repository" });
  assert.equal(fs.existsSync(stateDir), false);
});

test("a failing sub-harness does not stop the loop", async () => {
  commit("base");
  await send("user-prompt", { prompt: "Go" });
  commit("one", "Add the first of several files that the user has asked for today");
  const decision = await send("stop", {}, { runner: () => Promise.reject(new Error("quota")) });
  assert.match(decision.message!, /<commit>Add the first of several files[^<]*<\/commit>/);
  assert.match(warnings.join(), /quota/);
});

test("state that cannot be saved lets the agent stop, rather than loop forever", async () => {
  commit("base");
  await send("user-prompt", { prompt: "Go" });
  commit("one");
  const runner = async () => {
    fs.rmSync(stateDir, { recursive: true });
    fs.writeFileSync(stateDir, "a file");
    return "x";
  };
  assert.deepEqual(await send("stop", {}, { runner }), { action: "allow", reason: "error" });
  assert.equal(warnings.length, 1);
});

test("without a user-prompt hook, the request comes from the transcript", async () => {
  commit("base");
  const transcriptPath = writeTranscript({ type: "user", message: { role: "user", content: "Fix it" } });
  // The first hook of the session comes when the commit is already made.
  commit("one");
  await committed();
  const decision = await send("stop", { transcriptPath });
  assert.equal(decision.message, formatVerificationPrompt("Fix it", "It does: Add one"));

  commit("two");
  assert.match((await send("stop")).message!, /<user>\(unknown user request\)<\/user>/);
});

test("transcripts of the harnesses are understood", () => {
  const own = formatVerificationPrompt("old", "x");
  const text = (value: string, type = "text") => [{ type, text: value }];
  const cases: Record<string, unknown[]> = {
    claude: [
      { type: "user", message: { role: "user", content: text("The request") } },
      { type: "assistant", message: { role: "assistant", content: text("Working") } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", content: "output" }] } },
      { type: "user", isMeta: true, message: { role: "user", content: "a note" } },
      { type: "user", isSidechain: true, message: { role: "user", content: "for a sub-agent" } },
      { type: "user", message: { role: "user", content: `Stop hook feedback:\n${own}` } },
    ],
    codex: [
      { type: "response_item", payload: { type: "message", role: "user", content: text("The request", "input_text") } },
      { type: "response_item", payload: { type: "function_call_output", output: "x" } },
      { type: "response_item", payload: { type: "message", role: "user", content: text("<environment_context>x", "input_text") } },
      { type: "response_item", payload: { type: "message", role: "user", content: text(own, "input_text") } },
    ],
    "codex event": [{ type: "event_msg", payload: { type: "user_message", message: "The request" } }],
    gemini: [
      { type: "user", content: [{ text: "The request" }] },
      { type: "gemini", content: "Working" },
    ],
    pi: [
      { type: "message", message: { role: "user", content: text("The request") } },
      { type: "message", message: { role: "toolResult", content: text("output") } },
    ],
  };
  for (const [name, records] of Object.entries(cases)) {
    assert.equal(extractLastUserMessageFromTranscript(writeTranscript(...records)), "The request", name);
  }

  const whole = path.join(dir, "session.json");
  fs.writeFileSync(whole, JSON.stringify({ messages: cases.gemini }, null, 2));
  assert.equal(extractLastUserMessageFromTranscript(whole), "The request");
  assert.equal(extractLastUserMessageFromTranscript(path.join(dir, "missing")), null);
  assert.equal(extractLastUserMessageFromTranscript(undefined), null);
  assert.equal(extractLastUserMessageFromTranscript(writeTranscript({ type: "assistant" })), null);
});
