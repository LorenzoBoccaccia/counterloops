import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { pathToFileURL } from "node:url";
import { formatVerificationPrompt } from "../src/engine.js";
import { getHarnessAdapter, HARNESS_NAMES } from "../src/harnesses/index.js";
import type { HarnessName, HookDecision } from "../src/types.js";
import { makeTempDir, removeDir } from "./helpers.js";

let dir: string;
beforeEach(() => {
  dir = makeTempDir();
});
afterEach(() => removeDir(dir));

const JSON_HARNESSES = ["claude", "codex", "gemini"] as const;
const SNAKE_PAYLOAD_HARNESSES = ["claude", "codex", "gemini", "opencode", "pi"] as const;
const PLUGIN_HARNESSES = ["opencode", "pi"] as const;
const FILES: Record<HarnessName, string> = {
  claude: "settings.json",
  codex: "hooks.json",
  gemini: "settings.json",
  opencode: path.join("plugins", "counterloops.ts"),
  pi: path.join("extensions", "counterloops.ts"),
  kiro: path.join("hooks", "counterloops.json"),
  agy: "hooks.json",
};

const read = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));

test("only a blocked stop is answered with the message, in the harness's own form", () => {
  const message = formatVerificationPrompt("do X", "It does X.");
  assert.ok(message.endsWith("complete? "));
  const block: HookDecision = { action: "block", message, reason: "new-commit" };
  const blocked: Record<HarnessName, unknown> = {
    claude: { decision: "block", reason: message },
    codex: { decision: "block", reason: message },
    gemini: { decision: "deny", reason: message },
    opencode: { action: "block", message },
    pi: { action: "block", message },
    kiro: { decision: "block", reason: message },
    agy: { decision: "continue", reason: message },
  };
  for (const name of HARNESS_NAMES) {
    const adapter = getHarnessAdapter(name);
    const allowed = ["opencode", "pi"].includes(name) ? { action: "allow" } : {};
    assert.deepEqual(adapter.formatDecision("stop", block), blocked[name], name);
    assert.deepEqual(adapter.formatDecision("post-tool", block), allowed, name);
    assert.deepEqual(adapter.formatDecision("stop", { action: "allow", reason: "no-commit" }), allowed, name);
  }
});

test("payloads are read", () => {
  const base = { session_id: "s", cwd: dir, transcript_path: "t.jsonl" };
  for (const name of SNAKE_PAYLOAD_HARNESSES) {
    const adapter = getHarnessAdapter(name);
    const common = { harness: name, sessionId: "s", cwd: dir, transcriptPath: "t.jsonl" };

    const prompt = { ...base, prompt: "Do it" };
    assert.deepEqual(adapter.parseInput("user-prompt", prompt), { ...common, event: "user-prompt", prompt: "Do it", raw: prompt });
    const stop = { ...base, stop_hook_active: true };
    assert.deepEqual(adapter.parseInput("stop", stop), { ...common, event: "stop", stopHookActive: true, raw: stop });
    const tool = { ...base, tool_name: "Bash", tool_input: { command: "git commit" }, tool_response: { stdout: "" } };
    assert.deepEqual(adapter.parseInput("post-tool", tool), {
      ...common, event: "post-tool", toolName: "Bash", toolCommand: "git commit", raw: tool,
    });

    for (const bad of [null, [], "x", {}, { cwd: dir }]) assert.throws(() => adapter.parseInput("stop", bad));
  }

  const parse = (extra: object) => getHarnessAdapter("claude").parseInput("post-tool", { ...base, ...extra });
  assert.equal(parse({ tool_input: "git commit" }).toolCommand, "git commit");
  assert.equal(parse({ is_error: true }).toolSucceeded, false);
  assert.equal(parse({ is_error: false }).toolSucceeded, true);
  assert.equal(parse({ tool_response: { exit_code: 0 } }).toolSucceeded, true);
  assert.equal(parse({ tool_response: { exit_code: 1 } }).toolSucceeded, false);
  assert.equal(parse({ tool_response: { error: { message: "no" } } }).toolSucceeded, false);
  assert.equal(parse({ tool_response: "text" }).toolSucceeded, undefined);

  // Kiro sends the output as text, and the status beside it.
  const kiro = (details: unknown) =>
    getHarnessAdapter("kiro").parseInput("post-tool", {
      session_id: "s",
      hook_event_name: "PostToolUse",
      cwd: dir,
      tool_name: "execute_pwsh",
      tool_input: { command: "git commit -m x", description: null, cwd: dir, start_in_background: null, timeout: null },
      tool_response: "Output:\n[main 1234567] x\n\nExit Code: 0",
      tool_use_id: "tooluse_1",
      ...(details !== undefined && { tool_response_details: details }),
    });
  assert.equal(kiro({ success: true, content: [], result: { exit_code: 0 } }).toolSucceeded, true);
  assert.equal(kiro({ success: false, content: [], result: { exit_code: 1 } }).toolSucceeded, false);
  assert.equal(kiro({ result: { exit_code: 128 } }).toolSucceeded, false);
  assert.equal(kiro({ success: true }).toolSucceeded, true);
  assert.equal(kiro({ success: false }).toolSucceeded, false);
  assert.equal(kiro(undefined).toolSucceeded, undefined);
  assert.equal(kiro("odd").toolSucceeded, undefined);
  assert.equal(kiro({ success: true }).toolCommand, "git commit -m x");
  assert.equal(kiro({ success: true }).toolName, "execute_pwsh");
});

