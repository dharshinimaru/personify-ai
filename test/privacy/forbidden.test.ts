import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertReadable,
  ForbiddenPathError,
  isForbiddenPath,
} from "../../src/ingest/privacy/forbidden.js";

let tmp: string;
let home: string;
let project: string;

function touch(p: string): string {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, "x");
  return p;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "personify-forbidden-"));
  home = path.join(tmp, "home");
  project = path.join(home, "project");
  fs.mkdirSync(project, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const opts = () => ({ home });

function expectForbidden(p: string): string {
  const r = isForbiddenPath(p, opts());
  expect(r.forbidden, `expected forbidden: ${p}`).toBe(true);
  expect(typeof r.reason).toBe("string");
  expect(r.reason!.length).toBeGreaterThan(0);
  return r.reason!;
}

function expectAllowed(p: string): void {
  const r = isForbiddenPath(p, opts());
  expect(r, `expected allowed: ${p}`).toEqual({ forbidden: false });
}

describe("isForbiddenPath: environment files", () => {
  it("blocks .env variants", () => {
    const reasons = [
      expectForbidden(path.join(project, ".env")),
      expectForbidden(path.join(project, ".env.local")),
      expectForbidden(path.join(project, ".env.production")),
      expectForbidden(path.join(project, "nested", ".env")),
      expectForbidden(path.join(project, ".envrc")),
    ];
    expect(new Set(reasons).size).toBe(1);
  });

  it("blocks case variants", () => {
    expectForbidden(path.join(project, ".ENV"));
    expectForbidden(path.join(project, ".Env.Local"));
  });
});

describe("isForbiddenPath: SSH, AWS, Codex, shell history", () => {
  it("blocks ~/.ssh files", () => {
    expectForbidden(path.join(home, ".ssh", "id_rsa"));
    expectForbidden(path.join(home, ".ssh", "config"));
  });

  it("blocks ~/.aws/credentials", () => {
    expectForbidden(path.join(home, ".aws", "credentials"));
  });

  it("blocks ~/.codex/auth.json", () => {
    expectForbidden(path.join(home, ".codex", "auth.json"));
  });

  it("blocks shell and REPL history files", () => {
    expectForbidden(path.join(home, ".bash_history"));
    expectForbidden(path.join(home, ".zsh_history"));
    expectForbidden(path.join(home, ".local", "share", "fish", "fish_history"));
  });

  it("blocks macOS Keychains", () => {
    expectForbidden(path.join(home, "Library", "Keychains", "login.keychain-db"));
  });
});

describe("isForbiddenPath: browser profile directories", () => {
  it("blocks macOS browser profile data", () => {
    const mac = path.join(home, "Library", "Application Support");
    expectForbidden(path.join(mac, "Google", "Chrome", "Default", "Cookies"));
    expectForbidden(path.join(mac, "Firefox", "Profiles", "abc.default", "places.sqlite"));
    expectForbidden(path.join(mac, "BraveSoftware", "Brave-Browser", "Default", "History"));
    expectForbidden(path.join(mac, "Arc", "User Data", "Default", "History"));
    expectForbidden(path.join(home, "Library", "Safari", "History.db"));
  });

  it("blocks Linux browser profile data", () => {
    expectForbidden(path.join(home, ".config", "google-chrome", "Default", "Login Data"));
    expectForbidden(path.join(home, ".mozilla", "firefox", "abc.default", "places.sqlite"));
    expectForbidden(path.join(home, ".config", "BraveSoftware", "Brave-Browser", "Default", "History"));
  });
});

describe("isForbiddenPath: keys and certificates", () => {
  it("blocks *.pem, *.key and private key names", () => {
    expectForbidden(path.join(project, "server.pem"));
    expectForbidden(path.join(project, "tls.key"));
    expectForbidden(path.join(project, "id_ed25519"));
    expectForbidden(path.join(project, "id_rsa.pub"));
  });
});

describe("isForbiddenPath: traversal, tilde, symlinks", () => {
  it("collapses ../ into a forbidden directory", () => {
    expectForbidden(path.join(project, "..", ".ssh", "id_rsa"));
    expectForbidden(`${project}/../.ssh/id_rsa`);
  });

  it("expands ~ against the supplied home", () => {
    expect(isForbiddenPath("~/.ssh/config", opts()).forbidden).toBe(true);
    expect(isForbiddenPath("~/.aws/credentials", opts()).forbidden).toBe(true);
    expectAllowed(path.join(project, "src", "index.ts"));
  });

  it("catches a symlink in the project that points at ~/.ssh/config", () => {
    const target = touch(path.join(home, ".ssh", "config"));
    const link = path.join(project, "notes.txt");
    fs.symlinkSync(target, link);
    expectForbidden(link);
  });

  it("does not flag a symlink pointing at an ordinary file", () => {
    const target = touch(path.join(project, "README.md"));
    const link = path.join(project, "readme-link.md");
    fs.symlinkSync(target, link);
    expectAllowed(link);
  });
});

describe("isForbiddenPath: invalid input", () => {
  it("rejects empty string", () => {
    const r = isForbiddenPath("", opts());
    expect(r.forbidden).toBe(true);
    expect(r.reason).toBe("invalid path");
  });

  it("rejects paths containing a NUL byte", () => {
    const r = isForbiddenPath(`${project}/a\0b.ts`, opts());
    expect(r.forbidden).toBe(true);
    expect(r.reason).toBe("invalid path");
  });

  it("uses a distinct reason for invalid paths", () => {
    expect(isForbiddenPath("", opts()).reason).not.toBe(
      isForbiddenPath(path.join(home, ".ssh", "config"), opts()).reason,
    );
  });
});

describe("isForbiddenPath: reasons are distinct per category", () => {
  it("gives each category its own reason string", () => {
    const samples: Array<[string, string]> = [
      ["env", path.join(project, ".env")],
      ["ssh", path.join(home, ".ssh", "config")],
      ["aws", path.join(home, ".aws", "credentials")],
      ["codex-auth", path.join(home, ".codex", "auth.json")],
      ["history", path.join(home, ".bash_history")],
      ["browser", path.join(home, "Library", "Safari", "History.db")],
      ["keychain", path.join(home, "Library", "Keychains", "login.keychain-db")],
      ["key", path.join(project, "server.pem")],
      ["invalid", ""],
    ];
    const reasons = new Map<string, string>();
    for (const [name, p] of samples) {
      reasons.set(name, expectForbidden(p));
    }
    expect(new Set(reasons.values()).size).toBe(samples.length);
  });
});

describe("isForbiddenPath: paths that must NOT be blocked", () => {
  it.each([
    ["src/index.ts"],
    ["README.md"],
    ["package.json"],
    [".gitignore"],
    [".intentignore"],
    ["src/environment.ts"],
    ["docs/envelope.md"],
    ["docs/aws-setup.md"],
    ["src/history.ts"],
  ])("allows %s", (rel) => {
    expectAllowed(path.join(project, rel));
  });

  it("allows ~/projects/app/src/ssh.ts (name merely contains ssh)", () => {
    expectAllowed(path.join(home, "projects", "app", "src", "ssh.ts"));
  });
});

function expectReason(p: string, reason: string): void {
  const r = isForbiddenPath(p, opts());
  expect(r, p).toEqual({ forbidden: true, reason });
}

describe("isForbiddenPath: B2 additional secrets", () => {
  const cases: Array<[string, () => string, string]> = [
    ["credentials basename (includes)", () => path.join(home, ".claude", ".credentials.json"), 'file whose name contains "credentials"'],
    [".git-credentials", () => path.join(home, ".git-credentials"), 'file whose name contains "credentials"'],
    [".claude.json", () => path.join(home, ".claude.json"), "Claude Code state/auth file (~/.claude.json)"],
    [".pypirc", () => path.join(home, ".pypirc"), "PyPI credentials (.pypirc)"],
    [".vault-token", () => path.join(home, ".vault-token"), "HashiCorp Vault token (.vault-token)"],
    [".terraformrc", () => path.join(home, ".terraformrc"), "Terraform CLI credentials config (.terraformrc)"],
    ["gh/hosts.yml", () => path.join(project, "gh", "hosts.yml"), "GitHub CLI auth tokens (gh/hosts.yml)"],
    ["~/.config/gh", () => path.join(home, ".config", "gh", "config.yml"), "GitHub CLI config (~/.config/gh)"],
    ["~/.config/hub", () => path.join(home, ".config", "hub"), "hub CLI config (~/.config/hub)"],
    ["~/.config/op", () => path.join(home, ".config", "op", "config"), "1Password CLI config (~/.config/op)"],
    ["~/.azure", () => path.join(home, ".azure", "accessTokens.json"), "Azure CLI credentials (~/.azure)"],
    ["keyrings", () => path.join(home, ".local", "share", "keyrings", "login.keyring"), "Linux keyrings (~/.local/share/keyrings)"],
    ["~/.zsh_sessions", () => path.join(home, ".zsh_sessions", "ABC.session"), "per-session shell history directory (~/.zsh_sessions, ~/.bash_sessions)"],
    ["~/.bash_sessions", () => path.join(home, ".bash_sessions", "ABC.session"), "per-session shell history directory (~/.zsh_sessions, ~/.bash_sessions)"],
    ["*_history", () => path.join(project, "custom_history"), "history file (*_history, *.history)"],
    ["*.history", () => path.join(project, "foo.history"), "history file (*_history, *.history)"],
    ["_history.txt", () => path.join(project, "my_history.txt"), "history file (*_history, *.history)"],
    ["ConsoleHost_history.txt", () => path.join(project, "ConsoleHost_history.txt"), "PowerShell history (ConsoleHost_history.txt)"],
    ["Vivaldi mac", () => path.join(home, "Library", "Application Support", "Vivaldi", "Default", "History"), "Vivaldi browser data directory"],
    ["Opera mac", () => path.join(home, "Library", "Application Support", "com.operasoftware.Opera", "Cookies"), "Opera browser data directory"],
    ["vivaldi linux", () => path.join(home, ".config", "vivaldi", "Default", "Login Data"), "Vivaldi browser data directory"],
    ["opera linux", () => path.join(home, ".config", "opera", "Cookies"), "Opera browser data directory"],
    [".kube any home", () => "/Users/x/.kube/config", "Kubernetes config (~/.kube)"],
    [".kube windows", () => "C:\\Users\\x\\.kube\\config", "Kubernetes config (~/.kube)"],
    [".docker/config.json other home", () => "/home/other/.docker/config.json", "Docker config (~/.docker/config.json)"],
    [".docker/config.json windows", () => "C:\\Users\\x\\.docker\\config.json", "Docker config (~/.docker/config.json)"],
    ["/etc/shadow", () => "/etc/shadow", "system password hashes (/etc/shadow)"],
    ["/etc/sudoers", () => "/etc/sudoers", "sudo configuration (/etc/sudoers)"],
  ];

  it.each(cases)("blocks %s with its specific reason", (_name, mk, reason) => {
    expectReason(mk(), reason);
  });

  it("keeps lookalike source files allowed", () => {
    expectAllowed(path.join(project, "src", "user_history.ts"));
    expectAllowed(path.join(project, "src", "history.ts"));
    expectAllowed(path.join(project, ".docker", "compose.yml"));
    expectAllowed(path.join(project, "docs", "aws-setup.md"));
  });
});

describe("assertReadable", () => {
  it("throws ForbiddenPathError with path and reason for a forbidden file", () => {
    const p = path.join(home, ".ssh", "id_rsa");
    let caught: unknown;
    try {
      assertReadable(p, opts());
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ForbiddenPathError);
    const err = caught as ForbiddenPathError;
    expect(err.name).toBe("ForbiddenPathError");
    expect(err.path).toBe(p);
    expect(typeof err.reason).toBe("string");
    expect(err.reason.length).toBeGreaterThan(0);
    expect(err.reason).toBe(isForbiddenPath(p, opts()).reason);
  });

  it("does not throw for an allowed file", () => {
    expect(() => assertReadable(path.join(project, "README.md"), opts())).not.toThrow();
  });
});
