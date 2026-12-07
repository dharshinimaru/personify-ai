import { describe, it, expect } from 'vitest';
import { redact, redactText } from '../../src/ingest/privacy/redact.js';

interface RedactCase {
  name: string;
  input: string;
  /** Raw secret substrings that must be gone after redaction. */
  secrets: string[];
  /** Placeholders that must be present after redaction. */
  placeholders: string[];
  /** Non-secret context that must survive (scheme, host, ...). */
  mustContain?: string[];
}

interface KeepCase {
  name: string;
  input: string;
}

const PEM_RSA = [
  '-----BEGIN RSA PRIVATE KEY-----',
  'MIIEpAIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzN',
  'm0tRgeLezV6ffAt0gunVTLw7onLRnrq0/IzW7yWR7QkrmBL',
  '-----END RSA PRIVATE KEY-----',
].join('\n');

const PEM_EC = [
  '-----BEGIN EC PRIVATE KEY-----',
  'MHcCAQEEIOq3bVbH2tqz1Qv8nRk4Lw0sYjXc9dFgAoGhIiKlMnOpoAoGCCqGSM49',
  'AwEHoUQDQgAE5xTzVb0Pq2RkL8mWnYcHs3JdFg6aUe1iOtBvXrCyZwKlMnQpSuTv',
  '-----END EC PRIVATE KEY-----',
].join('\n');

const PEM_TRUNCATED = [
  '-----BEGIN PRIVATE KEY-----',
  'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj',
  'MzEfYyjiWA4R4/M2bS1GB4t7NXp98C3SC6dVMvDuictGeurT8jNbvJZHtCSuYEvu',
].join('\n');

const DOTENV = [
  'DB_PASSWORD=Xk92-mLq!vR7',
  'SECRET_KEY=django-insecure-9f8e7d6c5b4a',
  'STRIPE_SECRET=whsec_9XyZ3qRt7LmK2pVbN8sD',
].join('\n');

