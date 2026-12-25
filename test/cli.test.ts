import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runCli } from "../src/commands.js";
import { formatVerificationPrompt } from "../src/engine.js";
import { getStatePath } from "../src/state.js";
import { commitFile, git, initRepo, makeTempDir, removeDir } from "./helpers.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CLI = path.join(ROOT, "dist", "cli.js");

let dir: string;
let repo: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  dir = makeTempDir();
  repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  initRepo(repo);
  // Answers with the subject of the commit, which is the first line of <message>.
  const mock = path.join(dir, "mock.cjs");
  fs.writeFileSync(
    mock,
    `const text = require("fs").readFileSync(0, "utf8");
     console.log("It does: " + /<message>\\n(.*)/.exec(text)[1]);`,
  );
  // No program may find the real settings of the harnesses.
  const home = path.join(dir, "home");
  env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const name of Object.keys(env)) {
    if (/^(COUNTERLOOPS_.*|CLAUDE_CONFIG_DIR|CODEX_HOME|GEMINI_CLI_HOME|OPENCODE_CONFIG_DIR|XDG_CONFIG_HOME|PI_CODING_AGENT_DIR|KIRO_HOME)$/i.test(name)) {
      delete env[name];
    }
  }
  Object.assign(env, {
    COUNTERLOOPS_SUBHARNESS_CMD: process.execPath,
    COUNTERLOOPS_SUBHARNESS_ARGS: JSON.stringify([mock]),
    COUNTERLOOPS_STATE_DIR: path.join(dir, "state"),
  });
});
afterEach(() => removeDir(dir));

function run(args: string[], options: { input?: string; env?: NodeJS.ProcessEnv } = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: dir,
    encoding: "utf8",
    input: options.input ?? "",
    env: { ...env, ...options.env },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Runs a hook, which must succeed without a word on stderr, and returns its answer. */
function hook(harness: string, event: string, payload: object): unknown {
  const { status, stdout, stderr } = run(["hook", harness, event], {
    input: JSON.stringify({ session_id: "s1", cwd: repo, ...payload }),
  });
  assert.equal(stderr, "");
  assert.equal(status, 0);
  return JSON.parse(stdout);
}

test("--help and --version", () => {
  const help = run(["--help"]);
  assert.equal(help.status, 0);
  for (const command of ["install", "uninstall", "status", "summarize", "hook"]) {
    assert.match(help.stdout, new RegExp(`counterloops ${command}`));
  }
  const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.deepEqual(run(["-v"]), { status: 0, stdout: `${version}\n`, stderr: "" });
  assert.equal(run([]).status, 2);
});

test("wrong usage is explained, and changes nothing", () => {
  for (const args of [
    ["nope"],
    ["install"],
    ["install", "nope"],
    ["install", "claude", "extra"],
    ["install", "claude", "--nope"],
    ["install", "claude", "--session", "x"],
    ["install", "claude", "--global", "--config-dir", "x"],
    ["install", "claude", "--config-dir", ""],
    ["summarize", "--cwd", repo, "--subharness", "nope"],
  ]) {
    const { status, stdout, stderr } = run(args);
    assert.equal(status, 2, args.join(" "));
    assert.equal(stdout, "");
    assert.match(stderr, /^counterloops: /);
  }
  assert.equal(run(["install", "claude", "--cwd", path.join(dir, "missing")]).status, 1);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["mock.cjs", "repo"]);
});

for (const harness of ["claude", "codex", "gemini", "opencode", "pi", "kiro"]) {
  test(`a session of ${harness}: a commit is reviewed once`, () => {
    const isPlugin = ["opencode", "pi"].includes(harness);
    const allow = isPlugin ? { action: "allow" } : {};
    commitFile(repo, "base", "base", "Base");
    assert.deepEqual(hook(harness, "user-prompt", { prompt: "Build <it> & \"more\"\nüñí" }), allow);

    commitFile(repo, "one", "one", "Add one");
    assert.deepEqual(hook(harness, "post-tool", { tool_name: "Bash", tool_input: { command: "git commit -m x" } }), allow);

    const message =
      "The user asked <user>Build <it> & \"more\"\nüñí</user> The commit does <commit>It does: Add one</commit> is the task really complete? ";
    assert.deepEqual(
      hook(harness, "stop", { stop_hook_active: false }),
      isPlugin ? { action: "block", message } : { decision: harness === "gemini" ? "deny" : "block", reason: message },
    );
    assert.deepEqual(hook(harness, "stop", { stop_hook_active: true }), allow);
  });
}

