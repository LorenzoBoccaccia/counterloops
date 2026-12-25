// Runs the compiled counterpart of every test/*.test.ts. The files are listed
// here because `node --test` treats globs and directories differently across
// Node 20, 22 and 24; going from the sources also skips stale build output.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const files = readdirSync(path.join(root, "test"), { recursive: true })
  .map(String)
  .filter((file) => file.endsWith(".test.ts"))
  .sort()
  .map((file) => path.join("dist-test", "test", file.replace(/\.ts$/, ".js")));

if (files.length === 0) {
  console.error("No tests found.");
  process.exit(1);
}

const result = spawnSync(
  process.execPath,
  ["--enable-source-maps", "--test", ...process.argv.slice(2), ...files],
  { cwd: root, stdio: "inherit" },
);
if (result.error) throw result.error;
process.exit(result.status ?? 1);