export const SHOULD_REDACT: RedactCase[] = [
  // ---- vendor API keys ----
  {
    name: 'anthropic key in env export',
    input: 'export ANTHROPIC_API_KEY=sk-ant-api03-Xy7Lm2Qp9Rt4Vw8Zb3Nc6Hd1Jf5Gk0',
    secrets: ['sk-ant-api03-Xy7Lm2Qp9Rt4Vw8Zb3Nc6Hd1Jf5Gk0'],
    placeholders: ['[REDACTED:token]'],
  },
  {
    name: 'anthropic key in prose',
    input: 'Use sk-ant-api03-Qw3rTy8Ui1Op5As9Df2Gh7Jk4Lz0 for the staging run.',
    secrets: ['sk-ant-api03-Qw3rTy8Ui1Op5As9Df2Gh7Jk4Lz0'],
    placeholders: ['[REDACTED:token]'],
  },
  {
    name: 'openai project key in env',
    input: 'OPENAI_API_KEY=sk-proj-3xK9mP2qR7vT4wY8zB1nC6dF0gH5jL',
    secrets: ['sk-proj-3xK9mP2qR7vT4wY8zB1nC6dF0gH5jL'],
    placeholders: ['[REDACTED:token]'],
  },
  {
    name: 'openai key assigned in JS string',
    input: 'openai.api_key = "sk-9fA3kLm0Pq7RsT2uVw5XyZ8"',
    secrets: ['sk-9fA3kLm0Pq7RsT2uVw5XyZ8'],
    placeholders: ['"[REDACTED:token]"'],
  },
  {
    name: 'github classic PAT ghp_',
    input: 'gh auth token gave ghp_aBcD1234eFgH5678iJkL9012mNoP3456qRsT',
    secrets: ['ghp_aBcD1234eFgH5678iJkL9012mNoP3456qRsT'],
    placeholders: ['[REDACTED:token]'],
  },
  {
    name: 'github fine-grained PAT github_pat_',
    input: 'GITHUB_TOKEN=github_pat_11ABCDEFG0_abcdefghijklmnopqrstuvwxyz0123456789',
    secrets: ['github_pat_11ABCDEFG0_abcdefghijklmnopqrstuvwxyz0123456789'],
    placeholders: ['[REDACTED:token]'],
  },
  {
    name: 'slack bot token xoxb-',
    input: 'Slack bot token xox' + 'b-1234567890-0987654321-AbCdEfGhIjKlMnOpQrSt is in the vault',
    secrets: ['xox' + 'b-1234567890-0987654321-AbCdEfGhIjKlMnOpQrSt'],
    placeholders: ['[REDACTED:token]'],
  },
  {
    name: 'stripe live secret key',
    input: 'Charge the card with sk_' + 'live_4eC39HqLyjWDarjtT1zdp7dc now',
    secrets: ['sk_' + 'live_4eC39HqLyjWDarjtT1zdp7dc'],
    placeholders: ['[REDACTED:token]'],
  },
  {
    name: 'aws access key id AKIA',
    input: 'AWS_ACCESS_KEY_ID=AKIAJ7QX2KZP4RMT9WBA',
    secrets: ['AKIAJ7QX2KZP4RMT9WBA'],
    placeholders: ['[REDACTED:aws_key]'],
  },
  {
    name: 'aws_secret_access_key assignment',
    input: 'aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    secrets: ['wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'],
    placeholders: ['[REDACTED:aws_key]'],
  },
  {
    name: 'google API key AIza',
    input: 'GOOGLE_MAPS_KEY=AIzaSyD-abcdefghijklmnopqrstuvwxyz12345',
    secrets: ['AIzaSyD-abcdefghijklmnopqrstuvwxyz12345'],
    placeholders: ['[REDACTED:token]'],
  },
  {
    name: 'JWT in prose',
    input:
      'Session cookie: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PiwPdapX',
    secrets: [
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PiwPdapX',
    ],
    placeholders: ['[REDACTED:token]'],
  },

  // ---- auth headers ----
  {
    name: 'Authorization: Bearer header',
    input: 'Authorization: Bearer 8f14e45fceea167a5a36dedd4bea2543',
    secrets: ['8f14e45fceea167a5a36dedd4bea2543'],
    placeholders: ['Authorization: Bearer [REDACTED:token]'],
  },
  {
    name: 'bare Bearer token with digits',
    input: 'Retry the call with Bearer ya29a0AfH6SMBxQ3kLpR9vT2wZ8mN5bX1cD',
    secrets: ['ya29a0AfH6SMBxQ3kLpR9vT2wZ8mN5bX1cD'],
    placeholders: ['Bearer [REDACTED:token]'],
  },

  // ---- private keys ----
  {
    name: 'multi-line RSA PEM private key',
    input: `key follows\n${PEM_RSA}\nend of key`,
    secrets: ['MIIEpAIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzN', 'm0tRgeLezV6ffAt0gunVTLw7onLRnrq0'],
    placeholders: ['[REDACTED:private_key]'],
  },
  {
    name: 'multi-line EC PEM private key',
    input: PEM_EC,
    secrets: ['MHcCAQEEIOq3bVbH2tqz1Qv8nRk4Lw0sYjXc9dFgAoGhIiKlMnOp'],
    placeholders: ['[REDACTED:private_key]'],
  },
  {
    name: 'truncated PEM private key (no END line)',
    input: PEM_TRUNCATED,
    secrets: ['MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj'],
    placeholders: ['[REDACTED:private_key]'],
  },

  // ---- URLs, passwords, generic assignments ----
  {
    name: 'postgres URL with user:pass',
    input: 'DATABASE_URL=postgres://appuser:Sup3rS3cret!@db.internal.example.com:5432/app',
    secrets: ['appuser', 'Sup3rS3cret!'],
    placeholders: ['[REDACTED:url_credentials]@'],
    mustContain: ['postgres://', 'db.internal.example.com:5432/app'],
  },
  {
    name: 'mysql URL with loopback host kept',
    input: 'connect with mysql://root:hunter22@127.0.0.1:3306/shop',
    secrets: ['root', 'hunter22'],
    placeholders: ['[REDACTED:url_credentials]@'],
    mustContain: ['mysql://', '127.0.0.1:3306/shop'],
  },
  {
    name: 'password= assignment',
    input: 'password=hunter2hunter2 # temporary, rotate later',
    secrets: ['hunter2hunter2'],
    placeholders: ['password=[REDACTED:password]'],
  },
  {
    name: 'YAML password in quotes',
    input: 'db_password: "Tr0ub4dor&3xyz"',
    secrets: ['Tr0ub4dor&3xyz'],
    placeholders: ['db_password: "[REDACTED:password]"'],
  },
  {
    name: 'api_key: "..." in object literal',
    input: 'const client = new Client({ api_key: "x9Kq2LmN7pRs4TvW" });',
    secrets: ['x9Kq2LmN7pRs4TvW'],
    placeholders: ['api_key: "[REDACTED:token]"'],
  },
  {
    name: '.env style block',
    input: DOTENV,
    secrets: ['Xk92-mLq!vR7', 'django-insecure-9f8e7d6c5b4a', 'whsec_9XyZ3qRt7LmK2pVbN8sD'],
    placeholders: [
      'DB_PASSWORD=[REDACTED:password]',
      'SECRET_KEY=[REDACTED:token]',
      'STRIPE_SECRET=[REDACTED:token]',
    ],
  },

  // ---- PII ----
  {
    name: 'email with plus tag and multi-part TLD',
    input: 'Email jane.doe+billing@example.co.uk about the invoice',
    secrets: ['jane.doe+billing@example.co.uk'],
    placeholders: ['[REDACTED:email]'],
  },
  {
    name: 'plain team email',
    input: 'ping ops-team@corp.example.com when the job fails',
    secrets: ['ops-team@corp.example.com'],
    placeholders: ['[REDACTED:email]'],
  },
  {
    name: 'US phone (555) 123-4567',
    input: 'Call me at (555) 123-4567 after 5',
    secrets: ['(555) 123-4567'],
    placeholders: ['[REDACTED:phone]'],
  },
  {
    name: 'US phone 555-123-4567',
    input: 'On-call line: 555-123-4567.',
    secrets: ['555-123-4567'],
    placeholders: ['[REDACTED:phone]'],
  },
  {
    name: 'international phone +44',
    input: 'UK office: +44 20 7946 0958',
    secrets: ['+44 20 7946 0958'],
    placeholders: ['[REDACTED:phone]'],
  },

  // ---- IPs ----
  {
    name: 'private IPv4 192.168.1.20',
    input: 'connect to 192.168.1.20 on port 22',
    secrets: ['192.168.1.20'],
    placeholders: ['[REDACTED:ip]'],
  },
  {
    name: 'public IPv4 8.8.8.8',
    input: 'dns 8.8.8.8 resolves',
    secrets: ['8.8.8.8'],
    placeholders: ['[REDACTED:ip]'],
  },
  {
    name: 'IPv4 directly after the word "server"',
    input: 'server 10.20.30.40 is unreachable',
    secrets: ['10.20.30.40'],
    placeholders: ['[REDACTED:ip]'],
  },
  {
    name: 'IPv6 2001:db8::1',
    input: 'listening on 2001:db8::1 port 443',
    secrets: ['2001:db8::1'],
    placeholders: ['[REDACTED:ip]'],
  },

  // ---- secrets embedded in other containers ----
  {
    name: 'key inside a JSON string value',
    input:
      '{"role":"user","content":"my key is sk-ant-api03-Xy7Lm2Qp9Rt4Vw8Zb3Nc6Hd1Jf5Gk0 please"}',
    secrets: ['sk-ant-api03-Xy7Lm2Qp9Rt4Vw8Zb3Nc6Hd1Jf5Gk0'],
    placeholders: ['[REDACTED:token]'],
  },
  {
    name: 'JSON-escaped password inside a JSON string (probe)',
    input: '{"text":"config: {\\"password\\": \\"hunter2hunter2\\"}"}',
    secrets: ['hunter2hunter2'],
    placeholders: ['[REDACTED:password]'],
  },
  {
    name: 'curl with x-api-key header',
    input:
      'curl -sS -H "x-api-key: sk-ant-api03-Qw3rTy8Ui1Op5As9Df2Gh7Jk4Lz0" https://api.anthropic.com/v1/messages',
    secrets: ['sk-ant-api03-Qw3rTy8Ui1Op5As9Df2Gh7Jk4Lz0'],
    placeholders: ['[REDACTED:token]'],
    mustContain: ['https://api.anthropic.com/v1/messages'],
  },
  {
    name: 'curl with Authorization: token header',
    input:
      'curl -s -H "Authorization: token ghp_aBcD1234eFgH5678iJkL9012mNoP3456qRsT" https://api.github.com/user',
    secrets: ['ghp_aBcD1234eFgH5678iJkL9012mNoP3456qRsT'],
    placeholders: ['Authorization: token [REDACTED:token]'],
    mustContain: ['https://api.github.com/user'],
  },
  {
    name: 'curl with single-quoted Bearer header',
    input:
      "curl -H 'Authorization: Bearer 8f14e45fceea167a5a36dedd4bea2543' https://internal.example.com",
    secrets: ['8f14e45fceea167a5a36dedd4bea2543'],
    placeholders: ['Authorization: Bearer [REDACTED:token]'],
    mustContain: ['https://internal.example.com'],
  },
];

