import { mkdirSync, mkdtempSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeEnv, type CliEnv } from "../../src/cli/env.js";

export function tempHome(): { env: CliEnv; cleanup: () => void; home: string } {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "personify-cli-")));
  return { env: makeEnv(home, 0), home, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

export function makeRepo(home: string, name: string): string {
  const root = join(home, "code", name);
  mkdirSync(join(root, ".git"), { recursive: true });
  return root;
}

/** Claude Code's project directory name for a working directory. */
export const projectDirFor = (cwd: string): string => cwd.replace(/[^A-Za-z0-9]/g, "-");

/** Write a minimal transcript into the project dir Claude Code would use for `cwd`. */
export function writeTranscript(env: CliEnv, session: string, cwd: string, lines: object[] = []): string {
  const dir = join(env.claudeProjectsDir, projectDirFor(cwd));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${session}.jsonl`);
  const head = { type: "user", sessionId: session, cwd, timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: "hi" } };
  writeFileSync(file, [head, ...lines].map((l) => JSON.stringify(l)).join("\n") + "\n");
  return file;
}
