/**
 * Secret / PII redaction. Pure, dependency-free, idempotent.
 *
 * Rules are applied in order, most specific first. Each replacement is a typed
 * placeholder `[REDACTED:<type>]`; no pattern can match a placeholder, so
 * redacting already-redacted text is a no-op. All quantifiers are bounded (or
 * run over a restricted character class) to avoid catastrophic backtracking
 * on large transcripts.
 */

export interface RedactionResult {
  text: string;
  counts: Record<string, number>;
}

type Replacer = (match: string, ...groups: any[]) => string | null;

interface Rule {
  type: string;
  re: RegExp;
  /** Return the replacement, or null to keep the match unchanged. */
  replace?: Replacer;
}

const ph = (type: string): string => `[REDACTED:${type}]`;

// ---------- helpers ----------

const NON_VALUES = new Set([
  'null', 'none', 'nil', 'true', 'false', 'undefined', 'new', 'await', 'async',
  'this', 'self', 'string', 'str', 'bool', 'number', 'int', 'any', 'required',
  'optional', 'process', 'require', 'function', 'os', 'env', 'getenv',
  'input', 'prompt', 'args', 'params', 'config', 'secret', 'password', 'token',
]);

/** Decide whether an unquoted value after `name=` / `name:` looks like a real secret. */
function looksLikeSecretValue(value: string, op: string): boolean {
  if (value.startsWith('[REDACTED')) return false;
  if (/^[$<{%@]/.test(value)) return false; // $VAR, <placeholder>, {{tmpl}}, %s
  if (/[()[\]<{]/.test(value)) return false; // call / generic / type expression
  if (/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/.test(value)) return false; // process.env.X, req.body.x
  if (NON_VALUES.has(value.toLowerCase())) return false;
  // `name: word` is usually prose or a type annotation; require a digit/symbol.
  if (op === ':' && /^[A-Za-z]+$/.test(value)) return false;
  return true;
}

function ipv4Replace(m: string, ...rest: any[]): string | null {
  const offset = rest[rest.length - 2] as number;
  const whole = rest[rest.length - 1] as string;
  if (m.startsWith('127.') || m === '0.0.0.0') return null;
  // "version 1.2.3.4" style context
  const before = whole.slice(Math.max(0, offset - 12), offset);
  if (/(?:^|[^a-z0-9])(?:version|ver\.?|release|v)\s*$/i.test(before)) return null;
  return ph('ip');
}

function ipv6Replace(m: string): string | null {
  if (m === '::' || m === '::1') return null;
  const colons = (m.match(/:/g) ?? []).length;
  const dbl = m.split('::').length - 1;
  if (dbl > 1 || m.includes(':::')) return null;
  if (!/^[0-9a-f:]+$/i.test(m)) return null;
  const groups = m.split(':').filter((g) => g.length > 0);
  if (groups.some((g) => g.length > 4)) return null;
  if (dbl === 1) {
    if (groups.length < 2 || groups.length > 7) return null;
  } else {
    // no "::" -> must be exactly 8 groups (7 colons), no empty groups
    if (colons !== 7 || groups.length !== 8) return null;
  }
  return ph('ip');
}

function phoneReplace(m: string): string | null {
  const digits = m.replace(/\D/g, '').length;
  if (digits < 8 || digits > 15) return null;
  return ph('phone');
}

function luhnOk(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

function cardPrefixOk(d: string): boolean {
  const p2 = +d.slice(0, 2);
  const p3 = +d.slice(0, 3);
  const p4 = +d.slice(0, 4);
  if (d[0] === '4') return true; // Visa
  if (p2 >= 51 && p2 <= 55) return true; // Mastercard
  if (p4 >= 2221 && p4 <= 2720) return true; // Mastercard 2-series
  if (p2 === 34 || p2 === 37) return true; // Amex
  if (p4 === 6011 || p2 === 65 || (p3 >= 644 && p3 <= 649)) return true; // Discover
  if (p4 >= 3528 && p4 <= 3589) return true; // JCB
  if ((p3 >= 300 && p3 <= 305) || p2 === 36 || p2 === 38) return true; // Diners
  return false;
}

function cardReplace(m: string): string | null {
  const seps = m.replace(/\d/g, '');
  if (seps.length > 0 && new Set(seps).size > 1) return null; // mixed separators
  const digits = m.replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19) return null;
  if (!cardPrefixOk(digits) || !luhnOk(digits)) return null;
  return ph('card');
}

function ssnReplace(_m: string, area: string, _sep: string, group: string, serial: string): string | null {
  if (area === '000' || area === '666' || area[0] === '9') return null;
  if (group === '00' || serial === '0000') return null;
  return ph('ssn');
}

function assignmentReplace(
  match: string,
  head: string,
  dq: string | undefined,
  sq: string | undefined,
  bare: string | undefined,
): string | null {
  const type = /pass|pwd/i.test(head) ? 'password' : 'token';
  // `pwd` is also the working-directory command; require a digit in the value.
  if (/pwd/i.test(head)) {
    if (!/\d/.test(dq ?? sq ?? bare ?? '')) return null;
  }
  const op = head.trimEnd().endsWith('=') ? '=' : ':';
  if (dq !== undefined || sq !== undefined) {
    const v = (dq ?? sq) as string;
    if (v.startsWith('[REDACTED') || /^(?:\$\{|\{\{|<|%)/.test(v)) return null;
    const q = dq !== undefined ? '"' : "'";
    return `${head}${q}${ph(type)}${q}`;
  }
  if (bare === undefined || !looksLikeSecretValue(bare, op)) return null;
  return `${head}${ph(type)}`;
}

// ---------- rules (order matters) ----------

const B64 = 'A-Za-z0-9+/=';

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]{0,30}PRIVATE KEY(?: BLOCK)?-----/y;
const PEM_END = /-----END [A-Z0-9 ]{0,30}PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_BODY_RE = new RegExp(`[${B64}\\s]{20,${10000}}`, 'y');
const PEM_MAX_BLOCK = 16384;

/**
 * PEM / PGP private key blocks. Hand-rolled scan so cost stays linear even for
 * adversarial input (many BEGIN markers, no END): the END search position is
 * cached and only moves forward. Complete blocks (<= PEM_MAX_BLOCK) are
 * redacted whole; otherwise header plus a bounded base64 run (truncated block).
 */
function redactPem(input: string): { text: string; count: number } {
  const marker = '-----BEGIN ';
  let idx = input.indexOf(marker);
  if (idx === -1) return { text: input, count: 0 };
  const out: string[] = [];
  let last = 0;
  let count = 0;
  let endAt = -1; // cached start of next END match
  let endLen = 0;
  let endScanned = 0; // position the cache is valid from
  while (idx !== -1) {
    PEM_BEGIN.lastIndex = idx;
    const h = PEM_BEGIN.exec(input);
    if (!h) {
      idx = input.indexOf(marker, idx + 1);
      continue;
    }
    const hEnd = idx + h[0].length;
    if (endAt !== -1 && endAt < hEnd) endAt = -1;
    if (endAt === -1 && endScanned !== Infinity) {
      PEM_END.lastIndex = hEnd;
      const e = PEM_END.exec(input);
      if (e) {
        endAt = e.index;
        endLen = e[0].length;
      } else {
        endScanned = Infinity; // no END anywhere after this point
      }
    }
    let stop = -1;
    if (endAt !== -1 && endAt + endLen - idx <= PEM_MAX_BLOCK) {
      stop = endAt + endLen;
    } else {
      PEM_BODY_RE.lastIndex = hEnd;
      const b = PEM_BODY_RE.exec(input);
      if (b) stop = hEnd + b[0].length;
    }
    if (stop === -1) {
      idx = input.indexOf(marker, hEnd);
      continue;
    }
    out.push(input.slice(last, idx), ph('private_key'));
    last = stop;
    count++;
    idx = input.indexOf(marker, stop);
  }
  out.push(input.slice(last));
  return { text: out.join(''), count };
}

const RULES: Rule[] = [
  // scheme://user:pass@host -> keep scheme and host
  {
    type: 'url_credentials',
    re: /\b([a-z][a-z0-9+.-]{1,20}:\/\/)[^\s/:@]{1,128}:[^\s/@]{1,256}@/gi,
    replace: (_m, scheme: string) => `${scheme}${ph('url_credentials')}@`,
  },

  // JWT
  {
    type: 'token',
    re: /\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g,
  },

  // Vendor-prefixed keys
  { type: 'token', re: /(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{20,}/g },
  { type: 'token', re: /(?<![A-Za-z0-9])sk-(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{20,}/g },
  { type: 'token', re: /(?<![A-Za-z0-9])[spr]k_(?:live|test)_[A-Za-z0-9]{10,}/g },
  { type: 'token', re: /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{30,}/g },
  { type: 'token', re: /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{30,}/g },
  { type: 'token', re: /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{20,}/g },
  { type: 'token', re: /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{36,}/g },
  { type: 'token', re: /(?<![A-Za-z0-9])hf_[A-Za-z0-9]{30,}/g },
  { type: 'token', re: /(?<![A-Za-z0-9])xox[abeprs]-[A-Za-z0-9-]{10,}/g },
  { type: 'token', re: /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/g },

  // AWS
  { type: 'aws_key', re: /(?<![A-Za-z0-9])(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[A-Z0-9]{16}(?![A-Za-z0-9])/g },
  {
    type: 'aws_key',
    re: /(aws_?secret_?(?:access_?)?key["']?\s*[=:]\s*["']?)[A-Za-z0-9/+=]{30,60}/gi,
    replace: (_m, head: string) => `${head}${ph('aws_key')}`,
  },

  // Authorization headers, then bare "Bearer <token-looking>"
  {
    type: 'token',
    re: /(\bauthorization["']?\s*[:=]\s*["']?(?:bearer|basic|token)\s+)(?!\[REDACTED)[^\s"',;]{1,512}/gi,
    replace: (_m, head: string) => `${head}${ph('token')}`,
  },
  {
    type: 'token',
    re: /(\bBearer\s+)(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{16,512}/g,
    replace: (_m, head: string) => `${head}${ph('token')}`,
  },

  // Generic NAME=value / NAME: value (value only is redacted)
  {
    type: 'password', // refined per-match (password|token)
    re: /((?:password|passwd|passphrase|pwd|secret|token|api[_-]?key|apikey|private[_-]?key|access[_-]?key|auth(?:orization)?[_-]?(?:header|token))(?:[_-]?(?:key|secret|value|id|hash|string))?\\*["']?[ \t]*[=:][ \t]*)(?:\\?"([^"\\\n]{3,300})\\?"|'([^'\n]{3,300})'|([^\s"',;)}\]]{4,300}))/gi,
    replace: assignmentReplace as Replacer,
  },

  // Email
  {
    type: 'email',
    re: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,6}\.[A-Za-z]{2,24}(?![A-Za-z0-9-])/g,
  },

  // IPv4 (valid octets only; loopback / unspecified kept)
  {
    type: 'ip',
    re: /(?<![\w.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?!\w|-[A-Za-z]|\.\d)/g,
    replace: ipv4Replace as Replacer,
  },

  // IPv6 (candidate token, then validated)
  {
    type: 'ip',
    re: /(?<![\w:.])[0-9a-fA-F:]{3,45}(?!\w|:|\.\d)/g,
    replace: ipv6Replace,
  },

  // Payment cards (Luhn + issuer prefix, non-digit boundaries)
  {
    type: 'card',
    re: /(?<!\d)(?<!\d[ -])\d(?:[ -]?\d){12,18}(?!\d)(?![ -]\d)/g,
    replace: cardReplace,
  },

  // Phone: international (+CC ...) and US (xxx) xxx-xxxx / xxx-xxx-xxxx
  {
    type: 'phone',
    re: /(?<![\w+])\+\d{1,3}(?:[\s.-]?\(?\d{1,4}\)?){2,5}(?!\w)/g,
    replace: phoneReplace,
  },
  {
    type: 'phone',
    re: /(?<![\w.-])(?:\(\d{3}\)[ .-]?|\d{3}[-. ])\d{3}[-. ]\d{4}(?![\w-]|\.\d)/g,
    replace: phoneReplace,
  },

  // US SSN: separators required (bare 9-digit runs are too ambiguous)
  {
    type: 'ssn',
    re: /(?<![\w-])(?<!\d[ -])(\d{3})([- ])(\d{2})\2(\d{4})(?!\w|-\w|[ -]\d)/g,
    replace: ssnReplace as Replacer,
  },
];

export function redact(input: string): RedactionResult {
  const counts: Record<string, number> = {};
  const pem = redactPem(input);
  let text = pem.text;
  if (pem.count > 0) counts.private_key = pem.count;
  for (const rule of RULES) {
    text = text.replace(rule.re, (...args: any[]) => {
      const m = args[0] as string;
      let out: string | null;
      let type = rule.type;
      if (rule.replace) {
        out = rule.replace(m, ...args.slice(1));
        if (out !== null && rule.replace === (assignmentReplace as Replacer)) {
          type = out.includes('[REDACTED:password]') ? 'password' : 'token';
        }
      } else {
        out = ph(rule.type);
      }
      if (out === null) return m;
      counts[type] = (counts[type] ?? 0) + 1;
      return out;
    });
  }
  return { text, counts };
}

export function redactText(input: string): string {
  return redact(input).text;
}