test("Antigravity camelCase protojson payloads are read and PreInvocation is gated", () => {
  const adapter = getHarnessAdapter("agy");
  const base = {
    conversationId: "conv-1",
    cwd: dir,
    lastUserInput: "Ship it",
    transcriptPath: "t.jsonl",
    hookEventName: "PreInvocation",
  };
  const common = { harness: "agy", sessionId: "conv-1", cwd: dir, transcriptPath: "t.jsonl" };

  // invocationNum === 0 and omitted protojson default both record the user prompt.
  const firstRound = { ...base, invocationNum: 0 };
  assert.deepEqual(adapter.parseInput("user-prompt", firstRound), {
    ...common,
    event: "user-prompt",
    prompt: "Ship it",
    raw: firstRound,
  });
  assert.deepEqual(adapter.parseInput("user-prompt", base), {
    ...common,
    event: "user-prompt",
    prompt: "Ship it",
    raw: base,
  });

  // Mid-turn rounds and continuation turns omit prompt so baseline state is not reset.
  const secondRound = { ...base, invocationNum: 1 };
  assert.deepEqual(adapter.parseInput("user-prompt", secondRound), {
    ...common,
    event: "user-prompt",
    raw: secondRound,
  });
  const continuedRound = { ...base, invocationNum: 0, continuationActive: true };
  assert.deepEqual(adapter.parseInput("user-prompt", continuedRound), {
    ...common,
    event: "user-prompt",
    stopHookActive: true,
    raw: continuedRound,
  });

  const tool = {
    ...base,
    hookEventName: "PostToolUse",
    toolCall: { name: "run_command", args: { CommandLine: "git commit -m ok" } },
  };
  assert.deepEqual(adapter.parseInput("post-tool", tool), {
    ...common,
    event: "post-tool",
    toolName: "run_command",
    toolCommand: "git commit -m ok",
    raw: tool,
  });
  assert.equal(adapter.parseInput("post-tool", { ...tool, error: "exit status 1" }).toolSucceeded, false);
  assert.equal(adapter.parseInput("post-tool", { ...tool, error: { message: "boom" } }).toolSucceeded, false);
  assert.equal(adapter.parseInput("post-tool", { ...tool, error: "" }).toolSucceeded, undefined);

  const stop = {
    ...base,
    hookEventName: "Stop",
    continuationActive: true,
    executionNum: 2,
    terminationReason: "NO_TOOL_CALL",
    fullyIdle: true,
  };
  assert.deepEqual(adapter.parseInput("stop", stop), {
    ...common,
    event: "stop",
    stopHookActive: true,
    raw: stop,
  });

  for (const bad of [null, [], "x", {}, { cwd: dir }, { conversationId: "" }]) {
    assert.throws(() => adapter.parseInput("stop", bad));
  }
});

