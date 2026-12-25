import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
  commandLooksLikeGitCommit,
  detectNewCommit,
  getCommitDetails,
  getHeadSha,
  getReflogTopSubject,
  getRepoRoot,
} from "../src/git.js";
import { commitFile, git, initRepo, makeTempDir, removeDir } from "./helpers.js";

let dir: string;
beforeEach(() => {
  dir = makeTempDir();
});
afterEach(() => removeDir(dir));

describe("repository lookup", () => {
  test("a folder outside any repository, or a missing one, gives null", () => {
    for (const cwd of [dir, path.join(dir, "missing")]) {
      assert.equal(getRepoRoot(cwd), null);
      assert.equal(getHeadSha(cwd), null);
      assert.equal(getReflogTopSubject(cwd), null);
      assert.deepEqual(detectNewCommit(cwd, null, true), { detected: false, headSha: null, reason: "no-head" });
    }
  });

  test("the root is found from a subfolder", () => {
    initRepo(dir);
    const sub = path.join(dir, "sub dir è");
    fs.mkdirSync(sub);
    assert.equal(getRepoRoot(sub), dir);
  });
});

describe("detectNewCommit", () => {
  test("first commit of an unborn repository", () => {
    initRepo(dir);
    assert.equal(getHeadSha(dir), null);
    assert.equal(detectNewCommit(dir, null, false).reason, "no-head");
    const headSha = commitFile(dir, "a", "1\n", "first");
    assert.equal(getReflogTopSubject(dir), "commit (initial): first");
    assert.deepEqual(detectNewCommit(dir, null, false), { detected: true, headSha, reason: "initial-commit" });
    assert.deepEqual(detectNewCommit(dir, headSha, true), { detected: false, headSha, reason: "unchanged" });
  });

  test("normal, amended and merge commits", () => {
    initRepo(dir);
    let last = commitFile(dir, "a", "1\n", "first");
    const expectCommit = () => {
      const headSha = getHeadSha(dir);
      assert.deepEqual(detectNewCommit(dir, last, false), { detected: true, headSha, reason: "reflog-commit" });
      last = headSha!;
    };
    commitFile(dir, "a", "2\n", "second");
    expectCommit();
    git(dir, "commit", "-q", "--amend", "-m", "second, better");
    expectCommit();

    git(dir, "checkout", "-q", "-b", "topic", "HEAD~1");
    commitFile(dir, "b", "1\n", "topic");
    git(dir, "checkout", "-q", "main");
    git(dir, "merge", "-q", "--no-ff", "--no-commit", "topic");
    git(dir, "commit", "-q", "-m", "merge topic");
    expectCommit();
  });

  test("checkout, reset and fast-forward are not commits, unless a tool reported one", () => {
    initRepo(dir);
    const first = commitFile(dir, "a", "1\n", "first");
    const second = commitFile(dir, "a", "2\n", "second");
    const expectNone = (last: string, headSha: string) =>
      assert.deepEqual(detectNewCommit(dir, last, false), { detected: false, headSha, reason: "non-commit-head-change" });

    git(dir, "checkout", "-q", "-b", "old", first);
    expectNone(second, first);
    git(dir, "merge", "-q", "--ff-only", "main");
    expectNone(first, second);
    git(dir, "reset", "-q", "--hard", first);
    expectNone(second, first);
    assert.deepEqual(detectNewCommit(dir, second, true), { detected: true, headSha: first, reason: "tool-reported" });
  });
});

