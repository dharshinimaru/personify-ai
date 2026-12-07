/** Settings file shared by the local model settings: KEY=value lines, mode 0600. */
import { homedir } from "node:os";
import { join } from "node:path";

/** `dir` is the .personify directory; PERSONIFY_HOME overrides ~/.personify (same rule as the daemon). */
export function configPath(dir: string = process.env.PERSONIFY_HOME || join(homedir(), ".personify")): string {
  return join(dir, "config");
}

export function parseConfig(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = (m[2] ?? "").trim();
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) v = v.slice(1, -1);
    out[m[1]!] = v;
  }
  return out;
}
