import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { redactCommand } from "../src/daemon/normalize/redactCommand.js";
import { normalizeClaudeCode } from "../src/daemon/normalize/claudeCode.js";
import { normalize as normalizeCursor } from "../src/daemon/normalize/cursor.js";
import { handleEvent, startServer } from "../src/daemon/server.js";
import { openStore, type Store } from "../src/daemon/store.js";

const NOW = () => new Date("2026-01-02T03:04:05.000Z");
const CWD = "/Users/someone/projects/my-repo";

/** Serialize anything and assert none of the secrets appear in it. */
function expectNoSecret(value: unknown, secrets: string[]): void {
  const s = JSON.stringify(value);
  for (const secret of secrets) expect(s).not.toContain(secret);
}

function redacted(cmd: string): string {
  return redactCommand(cmd).command;
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. redactCommand: secret-bearing commands
// ─────────────────────────────────────────────────────────────────────────────

describe("redactCommand: secret-bearing commands leak nothing", () => {
  const cases: Array<{ name: string; cmd: string; secrets: string[]; keeps?: string[] }> = [
    {
      name: "curl bearer header",
      cmd: 'curl -H "Authorization: Bearer sk-ant-api03-ZZSECRETZZ" https://api.example.com',
      secrets: ["sk-ant-api03-ZZSECRETZZ", "ZZSECRETZZ", "api.example.com"],
      keeps: ["curl"],
    },
    {
      name: "env-prefixed psql password",
      cmd: "PGPASSWORD=hunter2ZZ psql -h db -U admin -c 'drop table x'",
      secrets: ["hunter2ZZ", "drop table x"],
      keeps: ["psql"],
    },
    {
      name: "python -c inline code",
      cmd: `python -c "import os; KEYZZ='abc'"`,
      secrets: ["KEYZZ", "import os"],
      keeps: ["python", "-c"],
    },
    {
      name: "heredoc body",
      cmd: "cat > x.ts <<EOF\nconst SECRETCODEZZ=1\nEOF",
      secrets: ["SECRETCODEZZ", "const"],
      keeps: ["cat"],
    },
    {
      name: "mysql attached -p password",
      cmd: "mysql -phunter2ZZ -u root",
      secrets: ["hunter2ZZ"],
      keeps: ["mysql", "-p", "-u"],
    },
    {
      name: "npm config authToken",
      cmd: "npm config set //registry.npmjs.org/:_authToken TOKENZZ123",
      secrets: ["TOKENZZ123", "_authToken", "registry.npmjs.org"],
      keeps: ["npm", "config"],
    },
    {
      name: "export + command substitution of ssh key",
      cmd: "export TOKEN=tok_ZZ; echo $(cat ~/.ssh/id_rsa)",
      secrets: ["tok_ZZ", "id_rsa", ".ssh/"],
      keeps: ["export", "echo"],
    },
    {
      name: "git clone with credentials in URL",
      cmd: "git clone https://user:passZZ@github.com/x/y.git",
      secrets: ["passZZ", "user:passZZ", "github.com/x/y"],
      keeps: ["git", "clone"],
    },
    {
      name: "--password=value",
      cmd: "deploy --password=hunter2ZZ",
      secrets: ["hunter2ZZ"],
      keeps: ["deploy", "--password"],
    },
    {
      name: "--token value (detached)",
      cmd: "deploy --token hunter2ZZ",
      secrets: ["hunter2ZZ"],
      keeps: ["deploy", "--token"],
    },
    {
      name: "--token=value",
      cmd: "deploy --token=hunter2ZZ",
      secrets: ["hunter2ZZ"],
      keeps: ["deploy", "--token"],
    },
    {
      name: "double-quoted argument",
      cmd: 'echo "ZZQUOTED"',
      secrets: ["ZZQUOTED"],
    },
    {
      name: "single-quoted argument",
      cmd: "echo 'ZZSINGLE'",
      secrets: ["ZZSINGLE"],
    },
    {
      name: "backtick substitution",
      cmd: "echo `cat /etc/ZZBACKTICK`",
      secrets: ["ZZBACKTICK", "/etc/"],
    },
    {
      name: "$() substitution",
      cmd: "echo $(ZZSUBST --key ZZSUBSTKEY)",
      secrets: ["ZZSUBST", "ZZSUBSTKEY"],
    },
  ];

  for (const c of cases) {
    it(`${c.name}: no secret in output`, () => {
      const out = redactCommand(c.cmd);
      expectNoSecret(out, c.secrets);
      for (const k of c.keeps ?? []) expect(out.command).toContain(k);
    });
  }

  describe("token shapes anywhere in the command", () => {
    const tokens: Array<[string, string]> = [
      ["ghp_", "ghp_ZZGHPTOKEN0123456789abcdef"],
      ["github_pat_", "github_pat_ZZPAT0123456789_abcdef"],
      ["AKIA", "AKIAZZAWSKEY12345678"],
      ["xoxb-", "xoxb-ZZSLACK-1234-5678-abcdef"],
      ["JWT eyJ", "eyJZZJWTHEADER.eyJZZPAYLOAD.ZZSIGNATURE"],
      ["long base64", "Zm9vYmFyZZ0123456789abcdefGHIJKL+/=="],
      ["long hex", "deadbeefZZ0123456789abcdef0123456789abcdef"],
      ["sk- key", "sk-ZZOPENAIKEY0123456789"],
    ];
    for (const [label, tok] of tokens) {
      it(`${label} as a bare argument`, () => {
        const out = redactCommand(`mytool ${tok}`);
        expectNoSecret(out, [tok, tok.slice(0, 12)]);
        expect(out.command.startsWith("mytool")).toBe(true);
      });
      it(`${label} inside a flag value`, () => {
        const out = redactCommand(`mytool --auth ${tok}`);
        expectNoSecret(out, [tok]);
      });
      it(`${label} inside quotes`, () => {
        const out = redactCommand(`mytool "${tok}"`);
        expectNoSecret(out, [tok]);
      });
    }

    it("Bearer header value unquoted", () => {
      expectNoSecret(redactCommand("curl -H Bearer ZZBEARERTOK123 https://x.y"), ["ZZBEARERTOK123"]);
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. redactCommand: structure the gate still needs
// ─────────────────────────────────────────────────────────────────────────────

describe("redactCommand: gate-relevant structure survives", () => {
  it("git push --force origin main is kept verbatim", () => {
    expect(redacted("git push --force origin main")).toBe("git push --force origin main");
  });

  it("rm -rf node_modules is kept verbatim", () => {
    expect(redacted("rm -rf node_modules")).toBe("rm -rf node_modules");
  });

  it("npm install left-pad is kept verbatim", () => {
    expect(redacted("npm install left-pad")).toBe("npm install left-pad");
  });

  it("git reset --hard keeps program, subcommand and flag (ref may be dropped)", () => {
    const out = redacted("git reset --hard HEAD~1");
    expect(out.startsWith("git reset --hard")).toBe(true);
  });

  it("npx prisma migrate deploy is kept verbatim", () => {
    expect(redacted("npx prisma migrate deploy")).toBe("npx prisma migrate deploy");
  });

  it("keeps path-like args", () => {
    expect(redacted("cp src/a.ts dist/a.ts")).toBe("cp src/a.ts dist/a.ts");
  });

  it("redirections are dropped, not split", () => {
    expect(redacted("cat foo.txt > out.txt")).toBe("cat foo.txt");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. redactCommand: separators, redirections, truncation, caps
// ─────────────────────────────────────────────────────────────────────────────

describe("redactCommand: separators and redirections", () => {
  it("2>&1 is not treated as a separator", () => {
    const r = redactCommand("make 2>&1");
    expect(r.command).toBe("make");
    expect(r.truncated).toBe(false);
  });

  it("2>&1 followed by a pipe splits only on the pipe", () => {
    expect(redacted("make 2>&1 | tee log.txt")).toBe("make ; tee log.txt");
  });

  it("&> redirection is not a separator", () => {
    expect(redacted("npm test &>out.log")).toBe("npm test");
  });

  it("&& and ; both split segments", () => {
    expect(redacted("git add . && git commit")).toBe("git add ; git commit");
  });
});

describe("redactCommand: truncation semantics", () => {
  it("five segments are not truncated", () => {
    const r = redactCommand("a;b;c;d;e");
    expect(r.truncated).toBe(false);
    expect(r.command).toBe("a ; b ; c ; d ; e");
  });

  it("more than five segments are truncated to five", () => {
    const r = redactCommand("a;b;c;d;e;f");
    expect(r.truncated).toBe(true);
    expect(r.command).toBe("a ; b ; c ; d ; e");
  });

  it("output never exceeds 200 characters and sets truncated", () => {
    const long = Array.from({ length: 30 }, (_, i) => `npm install pkg${i}`).join(" && ");
    const r = redactCommand(long);
    expect(r.command.length).toBeLessThanOrEqual(200);
    expect(r.truncated).toBe(true);
  });

  it("short command is not truncated", () => {
    const r = redactCommand("git status");
    expect(r.truncated).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. redactCommand: garbage input never throws
// ─────────────────────────────────────────────────────────────────────────────

describe("redactCommand: never throws on garbage", () => {
  const garbage: Array<[string, unknown]> = [
    ["null", null],
    ["undefined", undefined],
    ["number", 42],
    ["object", { command: "rm -rf /" }],
    ["array", ["rm", "-rf"]],
    ["boolean", true],
    ["symbol", Symbol("x")],
  ];

  for (const [label, value] of garbage) {
    it(`non-string (${label}) is fully redacted`, () => {
      const r = redactCommand(value as unknown as string);
      expect(r).toEqual({ command: "<redacted>", truncated: true });
    });
  }

  it("empty string yields empty command", () => {
    expect(redactCommand("")).toEqual({ command: "", truncated: false });
  });

  it("unbalanced double quote does not throw and leaks nothing after the quote", () => {
    const r = redactCommand('echo "ZZUNBAL secret');
    expect(() => redactCommand('echo "ZZUNBAL secret')).not.toThrow();
    expectNoSecret(r, ["ZZUNBAL", "secret"]);
  });

  it("unbalanced single quote does not throw", () => {
    const r = redactCommand("echo 'ZZUNBAL2");
    expectNoSecret(r, ["ZZUNBAL2"]);
  });

  it("unbalanced $( does not throw", () => {
    const r = redactCommand("echo $(ZZUNBAL3 ");
    expectNoSecret(r, ["ZZUNBAL3"]);
  });

  it("unbalanced backtick does not throw", () => {
    const r = redactCommand("echo `ZZUNBAL4");
    expectNoSecret(r, ["ZZUNBAL4"]);
  });

  it("trailing backslash does not throw", () => {
    expect(() => redactCommand("echo \\")).not.toThrow();
  });

  it("NUL bytes do not throw and are not echoed", () => {
    const input = "echo a\u0000ZZNUL b";
    expect(() => redactCommand(input)).not.toThrow();
    const r = redactCommand(input);
    expect(r.command.length).toBeLessThanOrEqual(200);
    expect(r.command).not.toContain("\u0000");
  });

  it("NUL bytes alone do not throw", () => {
    expect(() => redactCommand("\u0000\u0000\u0000")).not.toThrow();
  });

  it("huge 1MB single-segment string is bounded by the arg cap", () => {
    const huge = "npm install ".repeat(Math.ceil((1024 * 1024) / 12));
    expect(huge.length).toBeGreaterThanOrEqual(1024 * 1024);
    const r = redactCommand(huge);
    expect(r.command.length).toBeLessThanOrEqual(200);
    expect(r.command.startsWith("npm install")).toBe(true);
  });

  it("huge 1MB string with many segments is capped at 200 chars and truncated", () => {
    const huge = "npm install pkg;".repeat(Math.ceil((1024 * 1024) / 16));
    const r = redactCommand(huge);
    expect(r.command.length).toBeLessThanOrEqual(200);
    expect(r.truncated).toBe(true);
  });

  it("huge 1MB single token is redacted and capped", () => {
    const huge = "A".repeat(1024 * 1024);
    const r = redactCommand(`tool ${huge}`);
    expect(r.command.length).toBeLessThanOrEqual(200);
    expect(r.command).not.toContain("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  });

  it("huge 1MB of separators does not throw", () => {
    const huge = ";".repeat(1024 * 1024);
    const r = redactCommand(huge);
    expect(r.command).toBe("");
    expect(r.truncated).toBe(false);
  });
});

describe("redactCommand: determinism", () => {
  it("same input gives the same output on repeated calls", () => {
    const cmd = 'curl -H "Authorization: Bearer sk-ant-api03-ZZSECRETZZ" https://api.example.com; git push --force origin main';
    const first = redactCommand(cmd);
    for (let i = 0; i < 20; i++) expect(redactCommand(cmd)).toEqual(first);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Claude Code normalizer end-to-end
// ─────────────────────────────────────────────────────────────────────────────

describe("normalizeClaudeCode: privacy end-to-end", () => {
  const SECRET_CMDS: Array<{ cmd: string; secrets: string[] }> = [
    {
      cmd: 'curl -H "Authorization: Bearer sk-ant-api03-ZZSECRETZZ" https://api.example.com',
      secrets: ["sk-ant-api03-ZZSECRETZZ", "ZZSECRETZZ"],
    },
    {
      cmd: "PGPASSWORD=hunter2ZZ psql -h db -U admin -c 'drop table x'",
      secrets: ["hunter2ZZ"],
    },
    { cmd: `python -c "import os; KEYZZ='abc'"`, secrets: ["KEYZZ"] },
    { cmd: "cat > x.ts <<EOF\nconst SECRETCODEZZ=1\nEOF", secrets: ["SECRETCODEZZ"] },
    { cmd: "mysql -phunter2ZZ -u root", secrets: ["hunter2ZZ"] },
    { cmd: "npm config set //registry.npmjs.org/:_authToken TOKENZZ123", secrets: ["TOKENZZ123"] },
    { cmd: "export TOKEN=tok_ZZ; echo $(cat ~/.ssh/id_rsa)", secrets: ["tok_ZZ", "id_rsa"] },
    { cmd: "git clone https://user:passZZ@github.com/x/y.git", secrets: ["passZZ"] },
    { cmd: "cmd --password=hunter2ZZ --token hunter2ZZ", secrets: ["hunter2ZZ"] },
    { cmd: "tool ghp_ZZGHPTOKEN0123456789abcdef", secrets: ["ZZGHPTOKEN"] },
    { cmd: "tool github_pat_ZZPAT0123456789_abcdef", secrets: ["ZZPAT0123"] },
    { cmd: "tool AKIAZZAWSKEY12345678", secrets: ["ZZAWSKEY"] },
    { cmd: "tool xoxb-ZZSLACK-1234-5678-abcdef", secrets: ["ZZSLACK"] },
    { cmd: "tool eyJZZJWTHEADER.eyJZZPAYLOAD.ZZSIGNATURE", secrets: ["ZZJWTHEADER", "ZZSIGNATURE"] },
    { cmd: "tool Zm9vYmFyZZ0123456789abcdefGHIJKL+/==", secrets: ["Zm9vYmFyZZ0123"] },
    { cmd: "tool deadbeefZZ0123456789abcdef0123456789abcdef", secrets: ["deadbeefZZ"] },
  ];

  for (const { cmd, secrets } of SECRET_CMDS) {
    it(`Bash ${cmd.slice(0, 50).replace(/\n/g, "\\n")}: event has no secret and matches redactCommand`, () => {
      const ev = normalizeClaudeCode(
        "PreToolUse",
        { session_id: "s-claude", cwd: CWD, tool_name: "Bash", tool_input: { command: cmd } },
        NOW,
      );
      expect(ev).not.toBeNull();
      expectNoSecret(ev, secrets);
      expect(ev!.tool!.input.command).toBe(redactCommand(cmd).command);
    });
  }

  it("the same redaction applies to PermissionRequest", () => {
    const cmd = "mysql -phunter2ZZ -u root";
    const ev = normalizeClaudeCode(
      "PermissionRequest",
      { session_id: "s", cwd: CWD, tool_name: "Bash", tool_input: { command: cmd } },
      NOW,
    );
    expectNoSecret(ev, ["hunter2ZZ"]);
    expect(ev!.tool!.input.command).toBe(redactCommand(cmd).command);
  });

  it("the same redaction applies to PostToolUse", () => {
    const cmd = "npm config set //registry.npmjs.org/:_authToken TOKENZZ123";
    const ev = normalizeClaudeCode(
      "PostToolUse",
      { session_id: "s", cwd: CWD, tool_name: "Bash", tool_input: { command: cmd } },
      NOW,
    );
    expectNoSecret(ev, ["TOKENZZ123"]);
  });

  it("Bash command over 200 chars is capped and flagged command_truncated", () => {
    const cmd = Array.from({ length: 30 }, (_, i) => `npm install pkg${i}`).join(" && ");
    const ev = normalizeClaudeCode(
      "PreToolUse",
      { session_id: "s", cwd: CWD, tool_name: "Bash", tool_input: { command: cmd } },
      NOW,
    );
    expect((ev!.tool!.input.command as string).length).toBeLessThanOrEqual(200);
    expect(ev!.tool!.input.command_truncated).toBe(true);
  });

  it("garbage Bash command does not throw and leaks nothing", () => {
    for (const bad of [null, 42, { x: 1 }, "echo 'ZZGARB", "\u0000ZZNUL"]) {
      const ev = normalizeClaudeCode(
        "PreToolUse",
        { session_id: "s", cwd: CWD, tool_name: "Bash", tool_input: { command: bad } },
        NOW,
      );
      expectNoSecret(ev, ["ZZGARB", "ZZNUL"]);
    }
  });

  it("AskUserQuestion question text is capped at 200 chars", () => {
    const ev = normalizeClaudeCode(
      "PreToolUse",
      {
        session_id: "s",
        cwd: CWD,
        tool_name: "AskUserQuestion",
        tool_input: {
          questions: [{ question: "Q".repeat(1000), header: "H".repeat(500), options: [] }],
        },
      },
      NOW,
    );
    const q = (ev!.tool!.input.questions as Array<{ question: string; header: string }>)[0]!;
    expect(q.question.length).toBe(200);
    expect(q.header.length).toBe(100);
  });

  it("AskUserQuestion option labels and descriptions are capped at 200 chars", () => {
    const ev = normalizeClaudeCode(
      "PreToolUse",
      {
        session_id: "s",
        cwd: CWD,
        tool_name: "AskUserQuestion",
        tool_input: {
          questions: [
            {
              question: "pick",
              options: [
                { label: "L".repeat(500), description: "D".repeat(1000) },
                "S".repeat(1000),
              ],
            },
          ],
        },
      },
      NOW,
    );
    const opts = (ev!.tool!.input.questions as Array<{ options: Array<unknown> }>)[0]!.options as Array<
      Record<string, string> | string
    >;
    expect((opts[0] as Record<string, string>).label.length).toBe(200);
    expect((opts[0] as Record<string, string>).description.length).toBe(200);
    expect((opts[1] as string).length).toBe(200);
  });

  it("Grep pattern is capped at 200 chars", () => {
    const ev = normalizeClaudeCode(
      "PreToolUse",
      { session_id: "s", cwd: CWD, tool_name: "Grep", tool_input: { pattern: "p".repeat(1000) } },
      NOW,
    );
    expect((ev!.tool!.input.pattern as string).length).toBe(200);
  });

  it("prompt text is never stored, only its length", () => {
    const ev = normalizeClaudeCode(
      "UserPromptSubmit",
      { session_id: "s", cwd: CWD, prompt: "use key sk-ant-api03-ZZPROMPTZZ please" },
      NOW,
    );
    expectNoSecret(ev, ["ZZPROMPTZZ", "sk-ant"]);
    expect(ev!.promptSummary).toBe(`prompt (${"use key sk-ant-api03-ZZPROMPTZZ please".length} chars)`);
  });

  it("Edit content is dropped, only lengths survive", () => {
    const ev = normalizeClaudeCode(
      "PreToolUse",
      {
        session_id: "s",
        cwd: CWD,
        tool_name: "Edit",
        tool_input: { file_path: "src/a.ts", old_string: "ZZOLD", new_string: "const SECRETZZ = 1" },
      },
      NOW,
    );
    expectNoSecret(ev, ["ZZOLD", "SECRETZZ"]);
    expect(ev!.tool!.input.new_string_len).toBe("const SECRETZZ = 1".length);
  });

  // KNOWN LEAK: Bash `description` is in ALLOWED_SCALARS and copied verbatim
  // (up to 500 chars). A secret written into the description reaches the event.
  // it.fails documents the leak and keeps the suite green; switch to `it` once fixed.
  it("FIXED: Bash description with a token is not stored verbatim", () => {
    const ev = normalizeClaudeCode(
      "PreToolUse",
      {
        session_id: "s",
        cwd: CWD,
        tool_name: "Bash",
        tool_input: { command: "echo hi", description: "use key sk-ant-api03-ZZDESCZZ now" },
      },
      NOW,
    );
    expectNoSecret(ev, ["ZZDESCZZ"]);
  });

  // KNOWN LEAK: `npm Bearer <token>` keeps the bare token because the word after
  // a non-secret plain word in a known tool is kept when it looks like a plain word.
  it("FIXED: bare token after Bearer under a known tool is redacted", () => {
    expectNoSecret(redactCommand("npm Bearer ZZBEARER123"), ["ZZBEARER123"]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. Cursor normalizer end-to-end
// ─────────────────────────────────────────────────────────────────────────────

describe("normalize (cursor): privacy end-to-end", () => {
  const CMDS = [
    'curl -H "Authorization: Bearer sk-ant-api03-ZZSECRETZZ" https://api.example.com',
    "PGPASSWORD=hunter2ZZ psql -h db -U admin -c 'drop table x'",
    `python -c "import os; KEYZZ='abc'"`,
    "cat > x.ts <<EOF\nconst SECRETCODEZZ=1\nEOF",
    "mysql -phunter2ZZ -u root",
    "npm config set //registry.npmjs.org/:_authToken TOKENZZ123",
    "export TOKEN=tok_ZZ; echo $(cat ~/.ssh/id_rsa)",
    "git clone https://user:passZZ@github.com/x/y.git",
    "cmd --password=hunter2ZZ --token hunter2ZZ",
    "tool ghp_ZZGHPTOKEN0123456789abcdef",
    "tool xoxb-ZZSLACK-1234-5678-abcdef",
    "tool `cat ZZBACKTICK`",
    "tool $(ZZSUBST)",
    "tool 'ZZSINGLE'",
  ];
  const SECRETS = [
    "sk-ant-api03-ZZSECRETZZ",
    "hunter2ZZ",
    "KEYZZ",
    "SECRETCODEZZ",
    "TOKENZZ123",
    "tok_ZZ",
    "id_rsa",
    "passZZ",
    "ZZGHPTOKEN",
    "ZZSLACK",
    "ZZBACKTICK",
    "ZZSUBST",
    "ZZSINGLE",
  ];

  const base = {
    conversation_id: "conv-priv",
    cwd: CWD,
    workspace_roots: [CWD],
    transcript_path: "/Users/someone/.cursor/projects/x/transcript.jsonl",
  };

  for (const cmd of CMDS) {
    it(`beforeShellExecution ${cmd.slice(0, 40).replace(/\n/g, "\\n")}: no secret, same as redactCommand`, () => {
      const ev = normalizeCursor("beforeShellExecution", { ...base, command: cmd, sandbox: false }, NOW);
      expect(ev).not.toBeNull();
      expectNoSecret(ev, SECRETS);
      expect(ev!.tool!.input.command).toBe(redactCommand(cmd).command);
    });

    it(`afterShellExecution ${cmd.slice(0, 40).replace(/\n/g, "\\n")}: no secret, same as redactCommand`, () => {
      const ev = normalizeCursor("afterShellExecution", { ...base, command: cmd, output: "ZZOUTPUT" }, NOW);
      expect(ev).not.toBeNull();
      expectNoSecret(ev, [...SECRETS, "ZZOUTPUT"]);
      expect(ev!.tool!.input.command).toBe(redactCommand(cmd).command);
    });

    it(`postToolUse Shell ${cmd.slice(0, 40).replace(/\n/g, "\\n")}: no secret, same as redactCommand`, () => {
      const ev = normalizeCursor(
        "postToolUse",
        { ...base, tool_name: "Shell", tool_input: { command: cmd }, tool_output: "ZZOUTPUT" },
        NOW,
      );
      expect(ev).not.toBeNull();
      expectNoSecret(ev, [...SECRETS, "ZZOUTPUT"]);
      expect(ev!.tool!.input.command).toBe(redactCommand(cmd).command);
    });

    it(`postToolUse Bash ${cmd.slice(0, 40).replace(/\n/g, "\\n")}: no secret, same as redactCommand`, () => {
      const ev = normalizeCursor("postToolUse", { ...base, tool_name: "Bash", tool_input: { command: cmd } }, NOW);
      expectNoSecret(ev, SECRETS);
      expect(ev!.tool!.input.command).toBe(redactCommand(cmd).command);
    });
  }

  it("beforeShellExecution and postToolUse produce the same command for the same input", () => {
    const cmd = "git clone https://user:passZZ@github.com/x/y.git && npm install left-pad";
    const a = normalizeCursor("beforeShellExecution", { ...base, command: cmd }, NOW);
    const b = normalizeCursor("postToolUse", { ...base, tool_name: "Shell", tool_input: { command: cmd } }, NOW);
    expect(a!.tool!.input.command).toBe(b!.tool!.input.command);
  });

  it("gate-relevant structure survives for cursor shell hooks", () => {
    const ev = normalizeCursor("beforeShellExecution", { ...base, command: "git push --force origin main" }, NOW);
    expect(ev!.tool!.input.command).toBe("git push --force origin main");
  });

  it("garbage command in cursor shell hook does not throw and leaks nothing", () => {
    for (const bad of [null, 7, { c: 1 }, "echo 'ZZGARB", "\u0000ZZNUL"]) {
      const ev = normalizeCursor("beforeShellExecution", { ...base, command: bad }, NOW);
      expectNoSecret(ev, ["ZZGARB", "ZZNUL"]);
    }
  });

  it("long cursor shell command is capped at 200 and flagged", () => {
    const cmd = Array.from({ length: 30 }, (_, i) => `npm install pkg${i}`).join(" && ");
    const ev = normalizeCursor("beforeShellExecution", { ...base, command: cmd }, NOW);
    expect((ev!.tool!.input.command as string).length).toBeLessThanOrEqual(200);
    expect(ev!.tool!.input.command_truncated).toBe(true);
  });

  // KNOWN LEAK: postToolUse Shell copies tool_input.description verbatim
  // (description is in ALLOWED_SCALARS), so a secret there reaches the event.
  it("FIXED: postToolUse Shell description with a token is not stored verbatim", () => {
    const ev = normalizeCursor(
      "postToolUse",
      {
        ...base,
        tool_name: "Shell",
        tool_input: { command: "echo hi", description: "use key sk-ant-api03-ZZCURDESCZZ" },
      },
      NOW,
    );
    expectNoSecret(ev, ["ZZCURDESCZZ"]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. Daemon end-to-end (handleEvent + stored rows + HTTP)
// ─────────────────────────────────────────────────────────────────────────────

const tmpDirs: string[] = [];
const openServers: Server[] = [];

afterEach(async () => {
  while (openServers.length) {
    const s = openServers.pop()!;
    await new Promise<void>((resolve) => {
      if (!s.listening) return resolve();
      s.closeAllConnections();
      s.close(() => resolve());
    });
  }
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

/** Dump every row of every table in a SQLite file, as JSON. */
function dumpDbFile(path: string): string {
  const db = new Database(path);
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const out = tables.map((t) => ({ table: t.name, rows: db.prepare(`SELECT * FROM "${t.name}"`).all() }));
    return JSON.stringify(out);
  } finally {
    db.close();
  }
}

const DAEMON_SECRET_CMDS = [
  'curl -H "Authorization: Bearer sk-ant-api03-ZZSECRETZZ" https://api.example.com',
  "PGPASSWORD=hunter2ZZ psql -h db -U admin -c 'drop table x'",
  `python -c "import os; KEYZZ='abc'"`,
  "cat > x.ts <<EOF\nconst SECRETCODEZZ=1\nEOF",
  "mysql -phunter2ZZ -u root",
  "npm config set //registry.npmjs.org/:_authToken TOKENZZ123",
  "export TOKEN=tok_ZZ; echo $(cat ~/.ssh/id_rsa)",
  "git clone https://user:passZZ@github.com/x/y.git",
  "tool ghp_ZZGHPTOKEN0123456789abcdef",
  "tool github_pat_ZZPAT0123456789_abcdef",
  "tool AKIAZZAWSKEY12345678",
  "tool xoxb-ZZSLACK-1234-5678-abcdef",
  "tool eyJZZJWTHEADER.eyJZZPAYLOAD.ZZSIGNATURE",
  "tool Zm9vYmFyZZ0123456789abcdefGHIJKL+/==",
  "tool deadbeefZZ0123456789abcdef0123456789abcdef",
  "cmd --password=hunter2ZZ --token hunter2ZZ",
  "tool `cat ZZBACKTICK`",
  "tool $(ZZSUBST)",
  "tool 'ZZSINGLE'",
];
const DAEMON_SECRETS = [
  "sk-ant-api03-ZZSECRETZZ",
  "ZZSECRETZZ",
  "hunter2ZZ",
  "KEYZZ",
  "SECRETCODEZZ",
  "TOKENZZ123",
  "tok_ZZ",
  "id_rsa",
  "passZZ",
  "ZZGHPTOKEN",
  "ZZPAT0123",
  "ZZAWSKEY",
  "ZZSLACK",
  "ZZJWTHEADER",
  "ZZSIGNATURE",
  "Zm9vYmFyZZ0123",
  "deadbeefZZ",
  "ZZBACKTICK",
  "ZZSUBST",
  "ZZSINGLE",
];

describe("daemon handleEvent: stored rows contain no secret", () => {
  it("claude_code PreToolUse Bash commands: serialized events, response and stored rows are clean", () => {
    const dir = mkdtempSync(join(tmpdir(), "personify-priv-"));
    tmpDirs.push(dir);
    const dbPath = join(dir, "priv.db");
    const store = openStore(dbPath);
    const sessionId = "s-daemon-claude";
    const responses: unknown[] = [];
    for (const cmd of DAEMON_SECRET_CMDS) {
      responses.push(
        handleEvent(
          {
            agent: "claude_code",
            nativeEvent: "PreToolUse",
            payload: { session_id: sessionId, cwd: CWD, tool_name: "Bash", tool_input: { command: cmd } },
          },
          store,
        ),
      );
    }
    const events = store.listEventsBySession(sessionId);
    expect(events.length).toBe(DAEMON_SECRET_CMDS.length);
    expectNoSecret(events, DAEMON_SECRETS);
    expectNoSecret(responses, DAEMON_SECRETS);
    store.close();
    expectNoSecret(dumpDbFile(dbPath), DAEMON_SECRETS);
  });

  it("cursor shell hooks: serialized events and stored rows are clean", () => {
    const dir = mkdtempSync(join(tmpdir(), "personify-priv-"));
    tmpDirs.push(dir);
    const dbPath = join(dir, "priv.db");
    const store = openStore(dbPath);
    const conv = "conv-daemon-cursor";
    const responses: unknown[] = [];
    for (const cmd of DAEMON_SECRET_CMDS) {
      responses.push(
        handleEvent(
          {
            agent: "cursor",
            nativeEvent: "beforeShellExecution",
            payload: { conversation_id: conv, cwd: CWD, command: cmd, sandbox: false },
          },
          store,
        ),
      );
      responses.push(
        handleEvent(
          {
            agent: "cursor",
            nativeEvent: "postToolUse",
            payload: { conversation_id: conv, cwd: CWD, tool_name: "Shell", tool_input: { command: cmd } },
          },
          store,
        ),
      );
    }
    const events = store.listEventsBySession(conv);
    expect(events.length).toBe(DAEMON_SECRET_CMDS.length * 2);
    expectNoSecret(events, DAEMON_SECRETS);
    expectNoSecret(responses, DAEMON_SECRETS);
    store.close();
    expectNoSecret(dumpDbFile(dbPath), DAEMON_SECRETS);
  });

  it("garbage payloads never throw through handleEvent and store nothing secret", () => {
    const store = openStore(":memory:");
    const garbage: unknown[] = [null, 42, "x", [], { session_id: "g" }, { session_id: "g", tool_input: "ZZGARB" }];
    for (const payload of garbage) {
      expect(() =>
        handleEvent({ agent: "claude_code", nativeEvent: "PreToolUse", payload } as never, store),
      ).not.toThrow();
      expect(() =>
        handleEvent({ agent: "cursor", nativeEvent: "beforeShellExecution", payload } as never, store),
      ).not.toThrow();
    }
    expectNoSecret(store.listEventsBySession("g"), ["ZZGARB"]);
    store.close();
  });
});

describe("daemon HTTP: POST /event carries no secret into storage or response", () => {
  it("claude_code and cursor events over HTTP leave no secret in the store", async () => {
    const store = openStore(":memory:");
    const server = startServer({ port: 0, store });
    openServers.push(server);
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}/event`;

    const bodies: Array<Record<string, unknown>> = [];
    for (const cmd of DAEMON_SECRET_CMDS) {
      bodies.push({
        agent: "claude_code",
        nativeEvent: "PreToolUse",
        payload: { session_id: "http-claude", cwd: CWD, tool_name: "Bash", tool_input: { command: cmd } },
      });
      bodies.push({
        agent: "cursor",
        nativeEvent: "beforeShellExecution",
        payload: { conversation_id: "http-cursor", cwd: CWD, command: cmd },
      });
    }

    const responseTexts: string[] = [];
    for (const body of bodies) {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      responseTexts.push(await res.text());
    }

    expectNoSecret(responseTexts, DAEMON_SECRETS);
    expectNoSecret(store.listEventsBySession("http-claude"), DAEMON_SECRETS);
    expectNoSecret(store.listEventsBySession("http-cursor"), DAEMON_SECRETS);
    expect(store.listEventsBySession("http-claude").length).toBe(DAEMON_SECRET_CMDS.length);
    expect(store.listEventsBySession("http-cursor").length).toBe(DAEMON_SECRET_CMDS.length);
  });

  it("garbage HTTP bodies do not crash the daemon", async () => {
    const store: Store = openStore(":memory:");
    const server = startServer({ port: 0, store });
    openServers.push(server);
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    for (const raw of ["not json ZZGARB", "null", "[]", '{"agent":"claude_code","nativeEvent":"PreToolUse","payload":null}']) {
      const res = await fetch(`http://127.0.0.1:${port}/event`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: raw,
      });
      expect([200, 400]).toContain(res.status);
      expect(await res.text()).not.toContain("ZZGARB");
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. Known gaps documented as it.fails (not asserted as passing)
// ─────────────────────────────────────────────────────────────────────────────

describe("known gaps (documented, not asserted)", () => {
  // Generic unprefixed words under a known tool are kept as plain words by design
  // (package and branch names). A bare secret without a recognized shape therefore
  // survives, e.g. `npm publish hunter2ZZ`. Recorded here so it is visible.
  it("FIXED (partial: 8+ char mixed alnum words): unprefixed secret word after a known tool subcommand is redacted", () => {
    expectNoSecret(redactCommand("npm publish hunter2ZZ"), ["hunter2ZZ"]);
  });
});
