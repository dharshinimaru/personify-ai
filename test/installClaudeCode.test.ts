import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
  PERSONIFY_EVENTS,
  installClaudeCodeHooks,
  isInstalled,
  uninstallClaudeCodeHooks,
} from "../src/daemon/install/claudeCode.js";

// Wrap renameSync so one test can simulate a failure at the atomic-rename step.
// Default behaviour is the real implementation.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});

const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse", "PermissionRequest"]);
const userStop = { hooks: [{ type: "command", command: "user-stop-script" }] };

// ---- hard isolation guard -------------------------------------------------

const ALLOWED_ROOTS = [resolve(tmpdir()), realpathSync(tmpdir())];

/** Throws unless the path is inside os.tmpdir(). Every fs touch goes through this. */
function assertInTmp(p: string): string {
  const abs = resolve(p);
  const ok = ALLOWED_ROOTS.some((root) => abs.startsWith(root + sep));
  if (!ok) {
    throw new Error(`test guard: refusing to touch ${abs} (outside os.tmpdir() ${ALLOWED_ROOTS[0]})`);
  }
  return abs;
}

// ---- per-test temp directory ----------------------------------------------

let dir: string;

beforeEach(() => {
  // realpath so that paths the installer derives (it resolves symlinks) match ours on macOS
  dir = realpathSync(mkdtempSync(join(tmpdir(), "personify-install-test-")));
  assertInTmp(dir);
});

afterEach(() => {
  assertInTmp(dir);
  rmSync(dir, { recursive: true, force: true });
});

// ---- helpers ---------------------------------------------------------------

const p = (...parts: string[]): string => assertInTmp(join(dir, ...parts));

