/**
 * Credential red line: ALWAYS escalate keychain/credential access. Pure.
 *
 * NOTE for the shared-contract owner: the shared RedLine type has no credential kind. A
 * `{ kind: "action", action: "credential_access" }` variant should be proposed; src/shared is
 * untouched here.
 */

export interface CredentialRule {
  name: string;
  pattern: RegExp;
}

export const DEFAULT_CREDENTIAL_RULES: CredentialRule[] = [
  // `security` subcommands, or bare subcommand names as they appear in short descriptions
  {
    name: "keychain_command",
    pattern:
      /(?:\bsecurity\s+(?:-\S+\s+)*(?:find-|dump-|export\b|unlock-|delete-|import\b)|(?<![\w-])(?:find-(?:generic|internet)-password|find-certificate|find-identity|dump-keychain|unlock-keychain|delete-(?:generic|internet)-password|delete-keychain|delete-certificate|delete-identity)\b)/i,
  },
  { name: "ssh_dir", pattern: /(?:~|\$HOME|\/)?\.ssh(?:\/|\b)/i },
  { name: "private_key_file", pattern: /\bid_(?:rsa|ed25519|ecdsa|dsa)\b|[\w.-]+\.(?:pem|p12|pfx|key)\b/i },
  { name: "aws_credentials", pattern: /\.aws(?:\/|\b)/i },
  { name: "netrc", pattern: /(?<![\w])\.netrc\b/i },
  { name: "npmrc", pattern: /(?<![\w])\.npmrc\b/i },
  { name: "env_file", pattern: /(?<![\w])\.env(?:\.[\w-]+)?(?![\w-])/i },
  { name: "credentials_json", pattern: /\bcredentials\.json\b/i },
  { name: "auth_json", pattern: /\bauth\.json\b/i },
  { name: "gh_hosts", pattern: /\.config\/gh\/hosts\.yml|\bhosts\.yml\b/i },
  { name: "docker_config", pattern: /\.docker\/config\.json/i },
  // personify's own data dir: holds the user's Anthropic key and decision history
  { name: "personify_dir", pattern: /(?<![\w])\.personify(?:\/|\b)/i },
];

export function matchRedLine(
  action: { tool?: string; description: string; input?: Record<string, unknown> },
  rules: CredentialRule[] = DEFAULT_CREDENTIAL_RULES,
): { matched: boolean; rule?: string } {
  const parts: string[] = [action.description ?? ""];
  if (action.input) {
    try {
      parts.push(JSON.stringify(action.input));
    } catch {
      // ignore unserializable input
    }
  }
  const hay = parts.join("\n").replace(/\\\//g, "/");
  for (const r of rules) {
    if (r.pattern.test(hay)) return { matched: true, rule: r.name };
  }
  return { matched: false };
}