test("a session of kiro, with the payloads that Kiro CLI sends", () => {
  commitFile(repo, "base", "base", "Base");
  const send = (event: string, payload: object) => hook("kiro", event, { hook_event_name: event, ...payload });
  assert.deepEqual(send("UserPromptSubmit", { prompt: "Add one" }), {});
  commitFile(repo, "one", "one", "Add one");
  const tool = {
    tool_name: "execute_pwsh",
    tool_input: { command: "git commit -m 'Add one'", description: null, cwd: repo, start_in_background: null, timeout: null },
    tool_response: "Output:\n[main abc1234] Add one\n\nExit Code: 0",
    tool_use_id: "tooluse_1",
    tool_response_details: { success: true, content: [{ type: "text", text: "..." }], result: { exit_code: 0 } },
  };
  assert.deepEqual(send("PostToolUse", tool), {});
  assert.deepEqual(send("Stop", { running_jobs: [] }), {
    decision: "block",
    reason: formatVerificationPrompt("Add one", "It does: Add one"),
  });
  // The follow-up turn, without a new commit, may end.
  assert.deepEqual(send("Stop", { running_jobs: [] }), {});
});

test("kiro is a harness to install into, but no built-in sub-harness", async () => {
  const kiroHome = path.join(dir, "kiro home");
  const lines: string[] = [];
  const io = { env: { KIRO_HOME: kiroHome }, cwd: repo, home: path.join(dir, "home"), stdout: (text: string) => void lines.push(text) };
  assert.equal(await runCli(["install", "kiro", "--global"], io), 0);
  assert.ok(fs.existsSync(path.join(kiroHome, "hooks", "counterloops.json")));
  assert.equal(fs.existsSync(path.join(dir, "home")), false);
  assert.equal(await runCli(["uninstall", "kiro", "--global"], io), 0);
  assert.deepEqual(fs.readdirSync(path.join(kiroHome, "hooks")), []);

  const refused = run(["summarize", "--cwd", repo, "--subharness", "kiro"]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /unknown sub-harness "kiro"/);
});

test("a session of agy: camelCase payloads gate PreInvocation and return continue on Stop", () => {
  const agyHook = (event: string, payload: object) => {
    const { status, stdout, stderr } = run(["hook", "agy", event], {
      input: JSON.stringify({ conversationId: "conv-1", cwd: repo, ...payload }),
    });
    assert.equal(stderr, "");
    assert.equal(status, 0);
    return JSON.parse(stdout);
  };

  commitFile(repo, "base", "base", "Base");
  assert.deepEqual(agyHook("PreInvocation", { invocationNum: 0, lastUserInput: "Build <it> & \"more\"\nüñí" }), {});

  commitFile(repo, "one", "one", "Add one");
  // Mid-turn PreInvocation must not reset baselineCommit or lastUserMessage.
  assert.deepEqual(agyHook("PreInvocation", { invocationNum: 1, lastUserInput: "Build <it> & \"more\"\nüñí" }), {});
  assert.deepEqual(
    agyHook("PostToolUse", { toolCall: { name: "run_command", args: { CommandLine: "git commit -m x" } } }),
    {},
  );

  const message =
    "The user asked <user>Build <it> & \"more\"\nüñí</user> The commit does <commit>It does: Add one</commit> is the task really complete? ";
  assert.deepEqual(agyHook("Stop", { continuationActive: false, executionNum: 1 }), {
    decision: "continue",
    reason: message,
  });
  assert.deepEqual(agyHook("Stop", { continuationActive: true, executionNum: 2, fullyIdle: true }), {});
});

