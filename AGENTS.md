# CounterLoops

## CRITICAL: harness safety

> This is the development project for CounterLoops. Always use custom configuration folders (e.g., temporary directories or explicit `--config-dir` / `--cwd` flags) for all harness work and tests to avoid making breaking changes to the currently running harness. Never modify `~/.claude`, `~/.codex`, `~/.gemini`, `~/.config/opencode`, `~/.pi`, or the repository's live harness configuration directories during development or testing.

## Conventions

- Node 20+, TypeScript, ESM only. Relative imports end in `.js`.
- Zero runtime dependencies: only `node:` built-ins. `typescript` and `@types/node` are the only dev dependencies.
- Shared interfaces live in `src/types.ts`.
- Run programs with an argument array (`execFileSync("git", [...])`), never through a shell string.
- Must work on Windows, macOS and Linux.
- Tests are `test/*.test.ts`, using `node:test` and `node:assert/strict`. They work only in `fs.mkdtempSync` directories, which they remove.

## Commands

- `npm install`: install the dev dependencies
- `npm run build`: compile `src/` to `dist/`
- `npm run typecheck`: check `src/` and `test/`
- `npm test`: build, compile the tests to `dist-test/` and run them
