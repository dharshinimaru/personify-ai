/**
 * Path scrubbing: replace home directories with "~" so usernames never leave the pipeline.
 * Handles the current user's home plus generic /Users/<n>/, /home/<n>/, /root/ and
 * C:\Users\<n>\ prefixes (transcripts may come from other machines).
 */
import { homedir } from "node:os";

const GENERIC_HOME = /^(?:\/Users\/[^/\\\s]+|\/home\/[^/\\\s]+|\/root|[A-Za-z]:[\\/]+Users[\\/]+[^/\\\s]+)(?=[/\\]|$)/i;

export function tildify(p: string, home: string = homedir()): string {
  if (typeof p !== "string" || p.length === 0) return "";
  const h = home.replace(/[\\/]+$/, "");
  if (h.length > 1 && (p === h || p.startsWith(h + "/") || p.startsWith(h + "\\"))) {
    return "~" + p.slice(h.length);
  }
  return p.replace(GENERIC_HOME, "~");
}
