import { describe, expect, it } from "vitest";
import { redLineHit } from "../src/daemon/autoAnswer.js";
import { matchRedLine } from "../src/engine/redLines.js";
import { effectsOf } from "../src/engine/commandShape.js";
import { underTemp } from "../src/engine/tempPaths.js";
import type { AgentEvent, RedLine } from "../src/shared/schema.js";
import { CREDENTIALS_HELD, FREE, HELD, HELD_TOOLS, REPORTED, REPORTED_TOOLS, type Case } from "./fixtures/redline_cases.js";

const CWD = "/Users/someone/work/app";
const LINES: RedLine[] = [
  ...(["delete_files", "force_push", "rewrite_history", "db_migration", "add_dependency"] as const).map((action): RedLine => ({ kind: "action", action })),
  ...["src/shared/**", "db/schema.sql", "**migrations**", ".github/workflows/**"].map((glob): RedLine => ({ kind: "path", glob })),
];

const call = (c: Case): { tool: string; input: Record<string, unknown> } => (c.tool ? { tool: c.tool.name, input: c.tool.input } : { tool: "Bash", input: { command: c.command } });

/** What stops this: a red line, or the credential rule. */
function stops(c: Case): string | null {
  const { tool, input } = call(c);
  const cred = matchRedLine({ tool, description: `${tool}: ${String(input.command ?? input.file_path)}`, input });
  if (cred.matched) return `credential:${cred.rule}`;
  const event = { id: "e", agent: "claude_code", kind: "pre_tool", sessionId: "s", cwd: CWD, timestamp: "2026-01-01T00:00:00Z", tool: { name: tool, input } } as AgentEvent;
  return redLineHit(event, LINES, input);
}

describe("no false holds", () => {
  it.each([...REPORTED, ...REPORTED_TOOLS])("reported: $why", (c) => expect(stops(c)).toBeNull());
  it.each(FREE)("$why", (c) => expect(stops(c)).toBeNull());
});

describe("still held", () => {
  it.each([...HELD, ...HELD_TOOLS])("$why", (c) => expect(stops(c)).not.toBeNull());
  it.each(CREDENTIALS_HELD)("credential: $why", (c) => expect(stops(c)).toMatch(/^credential:/));
});

describe("reading a command", () => {
  it("handles argv arrays", () => {
    expect([...effectsOf(["bash", "-lc", "git push -f"], CWD).actions]).toEqual(["force_push"]);
    expect([...effectsOf(["git", "push", "origin", "main"], CWD).actions]).toEqual([]);
  });

  it("says when it could not read to the end", () => {
    let nested = "git status";
    for (let i = 0; i < 12; i++) nested = `bash -c ${JSON.stringify(nested)}`;
    expect(effectsOf(nested, CWD).unread).toBe(true);
    expect(effectsOf("$TOOL -rf src", CWD).unread).toBe(true);
  });

  it("never treats the project itself as throwaway", () => {
    expect([...effectsOf("rm -rf src", "/tmp/copy").actions]).toEqual(["delete_files"]);
    expect([...effectsOf("rm -rf /tmp/other", "/tmp/copy").actions]).toEqual([]);
  });

  it("knows what is in a temp folder", () => {
    for (const p of ["/tmp/a", "/private/tmp/a/b", "/var/folders/ab/cd/T/x", "$TMPDIR/x", "${TMPDIR:-/tmp}/x"]) expect(underTemp(p), p).toBe(true);
    for (const p of ["/tmp", "/tmp/", "/tmp/*", "/tmp/../etc", "/tmp/$X", "/var/log/x", "tmp/a", "$TMPDIR", "~/tmp/x"]) expect(underTemp(p), p).toBe(false);
  });
});
