<p align="center">
  <img src="assets/icon.svg" alt="CounterLoops" width="128" height="128">
</p>

# CounterLoops

CounterLoops asks your coding agent to compare what it committed with what you asked for before it ends the turn.

## How it works

<img src="assets/workflow.svg" alt="CounterLoops saves the request and Git HEAD. Each new commit triggers a summary for the coding agent to verify against the request. The turn ends when there is no new commit or the review limit is reached.">

CounterLoops records the request at `UserPromptSubmit`, `BeforeAgent`, or `PreInvocation` (on initial invocation), watches for commits at `PostToolUse` or `AfterTool`, and checks Git at `Stop` or `AfterAgent`. OpenCode and Pi use a native plugin and extension respectively.

When a new commit appears, CounterLoops sends the commit message, file statistics and a bounded diff to a second CLI session (the **sub-harness**). It asks for one paragraph describing what actually changed. The main agent receives this follow-up:

```text
The user asked <user>(last user message)</user> The commit does <commit>(one-paragraph summary)</commit> is the task really complete?
```

If the agent fixes an omission and commits again, the next stop triggers another review. **No new commit ends the loop**, even if there are uncommitted edits. The default limit is five reviews per request. If the reviewer is unavailable, times out or fails, CounterLoops uses the commit message and adds file statistics for short messages.

## Quickstart

Use Node.js 20+, npm and Git. Install and sign in to a supported agent CLI for model-generated summaries. CounterLoops has no runtime package dependencies.

Build from the CounterLoops checkout, then try the installer in an isolated folder:

```sh
npm install
npm run build
node dist/cli.js install all --config-dir ./demo-config
node dist/cli.js status --config-dir ./demo-config
node dist/cli.js uninstall all --config-dir ./demo-config
```

These files are for inspection. To activate hooks in a project, replace the path below with the Git repository where you run your agent. This example uses Codex.

```sh
node dist/cli.js install codex --cwd /path/to/project
node dist/cli.js status --cwd /path/to/project
```

Trust the project and approve the hooks with `/hooks` in Codex. Ask the agent to make and commit a change. At the end of the turn, look for the completion question. To remove the hooks, run `node dist/cli.js uninstall codex --cwd /path/to/project`.

## CLI reference

Use `node dist/cli.js` in place of `counterloops` when running from source.

```text
counterloops install <harness|all> [--global | --config-dir <dir>] [--cwd <dir>] [--bin <cmd>]
counterloops uninstall <harness|all> [--global | --config-dir <dir>] [--cwd <dir>]
counterloops status [--global | --config-dir <dir>] [--cwd <dir>] [--session <id>]
counterloops summarize [commit] [--cwd <dir>] [--subharness <name>]
counterloops hook <harness> <event>
counterloops -h | --help
counterloops -v | --version
```

- **Install and uninstall** target `claude`, `codex`, `gemini`, `opencode`, `pi`, `agy`, `kiro` or `all`. Project settings are the default. Set `--cwd` to choose another project.
- **Scope** can be changed with either `--global` for user settings or `--config-dir <dir>` for an explicit folder. With `all`, the latter uses `<dir>/<harness>` for each harness.
- **Hook command** defaults to the local build's absolute `dist/cli.js` path. Keep the build in place or supply a command with `--bin`, such as `--bin "npx --yes counterloops"` if the package is available from your registry.
- **Status** reports the repository, effective configuration and installed hooks. Add `--session <id>` to inspect saved session state.
- **Summarize** previews the review of a commit (default `HEAD`). Select a harness name, `auto` or `custom` with `--subharness`.
- **Hook** accepts `user-prompt`, `post-tool`, `stop` or the corresponding native event names. Harnesses send JSON on stdin and receive JSON on stdout.

Exit codes are `0` for success, `1` for failure and `2` for usage errors. The hook handler always exits `0` so errors do not interrupt the agent.

## Harness setup

| Harness | Project file | Global file | Global directory override |
| --- | --- | --- | --- |
| Claude Code | `.claude/settings.json` | `~/.claude/settings.json` | `CLAUDE_CONFIG_DIR` |
| Codex | `.codex/hooks.json` | `~/.codex/hooks.json` | `CODEX_HOME` |
| Gemini CLI | `.gemini/settings.json` | `~/.gemini/settings.json` | `GEMINI_CLI_HOME` (parent of `.gemini`) |
| OpenCode | `.opencode/plugins/counterloops.ts` | `~/.config/opencode/plugins/counterloops.ts` | `OPENCODE_CONFIG_DIR` or `XDG_CONFIG_HOME` (parent of `opencode`) |
| Pi | `.pi/extensions/counterloops.ts` | `~/.pi/agent/extensions/counterloops.ts` | `PI_CODING_AGENT_DIR` |
| Kiro CLI | `.kiro/hooks/counterloops.json` | `~/.kiro/hooks/counterloops.json` | `KIRO_HOME` (absolute path, replaces `~/.kiro`) |
| Antigravity (`agy`) | `.agents/hooks.json` | `~/.gemini/config/hooks.json` | — |