test("the settings folders are those that the harnesses read", () => {
  const home = path.join(dir, "home");
  const projects: Record<HarnessName, string> = {
    claude: ".claude",
    codex: ".codex",
    gemini: ".gemini",
    opencode: ".opencode",
    pi: ".pi",
    agy: ".agents",
    kiro: ".kiro",
  };
  const globals: Record<HarnessName, string> = {
    claude: path.join(home, ".claude"),
    codex: path.join(home, ".codex"),
    gemini: path.join(home, ".gemini"),
    opencode: path.join(home, ".config", "opencode"),
    pi: path.join(home, ".pi", "agent"),
    kiro: path.join(home, ".kiro"),
    agy: path.join(home, ".gemini", "config"),
  };
  for (const name of HARNESS_NAMES) {
    assert.equal(getHarnessAdapter(name).projectConfigDir(dir), path.join(dir, projects[name]));
    assert.equal(getHarnessAdapter(name).globalConfigDir({}, home), globals[name]);
  }
  assert.equal(getHarnessAdapter("claude").globalConfigDir({ CLAUDE_CONFIG_DIR: dir }, home), dir);
  assert.equal(getHarnessAdapter("codex").globalConfigDir({ CODEX_HOME: dir }, home), dir);
  assert.equal(getHarnessAdapter("kiro").globalConfigDir({ KIRO_HOME: dir }, home), dir);
  // Kiro ignores a KIRO_HOME that is not absolute.
  assert.equal(getHarnessAdapter("kiro").globalConfigDir({ KIRO_HOME: "rel" }, home), path.join(home, ".kiro"));
});

test("new hooks have the events, commands and time limits that each harness expects", () => {
  const expected = {
    claude: { events: ["UserPromptSubmit", "PostToolUse", "Stop"], timeout: 180 },
    codex: { events: ["UserPromptSubmit", "PostToolUse", "Stop"], timeout: 180 },
    gemini: { events: ["BeforeAgent", "AfterTool", "AfterAgent"], timeout: 180_000 },
  };
  for (const name of JSON_HARNESSES) {
    const folder = path.join(dir, name);
    const { file, changed } = getHarnessAdapter(name).install(folder, { bin: "my counterloops" });
    assert.equal(file, path.join(folder, FILES[name]));
    assert.equal(changed, true);
    const { hooks } = read(file);
    assert.deepEqual(Object.keys(hooks), expected[name].events);
    ["user-prompt", "post-tool", "stop"].forEach((event, index) => {
      const [group, ...others] = hooks[expected[name].events[index]!];
      assert.deepEqual(others, []);
      assert.equal("matcher" in group, event === "post-tool");
      assert.equal(group.hooks[0].type, "command");
      assert.equal(group.hooks[0].command, `my counterloops hook ${name} ${event}`);
      assert.equal(group.hooks[0].timeout, expected[name].timeout);
    });
    // A longer review needs more time.
    getHarnessAdapter(name).install(folder, { timeoutMs: 360_000 });
    assert.equal(read(file).hooks[expected[name].events[2]!][0].hooks[0].timeout, expected[name].timeout * 2);
  }
});

test("installing twice changes nothing, and uninstalling restores the file", () => {
  for (const name of JSON_HARNESSES) {
    const adapter = getHarnessAdapter(name);
    const [promptEvent, , stopEvent] = Object.keys(adapter.events) as [string, string, string];
    const original = {
      model: "x",
      hooks: {
        [stopEvent]: [{ hooks: [{ type: "command", command: "notify done", timeout: 5 }] }],
        // Looks like ours, but is not.
        [promptEvent]: [{ hooks: [{ type: "command", command: `other hook ${name} user-prompt` }] }],
        SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "echo counterloops" }] }],
        disabled: ["something"],
      },
      permissions: { allow: ["Bash(ls)"] },
    };
    const folder = path.join(dir, name);
    const file = path.join(folder, FILES[name]);
    fs.mkdirSync(folder);
    const text = `${JSON.stringify(original, null, "\t").replaceAll("\n", "\r\n")}\r\n`;
    fs.writeFileSync(file, text);
    assert.equal(adapter.getState(folder), "absent");

    // --bin without our name in it: the label must be enough to recognise it.
    assert.equal(adapter.install(folder, { bin: "loops" }).changed, true);
    const installed = fs.readFileSync(file, "utf8");
    assert.equal(adapter.getState(folder), "installed");
    assert.equal(adapter.install(folder, { bin: "loops" }).changed, false);
    assert.equal(fs.readFileSync(file, "utf8"), installed);
    assert.deepEqual(read(file).hooks[stopEvent][0], original.hooks[stopEvent]![0]);

    // Another command replaces the old one.
    assert.equal(adapter.install(folder).changed, true);
    assert.equal(read(file).hooks[stopEvent].length, 2);
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /"loops hook/);

    assert.equal(adapter.uninstall(folder).changed, true);
    assert.equal(fs.readFileSync(file, "utf8"), text);
    assert.equal(adapter.uninstall(folder).changed, false);
  }
});

