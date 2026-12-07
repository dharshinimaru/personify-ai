/**
 * Forbidden-path guard. personify must never read credentials, keys, auth
 * files, shell history, or browser data. Every file read in the ingest path
 * goes through `assertReadable`.
 *
 * Paths are normalized (~ expansion, lexical `..` collapse, symlink resolution
 * when the target exists, or via the nearest existing ancestor otherwise) and
 * BOTH the lexical and the real path are checked, so a symlink named
 * `notes.txt` that points at `~/.ssh/id_rsa` is caught. All comparisons are
 * case-insensitive.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface ForbiddenResult {
  forbidden: boolean;
  reason?: string;
}

export class ForbiddenPathError extends Error {
  readonly path: string;
  readonly reason: string;
  constructor(p: string, reason: string) {
    super(`Refusing to read forbidden path (${reason}): ${p}`);
    this.name = 'ForbiddenPathError';
    this.path = p;
    this.reason = reason;
  }
}

const R = {
  env: 'environment file (.env*)',
  secretFile: 'credentials / secrets file',
  key: 'private key or certificate',
  auth: 'auth token file',
  sshDir: 'SSH directory (~/.ssh)',
  awsDir: 'AWS credentials directory (~/.aws)',
  gpgDir: 'GnuPG directory (~/.gnupg)',
  gcloudDir: 'Google Cloud credentials (~/.config/gcloud)',
  kubeDir: 'Kubernetes config (~/.kube)',
  docker: 'Docker config (~/.docker/config.json)',
  history: 'shell/REPL history file',
  browser: 'browser data directory',
  keychain: 'macOS Keychain',
  credentialsFile: 'file whose name contains "credentials"',
  claudeJson: 'Claude Code state/auth file (~/.claude.json)',
  pypirc: 'PyPI credentials (.pypirc)',
  vaultToken: 'HashiCorp Vault token (.vault-token)',
  terraformrc: 'Terraform CLI credentials config (.terraformrc)',
  ghHosts: 'GitHub CLI auth tokens (gh/hosts.yml)',
  ghDir: 'GitHub CLI config (~/.config/gh)',
  hubDir: 'hub CLI config (~/.config/hub)',
  opDir: '1Password CLI config (~/.config/op)',
  azureDir: 'Azure CLI credentials (~/.azure)',
  keyringsDir: 'Linux keyrings (~/.local/share/keyrings)',
  sessionHistoryDir: 'per-session shell history directory (~/.zsh_sessions, ~/.bash_sessions)',
  historySuffix: 'history file (*_history, *.history)',
  powershellHistory: 'PowerShell history (ConsoleHost_history.txt)',
  vivaldi: 'Vivaldi browser data directory',
  opera: 'Opera browser data directory',
  etcShadow: 'system password hashes (/etc/shadow)',
  etcSudoers: 'sudo configuration (/etc/sudoers)',
  invalid: 'invalid path',
} as const;

const SECRET_BASENAMES = new Set(['.npmrc', '.netrc', '.pgpass', '_netrc']);
const HISTORY_BASENAMES = new Set([
  '.bash_history', '.zsh_history', '.zhistory', '.histfile', '.history',
  'fish_history', '.python_history', '.node_repl_history', '.psql_history',
  '.mysql_history', '.sh_history', '.lesshst', '.sqlite_history', '.irb_history',
]);
const NAMED_BASENAMES: Record<string, string> = {
  '.claude.json': R.claudeJson,
  '.pypirc': R.pypirc,
  '.vault-token': R.vaultToken,
  '.terraformrc': R.terraformrc,
  'consolehost_history.txt': R.powershellHistory,
};
const KEY_EXTS = ['.pem', '.key', '.p12', '.pfx', '.keystore', '.jks', '.ppk'];
const KEY_PREFIXES = ['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa'];

/** Directory prefixes relative to home (lowercase, '/'-separated). */
const HOME_DIRS: Array<[string, string]> = [
  ['.ssh', R.sshDir],
  ['.aws', R.awsDir],
  ['.gnupg', R.gpgDir],
  ['.config/gcloud', R.gcloudDir],
  ['.config/gh', R.ghDir],
  ['.config/hub', R.hubDir],
  ['.config/op', R.opDir],
  ['.azure', R.azureDir],
  ['.local/share/keyrings', R.keyringsDir],
  ['.zsh_sessions', R.sessionHistoryDir],
  ['.bash_sessions', R.sessionHistoryDir],
  ['library/application support/vivaldi', R.vivaldi],
  ['library/application support/com.operasoftware.opera', R.opera],
  ['.config/vivaldi', R.vivaldi],
  ['.config/opera', R.opera],
  ['library/keychains', R.keychain],
  // browsers, macOS
  ['library/application support/google/chrome', R.browser],
  ['library/application support/bravesoftware', R.browser],
  ['library/application support/microsoft edge', R.browser],
  ['library/application support/firefox', R.browser],
  ['library/application support/arc', R.browser],
  ['library/application support/chromium', R.browser],
  ['library/safari', R.browser],
  ['library/cookies', R.browser],
  ['library/containers/com.apple.safari', R.browser],
  // browsers, Linux
  ['.config/google-chrome', R.browser],
  ['.config/chromium', R.browser],
  ['.config/bravesoftware', R.browser],
  ['.config/microsoft-edge', R.browser],
  ['.mozilla', R.browser],
  ['snap/chromium', R.browser],
  ['snap/firefox', R.browser],
];

