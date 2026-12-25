import type { HarnessName } from "../types.js";
import { agyAdapter } from "./agy.js";
import { claudeAdapter } from "./claude.js";
import { codexAdapter } from "./codex.js";
import { geminiAdapter } from "./gemini.js";
import { kiroAdapter } from "./kiro.js";
import { opencodeAdapter } from "./opencode.js";
import { piAdapter } from "./pi.js";
import type { HarnessAdapter } from "./types.js";

export * from "./types.js";
export { agyAdapter, claudeAdapter, codexAdapter, geminiAdapter, kiroAdapter, opencodeAdapter, piAdapter };

const ADAPTERS: Readonly<Record<HarnessName, HarnessAdapter>> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  gemini: geminiAdapter,
  opencode: opencodeAdapter,
  pi: piAdapter,
  agy: agyAdapter,
  kiro: kiroAdapter,
};

export const HARNESS_NAMES = Object.keys(ADAPTERS) as readonly HarnessName[];

export function isHarnessName(name: string): name is HarnessName {
  return Object.hasOwn(ADAPTERS, name);
}

/** The adapter of a harness; throws if there is none of that name. */
export function getHarnessAdapter(name: string): HarnessAdapter {
  if (!isHarnessName(name)) throw new Error(`unknown harness "${name}": expected ${HARNESS_NAMES.join(", ")}`);
  return ADAPTERS[name];
}