function writeJson(path: string, value: unknown): void {
  assertInTmp(path);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function readJson(path: string): any {
  return JSON.parse(readFileSync(assertInTmp(path), "utf8"));
}

function bytes(path: string): Buffer {
  return readFileSync(assertInTmp(path));
}

function mode(path: string): number {
  return statSync(assertInTmp(path)).mode & 0o777;
}

function listDir(d: string = dir): string[] {
  return readdirSync(assertInTmp(d)).sort();
}

function backupsOf(path: string): string[] {
  assertInTmp(path);
  const prefix = `${basename(path)}.personify-backup-`;
  return listDir(dirname(path))
    .filter((n) => n.startsWith(prefix))
    .map((n) => join(dirname(path), n));
}

function tempLeftovers(d: string = dir): string[] {
  return listDir(d).filter((n) => n.includes("personify-tmp"));
}

const install = (path: string, opts?: Parameters<typeof installClaudeCodeHooks>[1]) =>
  installClaudeCodeHooks(assertInTmp(path), opts);
const uninstall = (path: string) => uninstallClaudeCodeHooks(assertInTmp(path));
const installed = (path: string) => isInstalled(assertInTmp(path));

// ---- tests -----------------------------------------------------------------

describe("installClaudeCodeHooks", () => {
  it("creates a new file in a nonexistent nested path with all events and no backup", () => {
    const path = p("nested", "deeper", "settings.json");

    expect(install(path)).toEqual({ changed: true });
    expect(existsSync(path)).toBe(true);
    expect(mode(path)).toBe(0o600);
    expect(backupsOf(path)).toEqual([]);

    const json = readJson(path);
    expect(Object.keys(json.hooks).sort()).toEqual([...PERSONIFY_EVENTS].sort());

    for (const event of PERSONIFY_EVENTS) {
      const groups = json.hooks[event];
      expect(groups).toHaveLength(1);
      expect(groups[0].hooks).toEqual([
        { type: "command", command: `personify-hook claude_code ${event}` },
      ]);
      if (TOOL_EVENTS.has(event)) {
        expect(groups[0].matcher).toBe("*");
      } else {
        expect(groups[0]).not.toHaveProperty("matcher");
      }
    }

    const commands = PERSONIFY_EVENTS.flatMap((e) =>
      json.hooks[e].flatMap((g: { hooks: { command: string }[] }) => g.hooks.map((h) => h.command)),
    );
    expect(commands).toEqual(PERSONIFY_EVENTS.map((e) => `personify-hook claude_code ${e}`));
  });

  it("preserves other top-level keys and existing hooks for the same event, appending ours last", () => {
    const path = p("settings.json");
    writeJson(path, {
      model: "opus",
      env: { FOO: "1" },
      hooks: {
        Stop: [userStop, { hooks: [{ type: "command", command: "second-user-stop" }] }],
      },
    });

    expect(install(path)).toMatchObject({ changed: true });

    const json = readJson(path);
    expect(json.model).toBe("opus");
    expect(json.env).toEqual({ FOO: "1" });
    expect(json.hooks.Stop).toHaveLength(3);
    expect(json.hooks.Stop[0]).toEqual(userStop);
    expect(json.hooks.Stop[1]).toEqual({
      hooks: [{ type: "command", command: "second-user-stop" }],
    });
    expect(json.hooks.Stop[2]).toEqual({
      hooks: [{ type: "command", command: "personify-hook claude_code Stop" }],
    });
  });

  it("creates a byte-for-byte backup and preserves file mode", () => {
    const path = p("settings.json");
    const raw = Buffer.from(
      '{"theme":"dark",\n    "hooks":{"Stop":[{"hooks":[{"type":"command","command":"user-stop-script"}]}]}}',
    ); // deliberately no trailing newline and odd indentation
    writeFileSync(path, raw);
    chmodSync(path, 0o640);

    const res = install(path);

    expect(res.changed).toBe(true);
    const backups = backupsOf(path);
    expect(backups).toHaveLength(1);
    expect(res.backupPath).toBe(backups[0]);
    expect(basename(backups[0]!)).toMatch(/^settings\.json\.personify-backup-/);
    expect(readFileSync(backups[0]!).equals(raw)).toBe(true);
    expect(mode(backups[0]!)).toBe(0o640);
    expect(mode(path)).toBe(0o640);
  });

  it("names the backup from the injected clock", () => {
    const path = p("settings.json");
    writeJson(path, { theme: "dark" });
    const now = () => new Date("2026-01-02T03:04:05.678Z");

    const res = install(path, { now });

    expect(res.backupPath).toBe(`${path}.personify-backup-2026-01-02T03-04-05-678Z`);
  });

  it("adds a -1 suffix when the backup name is already taken", () => {
    const path = p("settings.json");
    writeJson(path, { theme: "dark" });
    const stamp = "2026-01-02T03-04-05-678Z";
    const now = () => new Date("2026-01-02T03:04:05.678Z");
    writeFileSync(`${path}.personify-backup-${stamp}`, "occupied-0");

    const res = install(path, { now });

    expect(res.backupPath).toBe(`${path}.personify-backup-${stamp}-1`);
    expect(readFileSync(`${path}.personify-backup-${stamp}`, "utf8")).toBe("occupied-0");
    expect(readJson(res.backupPath!)).toEqual({ theme: "dark" });
  });

  it("continues the suffix sequence when -1 is also taken", () => {
    const path = p("settings.json");
    writeJson(path, { theme: "dark" });
    const stamp = "2026-01-02T03-04-05-678Z";
    const now = () => new Date("2026-01-02T03:04:05.678Z");
    writeFileSync(`${path}.personify-backup-${stamp}`, "occupied-0");
    writeFileSync(`${path}.personify-backup-${stamp}-1`, "occupied-1");

    const res = install(path, { now });

    expect(res.backupPath).toBe(`${path}.personify-backup-${stamp}-2`);
    expect(readFileSync(`${path}.personify-backup-${stamp}-1`, "utf8")).toBe("occupied-1");
  });

  it("is idempotent: a second install changes nothing and makes no second backup", () => {
    const path = p("settings.json");
    writeJson(path, { theme: "dark" });
    expect(install(path).changed).toBe(true);

    const before = bytes(path);
    const backupsBefore = backupsOf(path);
    expect(backupsBefore).toHaveLength(1);

    expect(install(path)).toEqual({ changed: false });
    expect(bytes(path).equals(before)).toBe(true);
    expect(backupsOf(path)).toEqual(backupsBefore);
  });

  it("installs only the requested events when opts.events is given", () => {
    const path = p("settings.json");

    const res = install(path, { events: ["Stop", "PreToolUse"] });

    expect(res).toEqual({ changed: true });
    const json = readJson(path);
    expect(Object.keys(json.hooks).sort()).toEqual(["PreToolUse", "Stop"]);
    expect(json.hooks.PreToolUse[0].matcher).toBe("*");
    expect(json.hooks.Stop[0]).not.toHaveProperty("matcher");
    expect(installed(path)).toBe(false);
  });

  it("refuses malformed or wrongly-shaped files without touching bytes or creating a backup", () => {
    const cases: [string, string, RegExp][] = [
      ["malformed JSON", "{not json", /not valid JSON/],
      ["array root", "[]", /root is not a JSON object/],
      ["null root", "null", /root is not a JSON object/],
      ["non-object hooks (array)", JSON.stringify({ hooks: [] }), /"hooks" is not an object/],
      ["non-object hooks (string)", JSON.stringify({ hooks: "x" }), /"hooks" is not an object/],
      ["non-array hooks.Stop", JSON.stringify({ hooks: { Stop: {} } }), /hooks\.Stop is not an array/],
      [
        "non-array hooks.SessionStart",
        JSON.stringify({ hooks: { SessionStart: "x" } }),
        /hooks\.SessionStart is not an array/,
      ],
    ];

    for (const [label, text, re] of cases) {
      const path = p("settings.json");
      writeFileSync(path, text);
      const before = bytes(path);

      expect(() => install(path), label).toThrow(re);
      expect(bytes(path).equals(before), label).toBe(true);
      expect(backupsOf(path), label).toEqual([]);
      expect(listDir(), label).toEqual(["settings.json"]);
      rmSync(path);
    }
  });

  it("keeps a symlinked settings path as a link and writes through to the target", () => {
    const real = p("dotfiles", "settings.json");
    writeJson(real, { theme: "dark" });
    const link = p("link-settings.json");
    symlinkSync(real, link);

    expect(install(link).changed).toBe(true);

    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(real);
    expect(installed(real)).toBe(true);
    // backup lives beside the real target, not the link
    expect(backupsOf(real)).toHaveLength(1);
    expect(dirname(backupsOf(real)[0]!)).toBe(dirname(real));

    expect(uninstall(link).changed).toBe(true);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readJson(real)).toEqual({ theme: "dark" });
  });

  it("leaves no temp files behind after a successful install", () => {
    const path = p("settings.json");
    writeJson(path, { theme: "dark" });
    install(path);
    expect(tempLeftovers()).toEqual([]);
  });

  it("cleans up the temp file and leaves the original intact when the atomic rename fails", () => {
    const path = p("settings.json");
    writeJson(path, { theme: "dark" });
    const before = bytes(path);

    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw new Error("simulated rename failure");
    });

    expect(() => install(path)).toThrow("simulated rename failure");
    expect(tempLeftovers()).toEqual([]);
    expect(bytes(path).equals(before)).toBe(true);
  });

  it("cleans up the temp file when the rename fails for a file that did not exist", () => {
    const path = p("fresh", "settings.json");

    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw new Error("simulated rename failure");
    });

    expect(() => install(path)).toThrow("simulated rename failure");
    expect(existsSync(path)).toBe(false);
    expect(tempLeftovers(dirname(path))).toEqual([]);
  });
});