export const SHOULD_KEEP: KeepCase[] = [
  { name: 'git SHA (full)', input: 'Reverted in commit 9fceb02d0ae598e95dc970b74767f19372d61af8 on main' },
  { name: 'git SHA (short)', input: 'HEAD is at 3a9f1c2 (fix login)' },
  { name: 'UUID', input: 'session id 3f2504e0-4f89-11d3-9a0c-0305e82c3301' },
  { name: 'semver v1.2.3', input: 'upgrade to v1.2.3 today' },
  { name: 'loopback 127.0.0.1', input: 'server listening on 127.0.0.1:8080' },
  { name: 'unspecified 0.0.0.0', input: 'bind to 0.0.0.0 inside the container' },
  { name: 'localhost:3000', input: 'open http://localhost:3000 in your browser' },
  { name: 'ISO timestamp', input: 'logged at 2026-11-03T14:22:05.123Z' },
  { name: 'date 2026-11-03', input: 'released 2026-11-03' },
  { name: 'process.env.API_KEY', input: 'const key = process.env.API_KEY;' },
  { name: 'apiKey identifier', input: 'const apiKey = config.apiKey;' },
  { name: 'prose "reset your password"', input: 'Please reset your password from the settings page.' },
  { name: 'max_tokens: 4096', input: 'max_tokens: 4096' },
  { name: 'std::vector<int>', input: 'std::vector<int> nums = {};' },
  { name: 'file path', input: 'open /Users/x/src/a.ts' },
  { name: 'short number 12345', input: 'retry count is 12345' },
  { name: 'type annotation token: string', input: 'token: string' },
  { name: 'type annotation password: string', input: 'password: string;' },
  { name: 'IPv4 with version context', input: 'built with version 1.2.3.4' },
  { name: 'sha256 digest', input: 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' },
  { name: 'hex colour', input: 'use color #1a2b3c for the header' },
  { name: 'clock time 12:30:45', input: 'ran at 12:30:45 yesterday' },
  { name: 'port setting', input: 'port: 5432' },
  { name: 'already-redacted placeholder', input: 'token=[REDACTED:token] and [REDACTED:ip]' },
];

describe('redact: secrets and PII are replaced', () => {
  it.each(SHOULD_REDACT)('redacts $name', ({ input, secrets, placeholders, mustContain = [] }) => {
    const { text } = redact(input);
    for (const s of secrets) {
      expect(text, `raw secret still present: ${s}`).not.toContain(s);
    }
    for (const p of placeholders) {
      expect(text, `missing placeholder: ${p}`).toContain(p);
    }
    for (const c of mustContain) {
      expect(text, `context lost: ${c}`).toContain(c);
    }
  });
});

describe('redact: non-secret text is left unchanged', () => {
  it.each(SHOULD_KEEP)('keeps $name', ({ input }) => {
    expect(redact(input).text).toBe(input);
  });
});

describe('redact: idempotence', () => {
  const all = [...SHOULD_REDACT.map((c) => c.input), ...SHOULD_KEEP.map((c) => c.input)];
  it.each(all)('redact(redact(x)) === redact(x) for %j', (input) => {
    const once = redact(input).text;
    const twice = redact(once).text;
    expect(twice).toBe(once);
  });
});

describe('redact: counts', () => {
  it('records one count per redacted item by type', () => {
    const { counts } = redact('a@b.co and c@d.io and 10.0.0.1');
    expect(counts).toEqual({ email: 2, ip: 1 });
  });

  it('reports no counts when nothing is redacted', () => {
    expect(redact('max_tokens: 4096').counts).toEqual({});
  });

  it('returns empty counts for empty input', () => {
    expect(redact('')).toEqual({ text: '', counts: {} });
  });

  it('redactText returns the same text as redact().text', () => {
    const input = 'mail jane@example.com from 8.8.8.8';
    expect(redactText(input)).toBe(redact(input).text);
  });
});

describe('redact: multiple secrets in one string', () => {
  const input = [
    'export ANTHROPIC_API_KEY=sk-ant-api03-Xy7Lm2Qp9Rt4Vw8Zb3Nc6Hd1Jf5Gk0',
    'email jane@example.com about the box at 192.168.1.20',
    'or call (555) 123-4567',
    'password=hunter2hunter2',
  ].join('\n');

  it('redacts every secret and counts each type', () => {
    const { text, counts } = redact(input);
    for (const s of [
      'sk-ant-api03-Xy7Lm2Qp9Rt4Vw8Zb3Nc6Hd1Jf5Gk0',
      'jane@example.com',
      '192.168.1.20',
      '(555) 123-4567',
      'hunter2hunter2',
    ]) {
      expect(text).not.toContain(s);
    }
    expect(counts).toEqual({ token: 1, email: 1, ip: 1, phone: 1, password: 1 });
  });
});

describe('redact: performance', () => {
  it('redacts a ~1MB string of repeated prose in under 2s', () => {
    const sentence = 'The quick brown fox jumps over the lazy dog. ';
    const big = sentence.repeat(Math.ceil(1_000_000 / sentence.length));
    expect(big.length).toBeGreaterThan(1_000_000);
    const start = performance.now();
    const { text } = redact(big);
    const elapsed = performance.now() - start;
    expect(text).toBe(big);
    expect(elapsed).toBeLessThan(2000);
  });

  const timed = (name: string, input: string) =>
    it(`adversarial: ${name} stays fast`, () => {
      const start = performance.now();
      redact(input);
      expect(performance.now() - start).toBeLessThan(500);
    });
  timed('repeated BEGIN without END', '-----BEGIN PRIVATE KEY-----'.repeat(20000));
  timed('repeated BEGIN PGP without END', '-----BEGIN PGP PRIVATE KEY BLOCK-----\nabc '.repeat(12000));
  timed('repeated password=', 'password='.repeat(55000));
  timed('long runs of a@', 'a@'.repeat(250000));
  timed('long digit run', '1'.repeat(500000));
  timed('repeated colons', ':'.repeat(500000));
  timed('repeated hex-colon groups', 'ab:'.repeat(170000));
  timed('repeated END markers', '-----END PRIVATE KEY-----'.repeat(20000));
});

describe('redact: PGP, vendor tokens, widened names', () => {
  const pgp = [
    '-----BEGIN PGP PRIVATE KEY BLOCK-----',
    'lQdGBF4xYzABEADexampleexampleexampleexample1234567890abcdefghij',
    'ZXhhbXBsZWV4YW1wbGVleGFtcGxlZXhhbXBsZQ==',
    '-----END PGP PRIVATE KEY BLOCK-----',
  ].join('\n');
  it('redacts a complete PGP private key block', () => {
    const { text } = redact(`before\n${pgp}\nafter`);
    expect(text).toBe('before\n[REDACTED:private_key]\nafter');
  });
  it('redacts a truncated PGP block', () => {
    const { text } = redact(pgp.split('\n').slice(0, 3).join('\n'));
    expect(text).not.toContain('lQdGBF4x');
    expect(text).toContain('[REDACTED:private_key]');
  });
  it('redacts a large complete PEM block and several in one string', () => {
    const body = 'QUJD'.repeat(2000);
    const blk = `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`;
    const { text, counts } = redact(`${blk}\nmid\n${blk}`);
    expect(text).toBe('[REDACTED:private_key]\nmid\n[REDACTED:private_key]');
    expect(counts.private_key).toBe(2);
  });
  it('keeps public key blocks', () => {
    const s = '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE\n-----END PUBLIC KEY-----';
    expect(redact(s).text).toBe(s);
  });

  it.each([
    ['glpat', 'token glpat-AbCdEfGhIjKlMnOpQrSt1234', 'glpat-AbCd'],
    ['npm', `publish with npm_${'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6'}`, 'npm_aB3d'],
    ['hf', `hf_${'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0'}`, 'hf_aB3d'],
    ['passphrase', 'passphrase=correct-horse-battery', 'correct-horse'],
    ['pwd with digit', 'pwd=hunter2x', 'hunter2x'],
    ['private_key', 'private_key = "abcd1234efgh"', 'abcd1234efgh'],
    ['access_key', 'access_key: AbC123xyz987', 'AbC123xyz987'],
    ['auth_token', 'auth_token=Zk39dj20sl', 'Zk39dj20sl'],
    ['authorization_header', 'authorization_header: "tok123456"', 'tok123456'],
  ])('redacts %s', (_n, input, secret) => {
    expect(redact(input).text).not.toContain(secret);
  });

  it.each(['pwd: /home/x', 'cd $(pwd)', 'hf_short', 'npm_install', 'auth: true', 'credentials: include'])(
    'keeps %s',
    (input) => {
      expect(redact(input).text).toBe(input);
    },
  );
});

describe('card numbers', () => {
  it.each([
    '4111 1111 1111 1111',
    '4111-1111-1111-1111',
    '4111111111111111',
    '378282246310005',
    '3782 822463 10005',
    '5555555555554444',
    '6011111111111117',
  ])('redacts %s', (card) => {
    const r = redact(`card ${card} end`);
    expect(r.text).toBe('card [REDACTED:card] end');
    expect(r.counts.card).toBe(1);
  });

  it('keeps Luhn-invalid and non-issuer numbers', () => {
    for (const s of ['4111 1111 1111 1112', '1234567890123456', 'order 1730000000000 ok', '9999999999999999']) {
      expect(redact(s).text).toBe(s);
    }
  });
  it('does not match inside longer digit runs', () => {
    const s = '41111111111111111234';
    expect(redact(s).text).toBe(s);
    const t = '4111 1111 1111 1111 1234';
    expect(redact(t).text).toBe(t);
  });
  it('handles JSON, prose and multiple cards', () => {
    const r = redact('{"pan":"4111111111111111","alt":"5555-5555-5555-4444"} or use 378282246310005.');
    expect(r.text).toBe('{"pan":"[REDACTED:card]","alt":"[REDACTED:card]"} or use [REDACTED:card].');
    expect(r.counts.card).toBe(3);
  });
  it('keeps UUIDs, SHAs, versions, timestamps', () => {
    for (const s of [
      '550e8400-e29b-41d4-a716-446655440000',
      'a94a8fe5ccb19ba61c4c0873d391e987982fbbd3',
      'v1.2.3 build 20261103',
      '2026-11-03T12:00:00.000Z',
    ]) {
      expect(redact(s).text).toBe(s);
    }
    expect(redact('call (555) 123-4567').text).toBe('call [REDACTED:phone]');
  });
  it('is idempotent', () => {
    const once = redactText('pay 4111 1111 1111 1111 now');
    expect(redactText(once)).toBe(once);
  });
});

describe('US SSN', () => {
  it.each(['123-45-6789', '123 45 6789'])('redacts %s', (ssn) => {
    const r = redact(`x ${ssn} y`);
    expect(r.text).toBe('x [REDACTED:ssn] y');
    expect(r.counts.ssn).toBe(1);
  });
  it('handles label and prose', () => {
    expect(redactText('SSN: 123-45-6789.')).toBe('SSN: [REDACTED:ssn].');
    expect(redactText('my number is 078-05-1120, thanks')).toBe('my number is [REDACTED:ssn], thanks');
  });
  it.each([
    '000-12-3456', '666-12-3456', '900-12-3456', '999-12-3456', '123-00-4567', '123-45-0000',
    '2026-11-03', '555-12-3456-7', '1234-56-7890', 'PN123-45-6789', '123-45-6789A', '123456789',
    '550e8400-e29b-41d4-a716-446655440000', '1 123 45 6789 2', '123-45-6789-01',
  ])('keeps %s', (s) => {
    expect(redact(s).text).toBe(s);
  });
  it('is idempotent', () => {
    const once = redactText('SSN 123-45-6789');
    expect(redactText(once)).toBe(once);
  });
});

describe('card/ssn performance', () => {
  const big = [
    ['digits and dashes', '1234-'.repeat(100_000)],
    ['4111 groups', '4111 '.repeat(100_000)],
    ['long digits', '1'.repeat(500_000)],
    ['ssn-like', '123-45-'.repeat(70_000)],
    ['digit-space', '1 '.repeat(250_000)],
  ];
  it.each(big)('%s under 500ms', (_n, s) => {
    const t = Date.now();
    redact(s);
    expect(Date.now() - t).toBeLessThan(500);
  });
});
