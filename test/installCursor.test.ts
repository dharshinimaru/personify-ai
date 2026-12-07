import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

const fsState = vi.hoisted(() => ({ failRename: false }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (fsState.failRename) throw new Error("simulated rename failure");
      return actual.renameSync(...args);
    },
  };
});

import {
  CURSOR_HOOK_EVENTS,
  install,
  personifyCommand,
  uninstall,
} from "../src/daemon/install/cursor.js";

// ---- hard isolation guard -------------------------------------------------

const ALLOWED_ROOTS = [resolve(tmpdir()), realpathSync(tmpdir())];

/** Throws unless the path is inside os.tmpdir(). */
function assertInTmp(p: string): string {
  const abs = resolve(p);
  if (!ALLOWED_ROOTS.some((root) => abs.startsWith(root + sep))) {
    throw new Error(`test guard: refusing to touch ${abs} (outside os.tmpdir() ${ALLOWED_ROOTS[0]})`);
  }
  return abs;
}

type Hooks = Record<string, Array<Record<string, unknown>>>;

let dir: string;
let path: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "personify-cursor-test-")));
  assertInTmp(dir);
  path = assertInTmp(join(dir, "hooks.json"));
  fsState.failRename = false;
});

afterEach(() => {
  fsState.failRename = false;
  rmSync(assertInTmp(dir), { recursive: true, force: true });
});

function readJson(p: string): Record<string, unknown> {
  return JSON.parse(readFileSync(assertInTmp(p), "utf8")) as Record<string, unknown>;
}
function hooksOf(p: string): Hooks {
  return readJson(p).hooks as Hooks;
}
function backups(): string[] {
  return readdirSync(dir)
    .filter((f) => f.startsWith("hooks.json.personify-backup-"))
    .sort()
    .map((f) => join(dir, f));
}
function leftovers(): string[] {
  return readdirSync(dir).filter((f) => f.includes("personify-tmp"));
}
function write(obj: unknown): string {
  const text = typeof obj === "string" ? obj : JSON.stringify(obj, null, 2);
  writeFileSync(path, text);
  return text;
}

