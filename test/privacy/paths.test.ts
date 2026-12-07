import { describe, it, expect } from 'vitest';
import { tildify } from '../../src/ingest/privacy/paths.js';

const H = '/Users/alice';

describe('tildify', () => {
  it('exact home', () => expect(tildify(H, H)).toBe('~'));
  it('home with trailing slash in path', () => expect(tildify(H + '/', H)).toBe('~/'));
  it('home given with trailing slash', () => expect(tildify(H + '/x.ts', H + '/')).toBe('~/x.ts'));
  it('home-prefixed path', () => expect(tildify(H + '/proj/a.ts', H)).toBe('~/proj/a.ts'));
  it('does not match a sibling dir sharing the prefix', () => {
    const out = tildify('/Users/alice2/a.ts', H);
    expect(out).not.toContain('alice2');
    expect(out).toBe('~/a.ts'); // handled by the generic rule, not the home rule
    expect(tildify('/Users/alice2/a.ts', H)).not.toBe('~2/a.ts');
  });
  it('sibling with non-generic prefix is unchanged', () => {
    expect(tildify('/data/alice2/a.ts', '/data/alice')).toBe('/data/alice2/a.ts');
  });
  it('generic prefixes', () => {
    expect(tildify('/Users/bob/x.ts', '/nowhere')).toBe('~/x.ts');
    expect(tildify('/home/bob/x.ts', '/nowhere')).toBe('~/x.ts');
    expect(tildify('/root/x.ts', '/nowhere')).toBe('~/x.ts');
    expect(tildify('/root', '/nowhere')).toBe('~');
    expect(tildify('C:\\Users\\bob\\x.ts', '/nowhere')).toBe('~\\x.ts');
  });
  it('windows drive letter is case-insensitive', () => {
    expect(tildify('c:\\users\\bob\\x.ts', '/nowhere')).toBe('~\\x.ts');
    expect(tildify('D:/Users/bob/x.ts', '/nowhere')).toBe('~/x.ts');
  });
  it('root home does not swallow everything', () => {
    expect(tildify('/etc/hosts', '/')).toBe('/etc/hosts');
  });
  it('empty or non-string input returns empty string', () => {
    expect(tildify('', H)).toBe('');
    expect(tildify(undefined as unknown as string, H)).toBe('');
    expect(tildify(42 as unknown as string, H)).toBe('');
    expect(tildify(null as unknown as string, H)).toBe('');
  });
  it('unrelated path unchanged', () => expect(tildify('/var/log/x.log', H)).toBe('/var/log/x.log'));
  it('/Users alone unchanged', () => {
    expect(tildify('/Users', H)).toBe('/Users');
    expect(tildify('/Users/', H)).toBe('/Users/');
  });
});