test("a hook of the user in the same group as ours is kept", () => {
  const adapter = getHarnessAdapter("claude");
  const { file } = adapter.install(dir);
  const settings = read(file);
  const own = { type: "command", command: "mine" };
  settings.hooks.Stop[0].hooks.push(own);
  delete settings.hooks.PostToolUse;
  fs.writeFileSync(file, JSON.stringify(settings));
  assert.equal(adapter.getState(dir), "incomplete");

  adapter.install(dir);
  assert.equal(adapter.getState(dir), "installed");
  adapter.uninstall(dir);
  assert.deepEqual(read(file), { hooks: { Stop: [{ hooks: [own] }] } });
});

test("settings that cannot be read safely are not touched", () => {
  const file = path.join(dir, "settings.json");
  for (const text of ['{ "a": 1, // comment\n}', "[]", '{"hooks":[]}', '{"hooks":{"Stop":{}}}']) {
    fs.writeFileSync(file, text);
    assert.throws(() => getHarnessAdapter("claude").install(dir), /left as it is/);
    assert.equal(fs.readFileSync(file, "utf8"), text);
  }
  assert.deepEqual(fs.readdirSync(dir), ["settings.json"]);
});

test("Antigravity hooks.json installs flat/grouped hooks under counterloops and preserves other hooks", () => {
  const adapter = getHarnessAdapter("agy");
  const folder = path.join(dir, "agy");
  const file = path.join(folder, "hooks.json");
  const original = {
    "other-guard": {
      Stop: [{ type: "command", command: "notify done", timeout: 10 }],
    },
  };
  fs.mkdirSync(folder);
  const text = `${JSON.stringify(original, null, "\t").replaceAll("\n", "\r\n")}\r\n`;
  fs.writeFileSync(file, text);
  assert.equal(adapter.getState(folder), "absent");

  const first = adapter.install(folder, { bin: "my counterloops" });
  assert.equal(first.file, file);
  assert.equal(first.changed, true);
  assert.equal(adapter.getState(folder), "installed");

  const parsed = read(file);
  assert.deepEqual(parsed["other-guard"], original["other-guard"]);
  assert.deepEqual(parsed.counterloops, {
    PreInvocation: [{ type: "command", command: "my counterloops hook agy user-prompt", timeout: 180 }],
    PostToolUse: [
      {
        matcher: "run_command",
        hooks: [{ type: "command", command: "my counterloops hook agy post-tool", timeout: 180 }],
      },
    ],
    Stop: [{ type: "command", command: "my counterloops hook agy stop", timeout: 180 }],
  });

  // Installing twice is a no-op; a higher timeout updates seconds.
  const installed = fs.readFileSync(file, "utf8");
  assert.equal(adapter.install(folder, { bin: "my counterloops" }).changed, false);
  assert.equal(fs.readFileSync(file, "utf8"), installed);
  assert.equal(adapter.install(folder, { bin: "loops", timeoutMs: 360_000 }).changed, true);
  assert.equal(read(file).counterloops.Stop[0].command, "loops hook agy stop");
  assert.equal(read(file).counterloops.Stop[0].timeout, 360);

  // Uninstalling removes only counterloops and restores the original file byte-for-byte.
  assert.equal(adapter.uninstall(folder).changed, true);
  assert.equal(fs.readFileSync(file, "utf8"), text);
  assert.equal(adapter.getState(folder), "absent");
  assert.equal(adapter.uninstall(folder).changed, false);

  // User handlers inside counterloops are preserved, and missing events report incomplete.
  adapter.install(folder, { bin: "loops" });
  const mixed = read(file);
  const extraFlat = { type: "command", command: "mine-stop", timeout: 15 };
  const extraGrouped = { type: "command", command: "mine-tool", timeout: 15 };
  mixed.counterloops.Stop.push(extraFlat);
  mixed.counterloops.PostToolUse[0].hooks.push(extraGrouped);
  delete mixed.counterloops.PreInvocation;
  fs.writeFileSync(file, JSON.stringify(mixed));
  assert.equal(adapter.getState(folder), "incomplete");
  adapter.install(folder, { bin: "loops" });
  assert.equal(adapter.getState(folder), "installed");
  adapter.uninstall(folder);
  assert.deepEqual(read(file), {
    "other-guard": original["other-guard"],
    counterloops: {
      PostToolUse: [{ matcher: "run_command", hooks: [extraGrouped] }],
      Stop: [extraFlat],
    },
  });

  // Invalid hooks.json is never modified.
  for (const bad of ['{ "a": 1, // comment\n}', "[]", '{"counterloops":[]}', '{"counterloops":{"Stop":{}}}']) {
    fs.writeFileSync(file, bad);
    assert.throws(() => adapter.install(folder), /left as it is/);
    assert.equal(fs.readFileSync(file, "utf8"), bad);
  }
});

