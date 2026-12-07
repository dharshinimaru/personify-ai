import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import {
  loadIntentIgnore,
  isRepoIncluded,
  shouldIngest,
} from '../../src/ingest/privacy/ignore.js';

let root: string;
let repo: string;
let globalPath: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'personify-ignore-'));
  repo = path.join(root, 'repo');
  mkdirSync(repo);
  globalPath = path.join(root, 'global-intentignore');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeRepoIgnore(content: string): void {
  writeFileSync(path.join(repo, '.intentignore'), content, 'utf8');
}

function writeGlobalIgnore(content: string): void {
  writeFileSync(globalPath, content, 'utf8');
}

describe('loadIntentIgnore: missing files', () => {
  it('matches nothing when neither file exists', () => {
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.ignores('anything.log')).toBe(false);
    expect(ig.ignores('secrets/key.pem')).toBe(false);
    expect(ig.patterns).toEqual([]);
    expect(ig.error).toBeUndefined();
  });
});

describe('loadIntentIgnore: comments and blank lines', () => {
  it('skips comments and blank lines', () => {
    writeRepoIgnore('# *.log\n\n   \n# secrets/\n');
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.ignores('debug.log')).toBe(false);
    expect(ig.ignores('secrets/key.pem')).toBe(false);
    expect(ig.patterns).toEqual([]);
  });

  it('records only real patterns (trimmed) in patterns', () => {
    writeRepoIgnore('# header\n  *.log  \n\n# note\nsecrets/\n');
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.patterns).toEqual(['*.log', 'secrets/']);
  });

  it('handles CRLF line endings', () => {
    writeRepoIgnore('*.log\r\nsecrets/\r\n');
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.ignores('a.log')).toBe(true);
    expect(ig.ignores('secrets/a.txt')).toBe(true);
  });
});

describe('loadIntentIgnore: simple and directory patterns', () => {
  it('*.log matches log files at any depth', () => {
    writeRepoIgnore('*.log\n');
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.ignores('debug.log')).toBe(true);
    expect(ig.ignores('a/b/c.log')).toBe(true);
    expect(ig.ignores('debug.txt')).toBe(false);
  });

  it('secrets/ matches files inside the directory at any depth', () => {
    writeRepoIgnore('secrets/\n');
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.ignores('secrets/key.pem')).toBe(true);
    expect(ig.ignores('config/secrets/key.pem')).toBe(true);
    expect(ig.ignores('secretsx/key.pem')).toBe(false);
    expect(ig.ignores('src/index.ts')).toBe(false);
  });
});

describe('loadIntentIgnore: ** globs', () => {
  it('docs/**/*.draft matches zero or more intermediate directories', () => {
    writeRepoIgnore('docs/**/*.draft\n');
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.ignores('docs/x.draft')).toBe(true);
    expect(ig.ignores('docs/a/x.draft')).toBe(true);
    expect(ig.ignores('docs/a/b/c/x.draft')).toBe(true);
    expect(ig.ignores('other/x.draft')).toBe(false);
    expect(ig.ignores('docs/x.md')).toBe(false);
  });
});

describe('loadIntentIgnore: negation', () => {
  it('!keep.log re-includes a file excluded by an earlier pattern', () => {
    writeRepoIgnore('*.log\n!keep.log\n');
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.ignores('debug.log')).toBe(true);
    expect(ig.ignores('keep.log')).toBe(false);
  });
});

describe('loadIntentIgnore: anchored patterns', () => {
  it('/root.txt matches only at the repo root', () => {
    writeRepoIgnore('/root.txt\n');
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.ignores('root.txt')).toBe(true);
    expect(ig.ignores('sub/root.txt')).toBe(false);
  });
});

describe('loadIntentIgnore: global file plus repo file', () => {
  it('applies patterns from the global file', () => {
    writeGlobalIgnore('*.pem\n');
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.ignores('certs/server.pem')).toBe(true);
    expect(ig.ignores('index.ts')).toBe(false);
  });

  it('applies patterns from the repo file when no global file exists', () => {
    writeRepoIgnore('*.env\n');
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.ignores('prod.env')).toBe(true);
  });

  it('a repo negation overrides a global exclusion', () => {
    writeGlobalIgnore('*.log\n');
    writeRepoIgnore('!keep.log\n');
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.ignores('debug.log')).toBe(true);
    expect(ig.ignores('keep.log')).toBe(false);
  });

  it('combines patterns from both files into patterns', () => {
    writeGlobalIgnore('*.pem\n');
    writeRepoIgnore('secrets/\n');
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.patterns).toEqual(['*.pem', 'secrets/']);
  });
});

