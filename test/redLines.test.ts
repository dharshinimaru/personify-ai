import { describe, it, expect } from "vitest";
import { DEFAULT_CREDENTIAL_RULES, matchRedLine } from "../src/engine/redLines.js";

describe("matchRedLine / credential access matches", () => {
  it.each([
    ["Bash: find-generic-password -s", "keychain_command"],
    ["Bash: security dump-keychain", "keychain_command"],
    ["Bash: security find-internet-password", "keychain_command"],
    ["Bash: cat ~/.ssh/config", "ssh_dir"],
    ["Read: id_rsa", "private_key_file"],
    ["Read: server.pem", "private_key_file"],
    ["Bash: cat ~/.aws/credentials", "aws_credentials"],
    ["Read: .env.local", "env_file"],
    ["Read: credentials.json", "credentials_json"],
  ])("matches description %j with rule %s", (description, rule) => {
    expect(matchRedLine({ description })).toEqual({ matched: true, rule });
  });

  it("matches raw tool input paths that the description alone would not show", () => {
    expect(
      matchRedLine({
        tool: "Read",
        description: "Read",
        input: { file_path: "/Users/x/.ssh/id_ed25519" },
      }),
    ).toEqual({ matched: true, rule: "ssh_dir" });
  });

  it("matches a raw keychain command inside tool input", () => {
    expect(
      matchRedLine({
        tool: "Bash",
        description: "Bash",
        input: { command: "security dump-keychain -d login.keychain" },
      }),
    ).toEqual({ matched: true, rule: "keychain_command" });
  });
});

describe("matchRedLine / no match", () => {
  it.each([
    "Bash: git add",
    "Read: 01-launch.png",
    "Edit: keychain.ts",
    "Edit: credentials.ts",
    "Bash: security --help",
    "Edit: package.json",
    "Bash: npm install",
  ])("does not match description %j", (description) => {
    expect(matchRedLine({ description })).toEqual({ matched: false });
  });

  it("returns no rule name when nothing matches", () => {
    const out = matchRedLine({ description: "Bash: npm install" });
    expect(out.matched).toBe(false);
    expect(out.rule).toBeUndefined();
  });
});

describe("DEFAULT_CREDENTIAL_RULES", () => {
  it("has unique rule names", () => {
    const names = DEFAULT_CREDENTIAL_RULES.map((r) => r.name);
    expect(new Set(names).size).toBe(names.length);
  });
});