describe("install/uninstall Cursor hooks.json", () => {
  it("creates a version-1 file with personify-hook cursor <event> for every event, no backup", () => {
    const res = install(path);
    expect(res).toEqual({ changed: true });
    const doc = readJson(path);
    expect(doc.version).toBe(1);
    const hooks = doc.hooks as Hooks;
    expect(Object.keys(hooks).sort()).toEqual([...CURSOR_HOOK_EVENTS].sort());
    for (const event of CURSOR_HOOK_EVENTS) {
      expect(hooks[event]).toEqual([{ command: `personify-hook cursor ${event}` }]);
    }
    expect(backups()).toEqual([]);
    expect(leftovers()).toEqual([]);
  });

  it("does not subscribe to content-bearing events", () => {
    install(path);
    const hooks = hooksOf(path);
    for (const e of ["beforeReadFile", "afterShellExecution", "afterAgentResponse"]) {
      expect(hooks[e]).toBeUndefined();
      expect((CURSOR_HOOK_EVENTS as readonly string[]).includes(e)).toBe(false);
    }
  });

  it("personifyCommand matches the installed command exactly", () => {
    expect(personifyCommand("preToolUse")).toBe("personify-hook cursor preToolUse");
  });

  it("keeps existing hooks in order and appends personify", () => {
    write({
      version: 1,
      hooks: {
        afterFileEdit: [
          { command: "a.sh", timeout: 10 },
          { command: "b.sh" },
        ],
        beforeShellExecution: [{ command: "./hooks/block-git.sh", matcher: "git " }],
        customEvent: [{ command: "x" }],
      },
    });
    install(path);
    const hooks = hooksOf(path);
    expect(hooks.afterFileEdit).toEqual([
      { command: "a.sh", timeout: 10 },
      { command: "b.sh" },
      { command: "personify-hook cursor afterFileEdit" },
    ]);
    expect(hooks.beforeShellExecution).toEqual([
      { command: "./hooks/block-git.sh", matcher: "git " },
      { command: "personify-hook cursor beforeShellExecution" },
    ]);
    expect(hooks.customEvent).toEqual([{ command: "x" }]);
  });

  it("preserves unknown top-level keys", () => {
    write({ version: 1, extra: { keep: true }, hooks: {} });
    install(path);
    expect(readJson(path).extra).toEqual({ keep: true });
  });

  it("does not set failClosed on personify entries", () => {
    install(path);
    const hooks = hooksOf(path);
    for (const event of CURSOR_HOOK_EVENTS) {
      expect(hooks[event]![0]!.failClosed).toBeUndefined();
    }
  });

  it("preserves an existing version value", () => {
    write({ version: 7, hooks: {} });
    install(path);
    expect(readJson(path).version).toBe(7);
  });

  describe("idempotent no-op", () => {
    it("does not rewrite, back up, or touch mtime/bytes/version when everything is present", () => {
      install(path);
      // Hand-edit to a non-canonical format and odd version so any rewrite is visible.
      const doc = readJson(path);
      doc.version = 3;
      const text = JSON.stringify(doc); // compact, differs from our 2-space output
      write(text);
      const old = new Date("2020-01-01T00:00:00Z");
      utimesSync(path, old, old);
      const before = statSync(path).mtimeMs;

      const res = install(path);
      expect(res).toEqual({ changed: false });
      expect(readFileSync(path, "utf8")).toBe(text);
      expect(statSync(path).mtimeMs).toBe(before);
      expect(backups()).toEqual([]);
    });

    it("a second install does not duplicate entries", () => {
      install(path);
      install(path);
      const hooks = hooksOf(path);
      for (const event of CURSOR_HOOK_EVENTS) expect(hooks[event]).toHaveLength(1);
    });

    it("uninstall with nothing to remove does not write or back up", () => {
      const text = write({ version: 2, hooks: { stop: [{ command: "mine.sh" }] } });
      const old = new Date("2020-01-01T00:00:00Z");
      utimesSync(path, old, old);
      const before = statSync(path).mtimeMs;
      expect(uninstall(path)).toEqual({ changed: false });
      expect(readFileSync(path, "utf8")).toBe(text);
      expect(statSync(path).mtimeMs).toBe(before);
      expect(backups()).toEqual([]);
    });
  });

  describe("refuses unexpected shapes (file untouched, no backup)", () => {
    const cases: Array<[string, unknown]> = [
      ["invalid JSON", "{not json"],
      ["root is an array", []],
      ["root is a string", "just a string"],
      ["root is null", null],
      ["hooks is an array", { version: 1, hooks: [{ command: "x" }] }],
      ["hooks is a string", { version: 1, hooks: "nope" }],
      ["hooks is null", { version: 1, hooks: null }],
      ["event value is a string", { version: 1, hooks: { stop: "x.sh" } }],
      ["event value is a number", { version: 1, hooks: { stop: 5 } }],
      ["event value is a single command object", { version: 1, hooks: { stop: { command: "already.sh" } } }],
      ["event value is null", { version: 1, hooks: { stop: null } }],
    ];
    for (const [name, content] of cases) {
      it(name, () => {
        const text = typeof content === "string" && name === "invalid JSON" ? content : JSON.stringify(content);
        writeFileSync(path, text);
        const old = new Date("2020-01-01T00:00:00Z");
        utimesSync(path, old, old);
        const before = statSync(path).mtimeMs;
        expect(() => install(path)).toThrow(/Refusing to modify/);
        expect(readFileSync(path, "utf8")).toBe(text);
        expect(statSync(path).mtimeMs).toBe(before);
        expect(backups()).toEqual([]);
        expect(leftovers()).toEqual([]);
      });
    }

    it("a malformed event that appears AFTER valid ones still leaves the file untouched", () => {
      const text = write({ version: 1, hooks: { stop: [], sessionStart: "bad" } });
      expect(() => install(path)).toThrow(/sessionStart is not an array/);
      expect(readFileSync(path, "utf8")).toBe(text);
      expect(backups()).toEqual([]);
    });

    it("uninstall also refuses malformed hooks / root", () => {
      for (const bad of [[], { hooks: [] }, { hooks: "x" }]) {
        const text = write(bad);
        expect(() => uninstall(path)).toThrow(/Refusing to modify/);
        expect(readFileSync(path, "utf8")).toBe(text);
        expect(backups()).toEqual([]);
      }
    });
  });

  describe("backups", () => {
    it("backs up byte-for-byte before modifying, with a timestamped name", () => {
      const text = '{"version":1,"hooks":{"stop":[{"command":"keep-me"}]}}\n\n';
      write(text);
      const res = install(path, { now: () => new Date("2026-01-02T03:04:05.678Z") });
      expect(res.backupPath).toBe(`${path}.personify-backup-2026-01-02T03-04-05-678Z`);
      expect(readFileSync(res.backupPath!, "utf8")).toBe(text);
      expect(hooksOf(path).stop![0]).toEqual({ command: "keep-me" });
    });

    it("adds -1/-2 suffixes on timestamp collision", () => {
      const now = () => new Date("2026-01-02T03:04:05.678Z");
      const stamp = "2026-01-02T03-04-05-678Z";
      write({ version: 1, hooks: {} });
      const r1 = install(path, { now });
      uninstall(path, { now });
      const r3 = install(path, { now });
      expect(r1.backupPath).toBe(`${path}.personify-backup-${stamp}`);
      expect(backups()).toContain(`${path}.personify-backup-${stamp}-1`);
      expect(r3.backupPath).toBe(`${path}.personify-backup-${stamp}-2`);
    });

    it("never overwrites an existing backup", () => {
      const now = () => new Date("2026-01-02T03:04:05.678Z");
      write({ version: 1, hooks: {} });
      const first = install(path, { now }).backupPath!;
      writeFileSync(first, "PRECIOUS");
      uninstall(path, { now });
      expect(readFileSync(first, "utf8")).toBe("PRECIOUS");
    });

    it("uninstall backs up the current content before modifying", () => {
      install(path);
      const before = readFileSync(path, "utf8");
      const res = uninstall(path);
      expect(res.changed).toBe(true);
      expect(readFileSync(res.backupPath!, "utf8")).toBe(before);
    });

    it("stale-backup scenario: user edits between installs, new backup holds CURRENT content", () => {
      write({ version: 1, hooks: { stop: [{ command: "old.sh" }] } });
      const b1 = install(path).backupPath!;
      const original = readFileSync(b1, "utf8");

      // User edits: adds a hook and removes one personify entry.
      const doc = readJson(path);
      const hooks = doc.hooks as Hooks;
      hooks.afterFileEdit = [{ command: "user-added.sh" }, ...(hooks.afterFileEdit ?? [])];
      delete hooks.sessionEnd;
      write(doc);
      const edited = readFileSync(path, "utf8");

      const b2 = install(path).backupPath!;
      expect(b2).not.toBe(b1);
      expect(readFileSync(b2, "utf8")).toBe(edited);
      expect(readFileSync(b1, "utf8")).toBe(original);
      expect(hooksOf(path).afterFileEdit![0]).toEqual({ command: "user-added.sh" });
      expect(hooksOf(path).sessionEnd).toEqual([{ command: "personify-hook cursor sessionEnd" }]);
    });
  });

  describe("atomic writes", () => {
    it("failed write leaves the original intact and no temp files", () => {
      const text = write({ version: 1, hooks: { stop: [{ command: "keep.sh" }] } });
      fsState.failRename = true;
      expect(() => install(path)).toThrow(/simulated rename failure/);
      expect(readFileSync(path, "utf8")).toBe(text);
      expect(leftovers()).toEqual([]);
      fsState.failRename = false;
    });

    it("failed uninstall write leaves the original intact and no temp files", () => {
      install(path);
      const text = readFileSync(path, "utf8");
      fsState.failRename = true;
      expect(() => uninstall(path)).toThrow(/simulated rename failure/);
      expect(readFileSync(path, "utf8")).toBe(text);
      expect(leftovers()).toEqual([]);
    });

    it("preserves file mode", () => {
      write({ version: 1, hooks: {} });
      chmodSync(path, 0o640);
      install(path);
      expect(statSync(path).mode & 0o777).toBe(0o640);
      uninstall(path);
      expect(statSync(path).mode & 0o777).toBe(0o640);
      expect(statSync(backups()[0]!).mode & 0o777).toBe(0o640);
    });

    it("writes through a symlink without replacing it", () => {
      const real = assertInTmp(join(dir, "real-hooks.json"));
      writeFileSync(real, JSON.stringify({ version: 1, hooks: {} }));
      const link = assertInTmp(join(dir, "link.json"));
      symlinkSync(real, link);
      install(link);
      expect(statSync(link).isFile()).toBe(true);
      expect(readdirSync(dir)).toContain("link.json");
      // still a symlink
      expect(realpathSync(link)).toBe(real);
      expect((readJson(real).hooks as Hooks).stop).toBeDefined();
      expect(existsSync(`${link}.personify-backup-x`)).toBe(false);
    });
  });

  describe("uninstall", () => {
    it("removes only personify entries and leaves others", () => {
      write({
        version: 1,
        hooks: {
          afterFileEdit: [{ command: "format.sh" }],
          sessionStart: [{ command: "mine.sh" }],
        },
      });
      install(path);
      uninstall(path);
      const doc = readJson(path);
      expect(doc.version).toBe(1);
      const hooks = doc.hooks as Hooks;
      expect(hooks.afterFileEdit).toEqual([{ command: "format.sh" }]);
      expect(hooks.sessionStart).toEqual([{ command: "mine.sh" }]);
      expect(hooks.preToolUse).toBeUndefined();
      expect(JSON.stringify(doc)).not.toContain("personify-hook");
    });

    it("also removes entries from older installs of now-unsubscribed events", () => {
      write({
        version: 1,
        hooks: {
          beforeReadFile: [{ command: "personify-hook cursor beforeReadFile" }, { command: "u.sh" }],
          afterAgentResponse: [{ command: "personify-hook cursor afterAgentResponse" }],
        },
      });
      uninstall(path);
      const hooks = hooksOf(path);
      expect(hooks.beforeReadFile).toEqual([{ command: "u.sh" }]);
      expect(hooks.afterAgentResponse).toBeUndefined();
    });

    it("is a no-op when the file is missing", () => {
      expect(uninstall(path)).toEqual({ changed: false });
      expect(existsSync(path)).toBe(false);
    });

    it("on a file we created leaves version 1 and empty hooks", () => {
      install(path);
      uninstall(path);
      const doc = readJson(path);
      expect(doc.version).toBe(1);
      expect(doc.hooks).toEqual({});
    });
  });

  describe("API hygiene", () => {
    it("throws when hooksPath is empty", () => {
      expect(() => install("")).toThrow(/hooksPath/);
      expect(() => uninstall("")).toThrow(/hooksPath/);
    });

    it("requires an explicit path: calling with undefined throws and creates nothing", () => {
      const cwdBefore = readdirSync(process.cwd());
      expect(() => (install as (p?: string) => unknown)(undefined)).toThrow(/hooksPath/);
      expect(() => (uninstall as (p?: string) => unknown)(undefined)).toThrow(/hooksPath/);
      expect(readdirSync(process.cwd())).toEqual(cwdBefore);
    });
  });
});
