import path from "node:path";
import { fileURLToPath } from "node:url";
import { findOnPath, findProgram, getEnvValue } from "../exec.js";
import type { InstallOptions } from "./types.js";

/** The command-line program of this copy of CounterLoops. */
export const CLI_PATH = fileURLToPath(new URL("../cli.js", import.meta.url));

/**
 * Shell text that runs CounterLoops, for harnesses that hand hooks to a shell.
 * On Windows that is Git Bash or PowerShell, or for Codex cmd.exe, which would
 * run a node.exe lying in the repository: hence `absoluteNode`.
 */
export function shellCommand(options: InstallOptions, absoluteNode = false): string {
  if (options.bin !== undefined) return options.bin.trim();
  if (process.platform !== "win32") return `node '${CLI_PATH.replaceAll("'", "'\\''")}'`;

  if (/["$`%]/.test(CLI_PATH + process.execPath)) {
    throw new Error(`the path ${CLI_PATH} cannot be written safely in a hook; use --bin`);
  }
  if (!absoluteNode) return `node "${CLI_PATH.replaceAll("\\", "/")}"`;
  // Quoted as a whole, PowerShell would take it for a string, not a program.
  const node = process.execPath.split("\\").map((part) => (/^[\w.:~-]*$/.test(part) ? part : `"${part}"`)).join("\\");
  return `${node} "${CLI_PATH}"`;
}

/** Program and arguments that run CounterLoops without a shell, for our plugins. */
export function directCommand(options: InstallOptions): string[] {
  if (options.bin === undefined) return [process.execPath, CLI_PATH];

  const env = options.env ?? process.env;
  const [command = "", ...args] = splitWords(options.bin);
  const program = /[\\/]/.test(command) ? findProgram(path.resolve(command)) : findOnPath(command, env);
  if (program === null) throw new Error(`${command || "the command of --bin"} was not found`);
  if (process.platform !== "win32" || !/\.(cmd|bat)$/i.test(program)) return [program, ...args];

  // Batch files, such as npx, only run through cmd.exe.
  const unsafe = [program, ...args].find((word) => /["%&|<>^\r\n]/.test(word));
  if (unsafe !== undefined) throw new Error(`a batch file cannot be given this safely: ${unsafe}`);
  const cmd = path.join(getEnvValue(env, "SystemRoot") ?? "C:\\Windows", "System32", "cmd.exe");
  // With "call" in front, cmd.exe leaves the quotes around the program alone.
  return [cmd, "/d", "/c", "call", program, ...args];
}

function splitWords(text: string): string[] {
  const words = text.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g) ?? [];
  return words.map((word) => word.replace(/"([^"]*)"|'([^']*)'/g, (_, double, single) => double ?? single));
}