describe('IntentIgnore.ignores: path normalization and escapes', () => {
  it('always ignores absolute paths', () => {
    writeRepoIgnore('*.log\n');
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.ignores('/etc/passwd')).toBe(true);
    expect(ig.ignores(path.join(repo, 'a.txt'))).toBe(true);
  });

  it('always ignores ../ escapes outside the repo', () => {
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.ignores('../outside.txt')).toBe(true);
    expect(ig.ignores('..')).toBe(true);
    expect(ig.ignores('a/../../outside.txt')).toBe(true);
  });

  it('does not ignore "" or "."', () => {
    writeRepoIgnore('*\n');
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.ignores('')).toBe(false);
    expect(ig.ignores('.')).toBe(false);
    expect(ig.ignores('./')).toBe(false);
  });

  it('normalizes ./ prefixes and inner .. segments that stay inside the repo', () => {
    writeRepoIgnore('secrets/\n');
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.ignores('./secrets/key.pem')).toBe(true);
    expect(ig.ignores('src/../secrets/key.pem')).toBe(true);
  });

  it('normalizes backslashes to forward slashes', () => {
    writeRepoIgnore('secrets/\n');
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.ignores('secrets\\key.pem')).toBe(true);
    expect(ig.ignores('config\\secrets\\key.pem')).toBe(true);
  });

  it('treats Windows drive-absolute paths as outside the repo', () => {
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.ignores('C:\\Users\\x\\a.txt')).toBe(true);
    expect(ig.ignores('C:/Users/x/a.txt')).toBe(true);
  });
});

describe('IntentIgnore.filter', () => {
  it('returns only paths that are not ignored', () => {
    writeRepoIgnore('*.log\nsecrets/\n!keep.log\n');
    const ig = loadIntentIgnore(repo, { globalPath });
    const kept = ig.filter([
      'src/index.ts',
      'debug.log',
      'keep.log',
      'secrets/key.pem',
      '../escape.txt',
      '/abs/path.txt',
    ]);
    expect(kept).toEqual(['src/index.ts', 'keep.log']);
  });

  it('returns all paths when nothing is ignored', () => {
    const ig = loadIntentIgnore(repo, { globalPath });
    const input = ['a.ts', 'b/c.ts'];
    expect(ig.filter(input)).toEqual(input);
  });
});

describe('loadIntentIgnore: unreadable .intentignore', () => {
  beforeEach(() => {
    // A directory named .intentignore makes readFileSync fail with EISDIR.
    mkdirSync(path.join(repo, '.intentignore'));
  });

  it('sets error', () => {
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.error).toMatch(/could not read intentignore/);
  });

  it('ignores every path (fails closed)', () => {
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.ignores('src/index.ts')).toBe(true);
    expect(ig.ignores('README.md')).toBe(true);
    expect(ig.ignores('')).toBe(true);
    expect(ig.filter(['a.ts', 'b.ts'])).toEqual([]);
  });

  it('makes shouldIngest return false', () => {
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(
      shouldIngest(
        { repoRoot: repo, repoName: 'repo', includedRepos: ['repo'], relPath: 'src/a.ts' },
        ig,
      ),
    ).toBe(false);
  });
});

describe('loadIntentIgnore: forbidden, oversize, and implausible content', () => {
  it('fails closed on a .intentignore symlinked to a forbidden file and retains no content', () => {
    const secret = path.join(root, 'id_rsa');
    writeFileSync(secret, 'TOPSECRETKEYLINE\n*.log\n', 'utf8');
    symlinkSync(secret, path.join(repo, '.intentignore'));
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.error).toBeTruthy();
    expect(ig.patterns).toEqual([]);
    expect(JSON.stringify(ig)).not.toContain('TOPSECRETKEYLINE');
    expect(ig.error).not.toContain('TOPSECRETKEYLINE');
    expect(ig.ignores('src/index.ts')).toBe(true);
    expect(ig.filter(['a.ts'])).toEqual([]);
  });

  it('fails closed when the global file is a symlink to a forbidden file', () => {
    const secret = path.join(root, '.env');
    writeFileSync(secret, 'API_KEY=hunter2\n', 'utf8');
    symlinkSync(secret, globalPath);
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.error).toBeTruthy();
    expect(ig.patterns).toEqual([]);
    expect(ig.ignores('a.ts')).toBe(true);
  });

  it('fails closed on an oversize file', () => {
    writeRepoIgnore('a\n'.repeat(40 * 1024));
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.error).toBeTruthy();
    expect(ig.patterns).toEqual([]);
    expect(ig.ignores('src/index.ts')).toBe(true);
  });

  it('drops lines longer than 200 chars from patterns', () => {
    writeRepoIgnore(`*.log\n${'x'.repeat(201)}\nkey with spaces ${'y'.repeat(300)}\n`);
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(ig.error).toBeUndefined();
    expect(ig.patterns).toEqual(['*.log']);
  });
});

