import fs from "node:fs";
import path from "node:path";

/** What Windows can start directly. */
export const NATIVE_EXTENSIONS: readonly string[] = [".com", ".exe"];
/** What it can start with the help of cmd.exe as well. */
export const COMMAND_EXTENSIONS: readonly string[] = [...NATIVE_EXTENSIONS, ".bat", ".cmd"];

/** Value of a variable; Windows ignores the case of the name, a copied environment does not. */
export function getEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (process.platform !== "win32" || env[name] !== undefined) return env[name];
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

/**
 * Absolute path of the program that `command` names, or null. Only absolute
 * PATH entries are searched, never the working directory: left to itself,
 * Windows would first run a program of that name lying in the repository.
 */
export function findOnPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  extensions: readonly string[] = COMMAND_EXTENSIONS,
): string | null {
  for (const entry of (getEnvValue(env, "PATH") ?? "").split(path.delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, "$1");
    if (!path.isAbsolute(dir)) continue;
    const found = findProgram(path.join(dir, command), extensions);
    if (found !== null) return found;
  }
  return null;
}

/** `file` itself if it can be run, or on Windows with one of the extensions added. */
export function findProgram(file: string, extensions: readonly string[] = COMMAND_EXTENSIONS): string | null {
  if (process.platform !== "win32") return isExecutable(file) ? file : null;
  if (extensions.includes(path.extname(file).toLowerCase()) && isExecutable(file)) return file;
  return extensions.map((extension) => file + extension).find(isExecutable) ?? null;
}

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}