/** Exact files relative to home. */
const HOME_FILES: Array<[string, string]> = [
  ['.codex/auth.json', R.auth],
];

/** Segment sequences matched anywhere in the path (any user, any drive). */
const ANYWHERE_SEQS: Array<[string[], string]> = [
  [['.ssh'], R.sshDir],
  [['.aws'], R.awsDir],
  [['.gnupg'], R.gpgDir],
  [['.kube'], R.kubeDir],
  [['.docker', 'config.json'], R.docker],
  [['gh', 'hosts.yml'], R.ghHosts],
  [['appdata', 'local', 'google', 'chrome'], R.browser],
  [['appdata', 'local', 'microsoft', 'edge'], R.browser],
  [['appdata', 'local', 'bravesoftware'], R.browser],
  [['appdata', 'local', 'chromium'], R.browser],
  [['appdata', 'roaming', 'mozilla'], R.browser],
  [['appdata', 'local', 'mozilla'], R.browser],
  [['appdata', 'roaming', 'gcloud'], R.gcloudDir],
];

function expandTilde(p: string, home: string): string {
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(home, p.slice(2));
  return p;
}

function toPosixLower(p: string): string {
  return p.replace(/\\/g, '/').toLowerCase();
}

function safeRealpath(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/** realpath of the file, or of its nearest existing ancestor + remaining tail. */
function resolveReal(abs: string): string | null {
  const direct = safeRealpath(abs);
  if (direct) return direct;
  let cur = abs;
  const tail: string[] = [];
  for (let i = 0; i < 64; i++) {
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    tail.unshift(path.basename(cur));
    cur = parent;
    const real = safeRealpath(cur);
    if (real) return path.join(real, ...tail);
  }
  return null;
}

function checkBasename(base: string): string | null {
  if (!base) return null;
  if (base === '.env' || base.startsWith('.env') || base.endsWith('.env')) return R.env;
  if (SECRET_BASENAMES.has(base)) return R.secretFile;
  if (base.includes('credentials')) return R.credentialsFile;
  if (NAMED_BASENAMES[base]) return NAMED_BASENAMES[base];
  if (base === 'secrets' || base.startsWith('secrets.')) return R.secretFile;
  if (base === 'auth.json') return R.auth;
  if (HISTORY_BASENAMES.has(base)) return R.history;
  // *_history / *.history: extensionless or .txt only, so src/user_history.ts stays readable
  if (/[._]history(\.txt)?$/.test(base)) return R.historySuffix;
  if (KEY_PREFIXES.some((k) => base.startsWith(k))) return R.key;
  if (KEY_EXTS.some((e) => base.endsWith(e))) return R.key;
  return null;
}

function hasSeq(segs: string[], seq: string[]): boolean {
  for (let i = 0; i + seq.length <= segs.length; i++) {
    let ok = true;
    for (let j = 0; j < seq.length; j++) {
      if (segs[i + j] !== seq[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

const ABS_FILES: Array<[string, string]> = [
  ['/etc/shadow', R.etcShadow],
  ['/etc/sudoers', R.etcSudoers],
];

function checkOne(posixLowerPath: string, homes: string[]): string | null {
  for (const [f, reason] of ABS_FILES) {
    if (posixLowerPath === f || posixLowerPath === `/private${f}`) return reason;
    if (f === '/etc/sudoers' && (posixLowerPath.startsWith('/etc/sudoers.d/') || posixLowerPath.startsWith('/private/etc/sudoers.d/'))) return reason;
  }
  const segs = posixLowerPath.split('/').filter(Boolean);
  const base = segs[segs.length - 1] ?? '';

  const b = checkBasename(base);
  if (b) return b;

  for (const [seq, reason] of ANYWHERE_SEQS) {
    if (hasSeq(segs, seq)) return reason;
  }

  for (const home of homes) {
    const h = home.replace(/\/+$/, '');
    if (!h) continue;
    const under = (rel: string): boolean => {
      const full = `${h}/${rel}`;
      return posixLowerPath === full || posixLowerPath.startsWith(`${full}/`);
    };
    for (const [rel, reason] of HOME_DIRS) if (under(rel)) return reason;
    for (const [rel, reason] of HOME_FILES) {
      if (posixLowerPath === `${h}/${rel}`) return reason;
    }
  }
  return null;
}

export function isForbiddenPath(p: string, opts?: { home?: string }): ForbiddenResult {
  if (typeof p !== 'string' || p.length === 0 || p.includes('\0')) {
    return { forbidden: true, reason: R.invalid };
  }
  const home = opts?.home ?? os.homedir();
  const abs = path.resolve(expandTilde(p, home)); // collapses `..` and `.`
  const real = resolveReal(abs);

  const homes = new Set<string>([toPosixLower(path.resolve(home))]);
  const realHome = safeRealpath(home);
  if (realHome) homes.add(toPosixLower(realHome));
  const homeList = [...homes];

  const candidates = [toPosixLower(abs)];
  if (real) candidates.push(toPosixLower(real));

  for (const c of candidates) {
    const reason = checkOne(c, homeList);
    if (reason) return { forbidden: true, reason };
  }
  return { forbidden: false };
}

export function assertReadable(p: string, opts?: { home?: string }): void {
  const r = isForbiddenPath(p, opts);
  if (r.forbidden) throw new ForbiddenPathError(p, r.reason ?? 'forbidden');
}