test("uninstalling where nothing is installed creates nothing", () => {
  for (const name of HARNESS_NAMES) {
    assert.equal(getHarnessAdapter(name).uninstall(path.join(dir, name)).changed, false);
    assert.equal(getHarnessAdapter(name).getState(path.join(dir, name)), "absent");
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("the Kiro hooks are a standalone v1 file of their own, with timeouts in seconds", () => {
  const adapter = getHarnessAdapter("kiro");
  const hooksDir = path.join(dir, "hooks");
  fs.mkdirSync(hooksDir);
  const other = path.join(hooksDir, "mine.json");
  const otherText = JSON.stringify({ version: "v1", hooks: [{ name: "x", trigger: "Stop", action: { type: "command", command: "echo" } }] });
  fs.writeFileSync(other, otherText);
  assert.equal(adapter.getState(dir), "absent");

  const { file, changed } = adapter.install(dir, { bin: "loops" });
  assert.equal(file, path.join(dir, FILES.kiro));
  assert.equal(changed, true);
  const matcher = "^(execute_bash|execute_pwsh|shell)$";
  assert.deepEqual(read(file), {
    version: "v1",
    hooks: [
      { name: "CounterLoops user-prompt", trigger: "UserPromptSubmit", action: { type: "command", command: "loops hook kiro user-prompt" }, timeout: 180 },
      { name: "CounterLoops post-tool", trigger: "PostToolUse", matcher, action: { type: "command", command: "loops hook kiro post-tool" }, timeout: 180 },
      { name: "CounterLoops stop", trigger: "Stop", action: { type: "command", command: "loops hook kiro stop" }, timeout: 180 },
    ],
  });
  assert.ok(new RegExp(matcher).test("execute_pwsh") && new RegExp(matcher).test("execute_bash"));
  assert.equal(new RegExp(matcher).test("fs_write"), false);
  assert.equal(adapter.getState(dir), "installed");
  const installed = fs.readFileSync(file, "utf8");
  assert.equal(adapter.install(dir, { bin: "loops" }).changed, false);
  assert.equal(fs.readFileSync(file, "utf8"), installed);

  // A longer review needs more time; another command replaces the old one.
  assert.equal(adapter.install(dir, { bin: "loops", timeoutMs: 360_000 }).changed, true);
  assert.deepEqual(read(file).hooks.map((hook: { timeout: number }) => hook.timeout), [360, 360, 360]);
  assert.equal(adapter.install(dir).changed, true);
  assert.equal(read(file).hooks.length, 3);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /"loops hook/);

  // A hook that the user added to our file is kept, and so is the file then.
  const settings = read(file);
  const own = { name: "mine", trigger: "Stop", action: { type: "command", command: "notify" } };
  settings.hooks = [own, ...settings.hooks.filter((hook: { trigger: string }) => hook.trigger !== "PostToolUse")];
  fs.writeFileSync(file, JSON.stringify(settings));
  assert.equal(adapter.getState(dir), "incomplete");
  adapter.install(dir);
  assert.equal(adapter.getState(dir), "installed");
  assert.deepEqual(read(file).hooks[0], own);
  assert.equal(adapter.uninstall(dir).changed, true);
  assert.deepEqual(read(file), { version: "v1", hooks: [own] });
  assert.equal(adapter.getState(dir), "absent");
  fs.rmSync(file);

  adapter.install(dir);
  assert.equal(adapter.uninstall(dir).changed, true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(adapter.uninstall(dir).changed, false);
  assert.deepEqual(fs.readdirSync(hooksDir), ["mine.json"]);
  assert.equal(fs.readFileSync(other, "utf8"), otherText);
});

test("a counterloops.json that CounterLoops did not write is never touched", () => {
  const adapter = getHarnessAdapter("kiro");
  const file = path.join(dir, FILES.kiro);
  fs.mkdirSync(path.dirname(file));
  for (const text of [
    "{ nope",
    "[]",
    '{"version":"v1","hooks":{}}',
    JSON.stringify({ version: "v1", hooks: [{ name: "x", trigger: "Stop", action: { type: "command", command: "other hook kiro stop" } }] }),
    // Looks like ours, but is not named so.
    JSON.stringify({ version: "v1", hooks: [{ name: "x", trigger: "Stop", action: { type: "command", command: "counterloops hook kiro stop" } }] }),
  ]) {
    fs.writeFileSync(file, text);
    assert.equal(adapter.getState(dir), "absent");
    assert.throws(() => adapter.install(dir), /left as it is/);
    assert.equal(adapter.uninstall(dir).changed, false);
    assert.equal(fs.readFileSync(file, "utf8"), text);
  }
  // An empty file holds nothing to lose.
  fs.writeFileSync(file, "");
  assert.equal(adapter.uninstall(dir).changed, false);
  assert.equal(adapter.install(dir).changed, true);
  assert.equal(adapter.getState(dir), "installed");
});

test("plugins are generated and removed, but never those of others", () => {
  for (const name of PLUGIN_HARNESSES) {
    const adapter = getHarnessAdapter(name);
    const folder = path.join(dir, name);
    const { file, changed } = adapter.install(folder);
    assert.equal(file, path.join(folder, FILES[name]));
    assert.equal(changed, true);
    assert.match(fs.readFileSync(file, "utf8"), /^\/\/ Generated by CounterLoops/);
    assert.equal(adapter.install(folder).changed, false);
    assert.equal(adapter.getState(folder), "installed");
    assert.equal(adapter.uninstall(folder).changed, true);
    assert.equal(fs.existsSync(file), false);

    fs.writeFileSync(file, "export default 1;");
    assert.throws(() => adapter.install(folder), /left as it is/);
    assert.equal(adapter.uninstall(folder).changed, false);
    assert.equal(fs.readFileSync(file, "utf8"), "export default 1;");
  }
});

test("the hook commands work in the shells that the harnesses use", () => {
  const shells: Record<(typeof JSON_HARNESSES)[number], [string, string[]][]> =
    process.platform === "win32"
      ? {
          claude: [["powershell.exe", ["-NoProfile", "-Command"]]],
          codex: [["cmd.exe", ["/C"]], ["powershell.exe", ["-NoProfile", "-Command"]]],
          gemini: [["powershell.exe", ["-NoProfile", "-Command"]]],
        }
      : { claude: [["sh", ["-c"]]], codex: [["sh", ["-c"]]], gemini: [["bash", ["-c"]]] };
  for (const name of JSON_HARNESSES) {
    const adapter = getHarnessAdapter(name);
    const stopEvent = Object.keys(adapter.events)[2]!;
    const command: string = read(adapter.install(path.join(dir, name)).file).hooks[stopEvent][0].hooks[0].command;
    for (const [shell, args] of shells[name]) {
      const isCmd = shell === "cmd.exe";
      const result = spawnSync(shell, [...args, isCmd ? `"${command}"` : command], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, COUNTERLOOPS_SUBHARNESS: "" },
        input: JSON.stringify({ session_id: "s", cwd: dir }),
        windowsVerbatimArguments: isCmd,
      });
      assert.equal(result.stdout.trim(), "{}", `${name} in ${shell}: ${result.stderr}`);
      assert.equal(result.stderr, "", `${name} in ${shell}`);
    }
  }
  const agyShells: [string, string[]][] =
    process.platform === "win32"
      ? [["cmd.exe", ["/C"]], ["powershell.exe", ["-NoProfile", "-Command"]]]
      : [["sh", ["-c"]]];
  const agyCommand: string = read(getHarnessAdapter("agy").install(path.join(dir, "agy")).file).counterloops.Stop[0].command;
  for (const [shell, args] of agyShells) {
    const isCmd = shell === "cmd.exe";
    const result = spawnSync(shell, [...args, isCmd ? `"${agyCommand}"` : agyCommand], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, COUNTERLOOPS_SUBHARNESS: "" },
      input: JSON.stringify({ conversationId: "s", cwd: dir }),
      windowsVerbatimArguments: isCmd,
    });
    assert.equal(result.stdout.trim(), "{}", `agy in ${shell}: ${result.stderr}`);
    assert.equal(result.stderr, "", `agy in ${shell}`);
  }
});

