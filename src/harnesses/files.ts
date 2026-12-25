import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Content of the file without a byte order mark, or null if there is no file. */
export function readTextFile(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8").replace(/^﻿/, "");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Replaces the file in one step, so that a harness never reads half of it. */
export function writeTextFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Settings are often links into a folder of dotfiles; those must stay links.
  const target = fs.existsSync(file) ? fs.realpathSync(file) : file;
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, content);
    if (fs.existsSync(target)) fs.chmodSync(temp, fs.statSync(target).mode);
    fs.renameSync(temp, target);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}
