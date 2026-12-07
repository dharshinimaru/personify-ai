/** Read-only check of which agents currently have personify hooks installed. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isInstalled } from "../daemon/install/claudeCode.js";
import { hasMarker } from "../daemon/install/match.js";
import type { AgentName } from "../shared/schema.js";
import type { CliEnv } from "./env.js";

/** True when any string value in the parsed hooks file is a command running `personify-hook`. */
const anyCommand = (v: unknown): boolean =>
  typeof v === "string" ? hasMarker(v) : Array.isArray(v) ? v.some(anyCommand) : typeof v === "object" && v !== null ? Object.values(v).some(anyCommand) : false;

const contains = (file: string): boolean => {
  try {
    return existsSync(file) && anyCommand(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return false;
  }
};

export function hooksInstalled(env: CliEnv): Record<AgentName, boolean> {
  let claude = false;
  try {
    claude = isInstalled(env.claudeSettingsPath);
  } catch {
    claude = false;
  }
  return {
    claude_code: claude,
    cursor: contains(env.cursorHooksPath),
    codex: contains(join(env.codexDir, "hooks.json")),
  };
}

export const AGENT_LABEL: Record<AgentName, string> = { claude_code: "Claude Code", cursor: "Cursor", codex: "Codex" };
