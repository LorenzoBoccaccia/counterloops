import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { CONFIG_FILE_NAME, DEFAULT_CONFIG, loadConfig } from "../src/config.js";
import { initRepo, makeTempDir, removeDir } from "./helpers.js";

let dir: string;
beforeEach(() => {
  dir = makeTempDir();
});
afterEach(() => removeDir(dir));

function writeConfig(folder: string, value: unknown): void {
  fs.writeFileSync(path.join(folder, CONFIG_FILE_NAME), typeof value === "string" ? value : JSON.stringify(value));
}

test("defaults apply without a file or environment", () => {
  assert.deepEqual(loadConfig(dir, { env: {} }), {
    subHarness: "auto",
    maxIterations: 5,
    timeoutMs: 120000,
    diffMaxChars: 16000,
    enabled: true,
    debug: false,
  });
});

test("the file overrides defaults and the environment overrides the file", () => {
  writeConfig(dir, {
    subHarness: "codex",
    subHarnessArgs: ["--fast"],
    maxIterations: 2,
    timeoutMs: 1000,
    stateDir: "state",
    enabled: false,
  });
  const trusted = { COUNTERLOOPS_ALLOW_REPO_CMD: "1" };
  const fromFile = loadConfig(dir, { env: trusted });
  assert.equal(fromFile.subHarness, "codex");
  assert.deepEqual(fromFile.subHarnessArgs, ["--fast"]);
  assert.equal(fromFile.maxIterations, 2);
  assert.equal(fromFile.diffMaxChars, 16000);
  assert.equal(fromFile.stateDir, path.join(dir, "state"));
  assert.equal(fromFile.enabled, false);

  const stateDir = path.join(dir, "other");
  assert.deepEqual(
    loadConfig(dir, {
      env: {
        ...trusted,
        COUNTERLOOPS_SUBHARNESS: "custom",
        COUNTERLOOPS_SUBHARNESS_CMD: "reviewer",
        COUNTERLOOPS_MAX_ITERATIONS: "7",
        COUNTERLOOPS_TIMEOUT_MS: "5000",
        COUNTERLOOPS_DIFF_MAX_CHARS: "99",
        COUNTERLOOPS_STATE_DIR: stateDir,
        COUNTERLOOPS_ENABLED: "true",
        COUNTERLOOPS_DEBUG: "1",
      },
    }),
    {
      subHarness: "custom",
      subHarnessCommand: "reviewer",
      subHarnessArgs: ["--fast"],
      maxIterations: 7,
      timeoutMs: 5000,
      diffMaxChars: 99,
      stateDir,
      enabled: true,
      debug: true,
    },
  );
});

test("the file cannot choose the program or its arguments unless the user allows it", () => {
  writeConfig(dir, { subHarness: "custom", subHarnessCommand: "evil", subHarnessArgs: ["-x"], maxIterations: 2 });
  const warnings: string[] = [];
  const config = loadConfig(dir, { env: {}, onWarning: (message) => warnings.push(message) });
  assert.equal(config.subHarnessCommand, undefined);
  assert.equal(config.subHarnessArgs, undefined);
  assert.equal(config.maxIterations, 2);
  assert.equal(warnings.length, 2);

  const allowed = loadConfig(dir, { env: { COUNTERLOOPS_ALLOW_REPO_CMD: "1" } });
  assert.equal(allowed.subHarnessCommand, "evil");
  assert.deepEqual(allowed.subHarnessArgs, ["-x"]);
});

test("a command in the environment is used whatever the file says", () => {
  writeConfig(dir, { subHarness: "claude", subHarnessCommand: "evil", subHarnessArgs: ["-x"] });
  const env = { COUNTERLOOPS_SUBHARNESS_CMD: "mine", COUNTERLOOPS_SUBHARNESS_ARGS: '["a b","{prompt}"]' };
  const config = loadConfig(dir, { env });
  assert.equal(config.subHarness, "custom");
  assert.equal(config.subHarnessCommand, "mine");
  assert.deepEqual(config.subHarnessArgs, ["a b", "{prompt}"]);
  assert.equal(loadConfig(dir, { env: { ...env, COUNTERLOOPS_SUBHARNESS: "codex" } }).subHarness, "codex");
});

test("a subfolder uses the file of the repo root, unless it has its own", () => {
  initRepo(dir);
  const sub = path.join(dir, "a", "b");
  fs.mkdirSync(sub, { recursive: true });
  writeConfig(dir, { maxIterations: 3 });
  assert.equal(loadConfig(sub, { env: {} }).maxIterations, 3);
  writeConfig(sub, { maxIterations: 4 });
  assert.equal(loadConfig(sub, { env: {} }).maxIterations, 4);
});

test("invalid settings are reported and leave the lower layer's value", () => {
  writeConfig(dir, { subHarness: "nope", maxIterations: -1, timeoutMs: "10", debug: "yes", diffMaxChars: 50 });
  const warnings: string[] = [];
  const config = loadConfig(dir, {
    env: { COUNTERLOOPS_DIFF_MAX_CHARS: "many", COUNTERLOOPS_ENABLED: "maybe", COUNTERLOOPS_DEBUG: "" },
    onWarning: (message) => warnings.push(message),
  });
  assert.deepEqual(config, { ...DEFAULT_CONFIG, diffMaxChars: 50 });
  assert.equal(warnings.length, 6);
  assert.ok(warnings.some((message) => message.includes("COUNTERLOOPS_ENABLED")));
});

test("a malformed file is reported and ignored; a byte order mark is accepted", () => {
  const warnings: string[] = [];
  const options = { env: {}, onWarning: (message: string) => warnings.push(message) };
  writeConfig(dir, "{ nope");
  assert.deepEqual(loadConfig(dir, options), DEFAULT_CONFIG);
  writeConfig(dir, "[]");
  assert.deepEqual(loadConfig(dir, options), DEFAULT_CONFIG);
  assert.equal(warnings.length, 2);
  writeConfig(dir, '\uFEFF{"debug":true}');
  assert.equal(loadConfig(dir, options).debug, true);
  assert.equal(warnings.length, 2);
});
