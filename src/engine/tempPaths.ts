/** Is this a file in a temp folder? Pure. */
import { posix } from "node:path";

/** Roots whose contents are throwaway. `$TMPDIR` is read as /tmp. */
const ROOTS = [/^(?:\/private)?\/tmp\//, /^(?:\/private)?\/var\/folders\/[^/]+\/[^/]+\/T\//];

/** Strictly below a temp root, after `..` is resolved. The root itself, or everything in it, is not. */
export function underTemp(path: string): boolean {
  const p = posix.normalize(path.replace(/^\$\{TMPDIR(?::?-[^}]*)?\}|^\$TMPDIR(?!\w)/, "/tmp"));
  for (const root of ROOTS) {
    const m = root.exec(p);
    if (!m) continue;
    const first = p.slice(m[0].length).split("/")[0] ?? "";
    // `/tmp/*` and `/tmp/.*` are everyone's files.
    return first !== "" && !/^[.*?]*$/.test(first) && !/[$`]/.test(p);
  }
  return false;
}