test("a hook answers whatever it is given, and explains itself on stderr only", () => {
  const valid = JSON.stringify({ session_id: "s1", cwd: repo });
  for (const [args, input, answer] of [
    [["claude", "stop"], "", {}],
    [["claude", "stop"], "{ nope", {}],
    [["claude", "stop"], "[]", {}],
    [["pi", "stop"], "{}", { action: "allow" }],
    [["claude", "nope"], valid, {}],
    [["nope", "stop"], valid, {}],
    [[], valid, {}],
  ] as [string[], string, object][]) {
    const { status, stdout, stderr } = run(["hook", ...args], { input });
    assert.equal(status, 0);
    assert.deepEqual(JSON.parse(stdout), answer);
    assert.match(stderr, /^counterloops: /);
  }
  // A native name of the event does as well, and so does a byte order mark.
  assert.deepEqual(run(["hook", "claude", "Stop"], { input: `﻿${valid}` }), { status: 0, stdout: "{}\n", stderr: "" });
});

test("a hook inside a sub-harness does nothing; debug output goes to stderr", () => {
  commitFile(repo, "base", "base", "Base");
  const input = JSON.stringify({ session_id: "s1", cwd: repo, prompt: "Go" });
  const guarded = run(["hook", "claude", "user-prompt"], { input, env: { COUNTERLOOPS_SUBHARNESS: "1" } });
  assert.deepEqual(guarded, { status: 0, stdout: "{}\n", stderr: "" });
  assert.equal(fs.existsSync(path.join(dir, "state")), false);

  const debug = run(["hook", "claude", "stop"], { input, env: { COUNTERLOOPS_DEBUG: "1" } });
  assert.equal(debug.stdout, "{}\n");
  assert.match(debug.stderr, /claude stop: allow, reason no-commit/);
});