describe("getCommitDetails", () => {
  test("initial commit", () => {
    initRepo(dir);
    const sha = commitFile(dir, "caffè.txt", "uno ☕\n", "Add caffè\n\nBecause.\nReally.");
    const details = getCommitDetails(dir, null, sha);
    assert.equal(details.sha, sha);
    assert.ok(sha.startsWith(details.shortSha) && details.shortSha.length < sha.length);
    assert.equal(details.fromSha, null);
    assert.equal(details.commitCount, 1);
    assert.equal(details.subject, "Add caffè");
    assert.equal(details.body, "Because.\nReally.");
    assert.equal(details.fullMessage, "Add caffè\n\nBecause.\nReally.");
    assert.match(details.stat, /caffè\.txt \| 1 \+/);
    assert.match(details.diff, /^\+uno ☕$/m);
    assert.equal(details.truncated, false);
  });

  test("one commit after the baseline, then its amended version", () => {
    initRepo(dir);
    const first = commitFile(dir, "a", "1\n", "first");
    const second = commitFile(dir, "a", "2\n", "second");
    const single = getCommitDetails(dir, first, second);
    assert.equal(single.commitCount, 1);
    assert.equal(single.fromSha, null);
    assert.match(single.diff, /^-1\n\+2$/m);

    fs.writeFileSync(path.join(dir, "a"), "3\n");
    git(dir, "commit", "-q", "-a", "--amend", "-m", "amended");
    const amended = getCommitDetails(dir, second, getHeadSha(dir)!);
    assert.equal(amended.commitCount, 1);
    assert.equal(amended.subject, "amended");
    assert.match(amended.diff, /^-1\n\+3$/m);
  });

  test("several commits are described as a range", () => {
    initRepo(dir);
    const first = commitFile(dir, "a", "1\n", "first");
    commitFile(dir, "b", "b\n", "second\n\nDetails of second.");
    const third = commitFile(dir, "c", "c\n", "third");
    const details = getCommitDetails(dir, first, third);
    assert.equal(details.commitCount, 2);
    assert.equal(details.fromSha, first);
    assert.equal(details.subject, "third");
    assert.match(details.fullMessage, /^[0-9a-f]+ second\n\nDetails of second\.\n\n[0-9a-f]+ third$/);
    assert.match(details.stat, /2 files changed/);
    assert.match(details.diff, /^\+b$/m);
    assert.match(details.diff, /^\+c$/m);
    assert.equal(getCommitDetails(dir, null, third).commitCount, 1);
  });

  test("a merge is compared with its first parent", () => {
    initRepo(dir);
    commitFile(dir, "a", "1\n", "first");
    git(dir, "checkout", "-q", "-b", "topic");
    commitFile(dir, "b", "b\n", "topic");
    git(dir, "checkout", "-q", "main");
    git(dir, "merge", "-q", "--no-ff", "-m", "merge topic", "topic");
    assert.match(getCommitDetails(dir, null, getHeadSha(dir)!).diff, /^\+b$/m);
  });

  test("long diffs are cut at the limit, with a notice", () => {
    initRepo(dir);
    // The larger one also overflows the buffer git's output is read into.
    for (const lines of [100, 20_000]) {
      const sha = commitFile(dir, "a", `${lines} ☕\n`.repeat(lines), "long");
      const details = getCommitDetails(dir, null, sha, 500);
      assert.equal(details.truncated, true);
      const [, kept] = /^([\s\S]*)\n\[diff truncated: limit of 500 characters reached\]$/.exec(details.diff) ?? [];
      assert.ok(kept !== undefined && kept.length <= 500 && kept.endsWith(" ☕"));
    }
  });

  test("an unknown commit throws, and an unknown baseline is ignored", () => {
    initRepo(dir);
    const sha = commitFile(dir, "a", "1\n", "first");
    assert.throws(() => getCommitDetails(dir, null, "f".repeat(40)), /Not a commit/);
    assert.throws(() => getCommitDetails(dir, null, "--all"), /Not a commit/);
    assert.equal(getCommitDetails(dir, "f".repeat(40), sha).commitCount, 1);
  });
});

describe("commandLooksLikeGitCommit", () => {
  const commits = [
    "git commit",
    'git commit -m "msg"',
    "git add . && git commit -m 'a; b'",
    "git add .; git commit -am x",
    "git add .\ngit commit -m x",
    "git -C /some/repo commit -m x",
    'git -C "C:\\my repo" -c user.name=x commit --amend --no-edit',
    "git -C C:\\repo commit -m x",
    '& "C:\\Program Files\\Git\\cmd\\git.exe" commit -m x',
    "GIT_AUTHOR_NAME=x git commit -m x",
    "sudo -E git commit -m x",
    "(cd sub && git commit -m x)",
    "if true; then git commit -m x; fi",
    "bash -lc 'git add . && git commit -m x'",
    "cmd /c git commit -m x",
    "powershell -NoProfile -Command \"git commit -m x\"",
    "git \\\n  commit -m x",
    "git commit -m --dry-run",
    "git commit -m \"$(cat <<'EOF'\nDon't stop\n\nEOF\n)\"",
    "cat > f <<EOF && git commit -am x\ntext\nEOF",
    "git commit --dry-run && git commit -m x",
  ];
  const others = [
    "",
    "git status",
    'echo "git commit"',
    "echo git commit",
    "git commit --dry-run",
    "git commit -a --porcelain",
    "git commit --help",
    "git help commit",
    "git commit-tree HEAD",
    "git log --grep commit",
    "git log --grep 'x && git commit'",
    "# git commit",
    "ls # && git commit",
    "cat > notes <<'EOF'\ngit commit -m x\nEOF",
    "grep -r 'git commit' .",
    "legit commit",
  ];
  for (const command of commits) {
    test(`yes: ${JSON.stringify(command)}`, () => assert.equal(commandLooksLikeGitCommit(command), true));
  }
  for (const command of others) {
    test(`no: ${JSON.stringify(command)}`, () => assert.equal(commandLooksLikeGitCommit(command), false));
  }
});
