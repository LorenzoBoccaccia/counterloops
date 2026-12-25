import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import {
  clearSessionState,
  createInitialState,
  getStatePath,
  loadSessionState,
  saveSessionState,
} from "../src/state.js";
import { makeTempDir, removeDir } from "./helpers.js";

let dir: string;
let stateDir: string;
let repo: string;
beforeEach(() => {
  dir = makeTempDir();
  stateDir = path.join(dir, "nested", "state");
  repo = path.join(dir, "repo");
});
afterEach(() => removeDir(dir));

test("initial state starts at the given commit", () => {
  const state = createInitialState(repo, "s", "abc");
  assert.equal(state.baselineCommit, "abc");
  assert.equal(state.lastCheckedCommit, "abc");
  assert.equal(state.lastUserMessage, null);
  assert.equal(state.toolReportedCommit, false);
  assert.equal(state.iterations, 0);
  assert.equal(createInitialState(repo, "s", null).baselineCommit, null);
});

test("state is saved, replaced and cleared, leaving no temp files", () => {
  assert.equal(loadSessionState(repo, "s", stateDir), null);
  const first = saveSessionState({ ...createInitialState(repo, "s", null), lastUserMessage: "caffè ☕" }, stateDir);
  assert.deepEqual(loadSessionState(repo, "s", stateDir), first);
  const second = saveSessionState({ ...first, iterations: 2 }, stateDir);
  assert.deepEqual(loadSessionState(repo, "s", stateDir), second);
  assert.equal(fs.readdirSync(stateDir).length, 1);

  clearSessionState(repo, "s", stateDir);
  assert.equal(loadSessionState(repo, "s", stateDir), null);
  clearSessionState(repo, "s", stateDir);
  assert.deepEqual(fs.readdirSync(stateDir), []);
});

test("sessions and repositories are kept apart, whatever the session id holds", () => {
  const other = path.join(dir, "other");
  const id = "../a:b*?\\c";
  for (const [root, session, iterations] of [[repo, id, 1], [repo, "t", 2], [other, id, 3]] as const) {
    saveSessionState({ ...createInitialState(root, session, null), iterations }, stateDir);
  }
  assert.equal(loadSessionState(repo, id, stateDir)?.iterations, 1);
  assert.equal(loadSessionState(repo, "t", stateDir)?.iterations, 2);
  assert.equal(loadSessionState(other, id, stateDir)?.iterations, 3);
  assert.ok(fs.readdirSync(stateDir).every((name) => /^[0-9a-f]{64}\.json$/.test(name)));
});

test("Windows paths that differ only in case or slashes share state", { skip: process.platform !== "win32" }, () => {
  assert.equal(getStatePath("C:\\Repo", "s", stateDir), getStatePath("c:/repo/", "s", stateDir));
});

test("corrupt or incomplete state loads as none", () => {
  saveSessionState(createInitialState(repo, "s", null), stateDir);
  for (const text of ["{ nope", "null", '{"sessionId":"s"}']) {
    fs.writeFileSync(getStatePath(repo, "s", stateDir), text);
    assert.equal(loadSessionState(repo, "s", stateDir), null);
  }
});