test("the Kiro hook command works in the shell that Kiro uses", () => {
  // Kiro runs hook commands with cmd.exe on Windows.
  const [shell, args]: [string, string[]] = process.platform === "win32" ? ["cmd.exe", ["/d", "/s", "/c"]] : ["sh", ["-c"]];
  const stop = read(getHarnessAdapter("kiro").install(dir).file).hooks[2];
  assert.equal(stop.trigger, "Stop");
  const isCmd = shell === "cmd.exe";
  const result = spawnSync(shell, [...args, isCmd ? `"${stop.action.command}"` : stop.action.command], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, COUNTERLOOPS_SUBHARNESS: "" },
    input: JSON.stringify({ session_id: "s", hook_event_name: "Stop", cwd: dir, running_jobs: [] }),
    windowsVerbatimArguments: isCmd,
  });
  assert.equal(result.stdout.trim(), "{}", result.stderr);
  assert.equal(result.stderr, "");
});

// Node runs TypeScript by itself from version 22.18 on.
const canImportTypeScript = Boolean((process.features as { typescript?: unknown }).typescript);

/** Installs a plugin that runs a stand-in for CounterLoops, which logs its calls. */
async function loadPlugin(name: "opencode" | "pi"): Promise<{ plugin: Record<string, any>; calls: () => any[] }> {
  const log = path.join(dir, "calls.jsonl");
  const script = path.join(dir, "stand in.cjs");
  fs.writeFileSync(
    script,
    `const [, , , harness, event] = process.argv;
     const input = JSON.parse(require("fs").readFileSync(0, "utf8"));
     require("fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify({ harness, event, input }) + "\\n");
     console.log(JSON.stringify(event === "stop" ? { action: "block", message: "Complete? " } : { action: "allow" }));`,
  );
  let bin = `"${process.execPath}" "${script}"`;
  if (process.platform === "win32") {
    // Like npx, which is a batch file, in a folder with a space.
    const batch = path.join(dir, "stand in.cmd");
    fs.writeFileSync(batch, `@"${process.execPath}" "${script}" %*\r\n`);
    bin = `"${batch}"`;
  }
  const { file } = getHarnessAdapter(name).install(dir, { bin });
  return {
    plugin: await import(pathToFileURL(file).href),
    calls: () => fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)),
  };
}