describe('isRepoIncluded', () => {
  it('an empty include list includes nothing', () => {
    expect(isRepoIncluded('repo', [])).toBe(false);
    expect(isRepoIncluded(repo, [])).toBe(false);
  });

  it('matches an exact repo name', () => {
    expect(isRepoIncluded('my-repo', ['my-repo', 'other'])).toBe(true);
    expect(isRepoIncluded('my-repo', ['other'])).toBe(false);
  });

  it('name matching is case-sensitive', () => {
    expect(isRepoIncluded('MyRepo', ['myrepo'])).toBe(false);
    expect(isRepoIncluded('myrepo', ['MyRepo'])).toBe(false);
    expect(isRepoIncluded('MyRepo', ['MyRepo'])).toBe(true);
  });

  it('matches an absolute path exactly', () => {
    expect(isRepoIncluded(repo, [repo])).toBe(true);
    expect(isRepoIncluded(repo, [path.join(root, 'other')])).toBe(false);
  });

  it('expands ~ and ~/ in included entries', () => {
    expect(isRepoIncluded(path.join(homedir(), 'proj'), ['~/proj'])).toBe(true);
    expect(isRepoIncluded(homedir(), ['~'])).toBe(true);
    expect(isRepoIncluded(path.join(homedir(), 'proj'), ['proj'])).toBe(false);
  });

  it('ignores trailing slashes on absolute paths', () => {
    expect(isRepoIncluded(repo, [`${repo}/`])).toBe(true);
    expect(isRepoIncluded(`${repo}/`, [repo])).toBe(true);
  });

  it('a name never matches an absolute path', () => {
    expect(isRepoIncluded('/some/where/myrepo', ['myrepo'])).toBe(false);
    expect(isRepoIncluded('myrepo', ['/some/where/myrepo'])).toBe(false);
  });
});

describe('shouldIngest', () => {
  it('returns true when included and not ignored', () => {
    writeRepoIgnore('*.log\n');
    expect(
      shouldIngest({
        repoRoot: repo,
        repoName: 'repo',
        includedRepos: ['repo'],
        relPath: 'src/index.ts',
      }),
    ).toBe(true);
  });

  it('returns false when the repo is not included', () => {
    expect(
      shouldIngest({
        repoRoot: repo,
        repoName: 'repo',
        includedRepos: ['someone-else'],
        relPath: 'src/index.ts',
      }),
    ).toBe(false);
  });

  it('returns false when included but the path is ignored', () => {
    writeRepoIgnore('*.log\n');
    expect(
      shouldIngest({
        repoRoot: repo,
        repoName: 'repo',
        includedRepos: ['repo'],
        relPath: 'debug.log',
      }),
    ).toBe(false);
  });

  it('matches the repo by absolute repoRoot as well as repoName', () => {
    expect(
      shouldIngest({
        repoRoot: repo,
        repoName: 'unrelated-name',
        includedRepos: [repo],
        relPath: 'src/index.ts',
      }),
    ).toBe(true);
  });

  it('with no relPath, returns true for an included repo', () => {
    expect(
      shouldIngest({ repoRoot: repo, repoName: 'repo', includedRepos: ['repo'] }),
    ).toBe(true);
  });

  it('with no relPath, still returns false for an excluded repo', () => {
    expect(
      shouldIngest({ repoRoot: repo, repoName: 'repo', includedRepos: [] }),
    ).toBe(false);
  });

  it('uses a provided matcher instead of reloading patterns', () => {
    writeRepoIgnore('*.log\n');
    const ig = loadIntentIgnore(repo, { globalPath });
    expect(
      shouldIngest(
        { repoRoot: repo, repoName: 'repo', includedRepos: ['repo'], relPath: 'a.log' },
        ig,
      ),
    ).toBe(false);
  });
});