- **Antigravity (`agy`)** requires a trusted folder for project installs and a restart after installing or changing hooks. CounterLoops writes its hooks under the `"counterloops"` top-level key and leaves other named hooks untouched.
- **Claude Code** [limits consecutive stop-hook continuations](https://code.claude.com/docs/en/hooks#stop) to eight by default. Tool calls reset the count. Adjust it with `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`.
- **Codex** requires approval through `/hooks` for new or changed hooks. Project hooks also require a trusted project.
- **Gemini CLI and Pi** require trusted folders for project installs. In Pi, run `/reload` or restart.
- **OpenCode** requires 1.x and a restart. Use an interactive session or `opencode serve` for continuations. `opencode run` may exit before the follow-up.
- **Kiro CLI** (`kiro-cli`) reads `.kiro/hooks/counterloops.json`, a standalone `version: "v1"` hook file of CounterLoops' own; other files in `hooks/` are left alone, and a `counterloops.json` that CounterLoops did not write is never replaced. The hook files are read by the v3 engine, which interactive sessions use; with `--no-interactive`, add `--v3`. Project hooks load only in a trusted workspace: trust it when asked, or pass `--trust-workspace` for one launch, as in `kiro-cli chat --v3 --no-interactive --trust-workspace "..."`. Kiro runs hook commands with `cmd.exe` on Windows, and counts `timeout` in seconds. Kiro CLI is not a built-in reviewer (see below). In a live test, a `Stop` blocked after a commit made Kiro run the follow-up turn at once; when that turn ended without tool calls, `Stop` did not fire again. Whether `Stop` fires again after a follow-up turn that makes a second commit has not been verified yet, so such a commit may go unreviewed.

The installer leaves invalid JSON and JSON with comments untouched. It sets the hook timeout to the greater of 180 seconds and `timeoutMs` plus 60 seconds. Reinstall after raising `timeoutMs` above `120000`.

## Configuration

CounterLoops reads `.counterloops.json` in the working directory, falling back to the Git root if the local file is absent. Environment variables override file values. For example, to use Codex for up to three reviews per request, save this file:

```json
{
  "subHarness": "codex",
  "maxIterations": 3
}
```

| Key | Default | Environment variable | Purpose |
| --- | --- | --- | --- |
| `subHarness` | `auto` | `COUNTERLOOPS_SUBHARNESS` | Harness name, `auto` or `custom` |
| `subHarnessCommand` | unset | `COUNTERLOOPS_SUBHARNESS_CMD` | Custom reviewer executable |
| `subHarnessArgs` | `[]` | `COUNTERLOOPS_SUBHARNESS_ARGS` | Extra arguments as a JSON array of strings |
| `maxIterations` | `5` | `COUNTERLOOPS_MAX_ITERATIONS` | Maximum reviews per request |
| `timeoutMs` | `120000` | `COUNTERLOOPS_TIMEOUT_MS` | Reviewer time limit in milliseconds |
| `diffMaxChars` | `16000` | `COUNTERLOOPS_DIFF_MAX_CHARS` | Maximum diff length in characters |
| `stateDir` | `<system temp>/counterloops-state` | `COUNTERLOOPS_STATE_DIR` | Session storage, including the last request |
| `enabled` | `true` | `COUNTERLOOPS_ENABLED` | Enable hook processing |
| `debug` | `false` | `COUNTERLOOPS_DEBUG` | Enable diagnostic logging |

### Reviewer selection and trust

In `auto` mode, CounterLoops prefers the active harness, then looks on `PATH` for Claude, Codex, Gemini, OpenCode and Pi in that order. Antigravity (`agy`) is not included as a built-in reviewer because `agy -p` expects an inline prompt and has no `--no-tools` flag, so Antigravity sessions fall back in `auto` mode to the first available built-in reviewer (or the commit message if none is installed); you can still configure `agy` explicitly as a `custom` reviewer with `COUNTERLOOPS_SUBHARNESS_CMD=agy` and `COUNTERLOOPS_SUBHARNESS_ARGS='["--no-server","--output-format","text","--disable-slash-commands","-p","{prompt}"]'`. Kiro CLI is not a built-in reviewer either: whether `kiro-cli chat --no-interactive --trust-tools=` reads a piped prompt and prints only the answer has not been verified, so Kiro sessions also fall back in `auto` mode. To try it, set `COUNTERLOOPS_SUBHARNESS_CMD=kiro-cli` and `COUNTERLOOPS_SUBHARNESS_ARGS='["chat","--no-interactive","--trust-tools=","--workspace-trust=untrusted","--wrap","never"]'` (no tools trusted, no workspace hooks loaded). Each child receives `COUNTERLOOPS_SUBHARNESS=1` to prevent recursive reviews. In the parent, set the same variable to a name such as `claude` to select a reviewer.

Treat commit content as untrusted. CounterLoops asks every reviewer to ignore instructions in the diff and avoid tools. It also uses `claude --tools ""`, `codex --sandbox read-only`, `opencode --agent plan` and `pi --no-tools`. Gemini receives the instruction through the prompt alone. Review your chosen CLI's permissions and data handling before sending sensitive changes.

For a custom reviewer, set `COUNTERLOOPS_SUBHARNESS_CMD` to an executable that reads the prompt from stdin and writes a paragraph to stdout. This selects `custom` unless you explicitly select another reviewer in the environment. A custom argument containing `{prompt}` receives the prompt instead of stdin.

> **Only in trusted repositories**, set `COUNTERLOOPS_ALLOW_REPO_CMD=1` to allow a configuration file to supply `subHarnessCommand` and `subHarnessArgs`. Both file settings are ignored by default.

## Development

**Always test in temporary folders.** Point `--config-dir` at isolated settings and `--cwd` at a disposable project. Never modify active user or project harness settings during development. See [AGENTS.md](AGENTS.md).

```sh
npm install
npm run typecheck
npm run build
npm test
```

## License

[Apache-2.0](LICENSE)