test("the OpenCode plugin reports to CounterLoops and continues the session", { skip: !canImportTypeScript }, async () => {
  const { plugin, calls } = await loadPlugin("opencode");
  const prompts: unknown[] = [];
  const client = {
    session: {
      get: async ({ path: { id } }: any) => ({ data: { id, ...(id === "child" && { parentID: "s" }) } }),
      promptAsync: async (request: unknown) => void prompts.push(request),
    },
  };
  const hooks = await plugin.CounterLoops({ client, directory: dir });
  const model = { providerID: "p", modelID: "m" };
  const idle = (sessionID: string) => hooks.event({ event: { type: "session.idle", properties: { sessionID } } });

  await hooks["chat.message"](
    { sessionID: "s" },
    { message: { agent: "build", model }, parts: [{ type: "text", text: "Do it" }, { type: "text", text: "a note", synthetic: true }] },
  );
  await hooks["tool.execute.after"]({ tool: "read", sessionID: "s", args: { filePath: "x" } }, {});
  await hooks["tool.execute.after"]({ tool: "bash", sessionID: "s", args: { command: "git commit" } }, { metadata: { exit: 0 } });
  await idle("s");
  assert.deepEqual(prompts, [
    { path: { id: "s" }, body: { agent: "build", model, parts: [{ type: "text", text: "Complete? " }] } },
  ]);
  assert.deepEqual(calls(), [
    { harness: "opencode", event: "user-prompt", input: { session_id: "s", cwd: dir, prompt: "Do it" } },
    {
      harness: "opencode",
      event: "post-tool",
      input: { session_id: "s", cwd: dir, tool_name: "bash", tool_input: { command: "git commit" }, tool_response: { exit_code: 0 } },
    },
    { harness: "opencode", event: "stop", input: { session_id: "s", cwd: dir } },
  ]);

  // Sub-agents, and turns that the user interrupted, are left alone.
  await idle("child");
  await hooks.event({ event: { type: "session.error", properties: { sessionID: "s", error: { name: "MessageAbortedError" } } } });
  await idle("s");
  assert.equal(calls().length, 3);

  // So is a user who goes on before the review is done.
  const review = idle("s");
  await hooks["chat.message"]({ sessionID: "s" }, { message: {}, parts: [] });
  await review;
  assert.equal(prompts.length, 1);
});