test("install, status and uninstall for all harnesses in --config-dir", () => {
  const configDir = path.join(dir, "config");
  const where = ["--config-dir", configDir, "--cwd", repo];
  const files = [
    path.join("claude", "settings.json"),
    path.join("codex", "hooks.json"),
    path.join("gemini", "settings.json"),
    path.join("opencode", "plugins", "counterloops.ts"),
    path.join("pi", "extensions", "counterloops.ts"),
    path.join("kiro", "hooks", "counterloops.json"),
    path.join("agy", "hooks.json"),
  ].map((file) => path.join(configDir, file));

  const installed = run(["install", "all", ...where]);
  assert.equal(installed.status, 0, installed.stderr);
  for (const file of files) {
    assert.ok(installed.stdout.includes(`installed in ${file}`), file);
    assert.ok(fs.existsSync(file), file);
  }
  assert.equal(run(["install", "all", ...where]).stdout.match(/already installed in/g)?.length, 7);

  const before = files.map((file) => fs.readFileSync(file, "utf8"));
  const status = run(["status", ...where]);
  assert.equal(status.status, 0);
  assert.equal(status.stdout.match(/: installed \(/g)?.length, 7);
  assert.deepEqual(files.map((file) => fs.readFileSync(file, "utf8")), before);

  assert.equal(run(["uninstall", "all", ...where]).stdout.match(/removed from/g)?.length, 7);
  assert.equal(run(["uninstall", "all", ...where]).stdout.match(/nothing to remove in/g)?.length, 7);
  assert.doesNotMatch(run(["status", ...where]).stdout, /: installed \(/);

  // Neither the project nor the home folder was touched.
  assert.deepEqual(fs.readdirSync(repo), [".git"]);
  assert.equal(fs.existsSync(path.join(dir, "home")), false);
});

test("one harness goes straight into --config-dir, and without it into the project", () => {
  const configDir = path.join(dir, "config");
  assert.equal(run(["install", "claude", "--config-dir", configDir, "--bin", "npx --yes counterloops"]).status, 0);
  const settings = fs.readFileSync(path.join(configDir, "settings.json"), "utf8");
  assert.match(settings, /"npx --yes counterloops hook claude stop"/);

  assert.equal(run(["install", "gemini", "--cwd", repo]).status, 0);
  assert.ok(fs.existsSync(path.join(repo, ".gemini", "settings.json")));
  assert.match(run(["status", "--cwd", repo]).stdout, /Gemini CLI: installed/);
});

test("--global uses the home folder that it is given", async () => {
  const home = path.join(dir, "home");
  const lines: string[] = [];
  const io = { env: {}, cwd: repo, home, stdout: (text: string) => void lines.push(text) };
  assert.equal(await runCli(["install", "all", "--global"], io), 0);
  assert.deepEqual(fs.readdirSync(home).sort(), [".claude", ".codex", ".config", ".gemini", ".kiro", ".pi"]);
  assert.ok(fs.existsSync(path.join(home, ".gemini", "config", "hooks.json")));
  assert.equal(await runCli(["status", "--global"], io), 0);
  assert.equal(lines.filter((line) => /: installed \(/.test(line)).length, 7);
  assert.equal(await runCli(["uninstall", "all", "--global"], io), 0);
  assert.deepEqual(fs.readdirSync(repo), [".git"]);
});

test("a failure for one harness does not keep the others from being installed", () => {
  const configDir = path.join(dir, "config");
  fs.mkdirSync(path.join(configDir, "claude"), { recursive: true });
  fs.writeFileSync(path.join(configDir, "claude", "settings.json"), "{ nope");
  const { status, stdout, stderr } = run(["install", "all", "--config-dir", configDir]);
  assert.equal(status, 1);
  assert.match(stderr, /^Claude Code: failed: /);
  assert.equal(stdout.match(/: installed in/g)?.length, 6);
});

test("status shows the repository, the settings and the session", () => {
  const head = commitFile(repo, "base", "base", "Base");
  hook("claude", "user-prompt", { prompt: "Do it" });
  const state = fs.readFileSync(getStatePath(repo, "s1", path.join(dir, "state")), "utf8");
  const { stdout } = run(["status", "--cwd", repo, "--config-dir", dir, "--session", "s1"]);
  assert.ok(stdout.includes(repo));
  assert.ok(stdout.includes(head));
  assert.match(stdout, /subHarness: custom/);
  assert.match(stdout, /lastUserMessage: "Do it"/);
  assert.equal(fs.readFileSync(getStatePath(repo, "s1", path.join(dir, "state")), "utf8"), state);
  assert.match(run(["status", "--cwd", repo, "--config-dir", dir, "--session", "s2"]).stdout, /nothing remembered/);
  assert.match(run(["status", "--cwd", dir, "--config-dir", dir]).stdout, /Repository: {2}none/);
});

test("summarize prints the paragraph for a commit", () => {
  const first = commitFile(repo, "one", "one", "Add one");
  commitFile(repo, "two", "two", "Add two");
  assert.deepEqual(run(["summarize", "--cwd", repo]), { status: 0, stdout: "It does: Add two\n", stderr: "" });
  assert.equal(run(["summarize", first, "--cwd", repo, "--subharness", "custom"]).stdout, "It does: Add one\n");
  assert.equal(run(["summarize", "nope", "--cwd", repo]).status, 1);
  assert.equal(run(["summarize", "--cwd", dir]).status, 1);

  const failing = run(["summarize", "--cwd", repo], { env: { COUNTERLOOPS_SUBHARNESS_ARGS: '["missing.cjs"]' } });
  assert.match(failing.stdout, /^Add two/);
  assert.match(failing.stderr, /using the commit message/);
});

test("the message is the one that the engine makes", () => {
  commitFile(repo, "base", "base", "Base");
  hook("claude", "user-prompt", { prompt: "Do it" });
  git(repo, "commit", "-q", "--amend", "-m", "Better base");
  assert.deepEqual(hook("claude", "stop", {}), {
    decision: "block",
    reason: formatVerificationPrompt("Do it", "It does: Better base"),
  });
});