describe("isInstalled", () => {
  it("returns false for a missing file without creating it", () => {
    const path = p("missing.json");
    expect(installed(path)).toBe(false);
    expect(existsSync(path)).toBe(false);
  });

  it("returns false for a partial install and true for a full one", () => {
    const path = p("settings.json");
    install(path, { events: ["SessionStart", "Stop"] });
    expect(installed(path)).toBe(false);

    install(path);
    expect(installed(path)).toBe(true);
  });

  it("returns false after uninstall", () => {
    const path = p("settings.json");
    install(path);
    uninstall(path);
    expect(installed(path)).toBe(false);
  });
});

describe("uninstallClaudeCodeHooks", () => {
  it("removes only personify entries, keeping user hooks and unrelated keys", () => {
    const path = p("settings.json");
    const userBash = {
      matcher: "Bash",
      hooks: [{ type: "command", command: "user-bash-guard" }],
    };
    const userNotify = { hooks: [{ type: "command", command: "user-notify" }] };
    writeJson(path, {
      model: "opus",
      hooks: {
        Stop: [userStop],
        PreToolUse: [userBash],
        Notification: [userNotify],
      },
    });
    install(path);

    expect(uninstall(path)).toMatchObject({ changed: true });

    // events where only ours lived are pruned; the hooks key stays because user hooks remain
    expect(readJson(path)).toEqual({
      model: "opus",
      hooks: {
        Stop: [userStop],
        PreToolUse: [userBash],
        Notification: [userNotify],
      },
    });
  });

  it("keeps user commands that share a group with ours", () => {
    const path = p("settings.json");
    writeJson(path, {
      hooks: {
        PreToolUse: [
          {
            matcher: "*",
            hooks: [
              { type: "command", command: "user-guard" },
              { type: "command", command: "personify-hook claude_code PreToolUse" },
            ],
          },
        ],
      },
    });

    expect(uninstall(path)).toMatchObject({ changed: true });
    expect(readJson(path)).toEqual({
      hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "user-guard" }] }] },
    });
  });

  it("removes the hooks key entirely when nothing else is in it", () => {
    const path = p("settings.json");
    writeJson(path, { theme: "dark" });
    install(path);
    expect(uninstall(path)).toMatchObject({ changed: true });
    expect(readJson(path)).toEqual({ theme: "dark" });
    expect(readJson(path)).not.toHaveProperty("hooks");
  });

  it("is a no-op when not installed: changed false, file untouched, no backup", () => {
    const path = p("settings.json");
    writeJson(path, { hooks: { Stop: [userStop] } });
    const before = bytes(path);

    expect(uninstall(path)).toEqual({ changed: false });
    expect(bytes(path).equals(before)).toBe(true);
    expect(backupsOf(path)).toEqual([]);
  });

  it("is a no-op for a missing file or a file with no hooks key", () => {
    const missing = p("missing.json");
    expect(uninstall(missing)).toEqual({ changed: false });
    expect(existsSync(missing)).toBe(false);

    const noHooks = p("no-hooks.json");
    writeJson(noHooks, { theme: "dark" });
    const before = bytes(noHooks);
    expect(uninstall(noHooks)).toEqual({ changed: false });
    expect(bytes(noHooks).equals(before)).toBe(true);
    expect(backupsOf(noHooks)).toEqual([]);
  });

  it("backs up the installed file before changing it", () => {
    const path = p("settings.json");
    const raw = Buffer.from('{"theme":"dark"}'); // original, no trailing newline
    writeFileSync(path, raw);
    chmodSync(path, 0o600);
    install(path);
    const installedBytes = bytes(path);
    expect(backupsOf(path)).toHaveLength(1);

    expect(uninstall(path).changed).toBe(true);

    const backups = backupsOf(path);
    expect(backups).toHaveLength(2);
    const matching = backups.filter((b) => readFileSync(b).equals(installedBytes));
    expect(matching).toHaveLength(1);
    expect(mode(matching[0]!)).toBe(0o600);
  });

  it("round-trips install then uninstall to a semantically equal JSON document", () => {
    const path = p("settings.json");
    const original = {
      model: "opus",
      permissions: { allow: ["Bash(ls)"] },
      hooks: {
        Stop: [userStop],
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: "user-guard" }] },
        ],
      },
    };
    writeJson(path, original);

    install(path);
    uninstall(path);

    expect(readJson(path)).toEqual(original);
  });

  it("round-trips a document that had no hooks key", () => {
    const path = p("settings.json");
    writeJson(path, { model: "opus" });
    install(path);
    uninstall(path);
    expect(readJson(path)).toEqual({ model: "opus" });
  });

  it.each([
    ["malformed JSON", "{not json"],
    ["array root", "[]"],
    ["non-object hooks", JSON.stringify({ hooks: [] })],
  ])("refuses to uninstall from %s and leaves bytes untouched", (_label, text) => {
    const path = p("settings.json");
    writeFileSync(path, text);
    const before = bytes(path);

    expect(() => uninstall(path)).toThrow();
    expect(bytes(path).equals(before)).toBe(true);
    expect(backupsOf(path)).toEqual([]);
  });
});