test("the pi extension reports to CounterLoops and continues the session", { skip: !canImportTypeScript }, async () => {
  const { plugin, calls } = await loadPlugin("pi");
  const handlers: Record<string, (event: unknown, ctx: unknown) => Promise<void>> = {};
  const sent: unknown[] = [];
  plugin.default({
    on: (event: string, handler: any) => void (handlers[event] = handler),
    sendUserMessage: (...args: unknown[]) => void sent.push(args),
  });
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => "s", getSessionFile: () => "file.jsonl" } };
  const base = { session_id: "s", transcript_path: "file.jsonl", cwd: dir };
  const end = (stopReason: string) => handlers.agent_end!({ messages: [{ role: "assistant", stopReason }] }, ctx);

  await handlers.input!({ text: "Do it", source: "interactive" }, ctx);
  await handlers.input!({ text: "Complete? ", source: "extension" }, ctx);
  await handlers.tool_result!({ toolName: "bash", input: { command: "git commit" }, isError: false }, ctx);
  await handlers.tool_result!({ toolName: "read", input: { path: "x" }, isError: false }, ctx);
  await end("aborted");
  await end("error");
  assert.deepEqual(sent, []);
  await end("stop");
  assert.deepEqual(sent, [["Complete? ", { deliverAs: "followUp" }]]);
  assert.deepEqual(calls(), [
    { harness: "pi", event: "user-prompt", input: { ...base, prompt: "Do it" } },
    { harness: "pi", event: "post-tool", input: { ...base, tool_name: "bash", tool_input: { command: "git commit" }, is_error: false } },
    { harness: "pi", event: "stop", input: base },
  ]);
});

test("the plugins do nothing inside a sub-harness", { skip: !canImportTypeScript }, () => {
  for (const name of PLUGIN_HARNESSES) {
    const { file } = getHarnessAdapter(name).install(path.join(dir, name));
    const script = `
      const plugin = await import(${JSON.stringify(pathToFileURL(file).href)});
      const pi = new Proxy({}, { get() { throw new Error("used"); } });
      const hooks = plugin.default ? plugin.default(pi) : await plugin.CounterLoops({});
      console.log(JSON.stringify(hooks ?? {}));`;
    const output = execFileSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", script], {
      encoding: "utf8",
      env: { ...process.env, COUNTERLOOPS_SUBHARNESS: "1" },
    });
    assert.equal(output.trim(), "{}");
  }
});

test("a --bin that does not exist is refused where it must be found", () => {
  for (const name of PLUGIN_HARNESSES) {
    assert.throws(() => getHarnessAdapter(name).install(dir, { bin: "no-such-program-here" }), /not found/);
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});