describe("commands containing personify-hook (hand-edited or lookalike)", () => {
  const edited = [
    { hooks: [{ type: "command", command: "personify-hook cursor Stop" }] },
    { hooks: [{ type: "command", command: "mytool log; personify-hook claude_code Stop" }] },
  ];

  it("install finds them, reports them, and does not add a duplicate for that event", () => {
    const path = p("settings.json");
    writeJson(path, { hooks: { Stop: edited } });

    const r = install(path);
    expect(r.changed).toBe(true);
    expect(r.nonstandard).toEqual([
      { event: "Stop", command: "personify-hook cursor Stop" },
      { event: "Stop", command: "mytool log; personify-hook claude_code Stop" },
    ]);
    const json = readJson(path);
    expect(json.hooks.Stop).toEqual(edited); // left exactly as the user wrote them
    expect(installed(path)).toBe(true);
  });

  it("uninstall removes them and reports which were not the exact commands we write", () => {
    const path = p("settings.json");
    writeJson(path, { hooks: { Stop: edited } });

    const r = uninstall(path);
    expect(r).toMatchObject({ changed: true, backupPath: expect.any(String) });
    expect(r.removedNonstandard).toHaveLength(2);
    expect(readJson(path)).toEqual({});
  });

  it("never touches a different tool whose name merely ends in personify-hook", () => {
    const path = p("settings.json");
    const other = [{ hooks: [{ type: "command", command: "my-personify-hook claude_code Stop" }] }];
    writeJson(path, { hooks: { Stop: other } });

    const r = install(path);
    expect(r.nonstandard).toBeUndefined();
    expect(readJson(path).hooks.Stop).toHaveLength(2); // ours was added beside it
    expect(readJson(path).hooks.Stop[0]).toEqual(other[0]);

    uninstall(path);
    expect(readJson(path)).toEqual({ hooks: { Stop: other } });
  });
});
