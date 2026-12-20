import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from '../../test-support/expect.ts';
import { checkAges } from '../src/core.ts';
import { escapeGo, goLockfile, goProxyLookup, goSumEntries } from '../src/go.ts';
import { main, pickReader } from '../src/main.ts';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (...parts: string[]) => join(here, 'fixtures', ...parts);
const NOW = new Date('2026-12-20T12:00:00Z');
const OLD = '2025-01-01T00:00:00Z';
const YOUNG = '2026-12-15T00:00:00Z';
const H = 'h1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const sum = (...lines: string[]) => `${lines.map((l) => `${l} ${H}`).join('\n')}\n`;

/** Proxy stub: URL -> body (or a ready Response); anything else is a 404. */
function proxy(answers: Record<string, unknown>) {
  const fetchMock = vi.fn<typeof fetch>(async (input) => {
    const answer = answers[String(input)];
    if (answer instanceof Response) return answer;
    return answer === undefined ? new Response('not found', { status: 404 }) : Response.json(answer);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}
const urls = (m: ReturnType<typeof proxy>) => m.mock.calls.map((c) => String(c[0]));
const P = 'https://proxy.golang.org';

describe('go.sum entries', () => {
  it('counts source and /go.mod lines of the same version once, and a /go.mod-only line too', () => {
    const entries = goSumEntries(
      sum(
        'golang.org/x/text v0.14.0',
        'golang.org/x/text v0.14.0/go.mod',
        'golang.org/x/mod v0.14.0/go.mod',
      ),
    );
    expect(entries.map((e) => `${e.name}@${e.version}`)).toEqual([
      'golang.org/x/text@v0.14.0',
      'golang.org/x/mod@v0.14.0',
    ]);
  });

  it('keeps pseudo-versions and +incompatible versions verbatim', () => {
    const entries = goSumEntries(
      sum('golang.org/x/net v0.0.0-20240101000000-abcdef123456', 'github.com/docker/distribution v2.8.3+incompatible'),
    );
    expect(entries.map((e) => e.version)).toEqual(['v0.0.0-20240101000000-abcdef123456', 'v2.8.3+incompatible']);
  });

  it('marks only github.com/pipepath/ modules as first party', () => {
    const entries = goSumEntries(
      sum(
        'github.com/pipepath/lib v1.0.0',
        'github.com/pipepath/lib/v2 v2.0.0',
        'github.com/pipepath v1.0.0',
        'github.com/pipepathx/lib v1.0.0',
        'github.com/PipePath/lib v1.0.0',
      ),
    );
    expect(entries.map((e) => e.firstParty === true)).toEqual([true, true, false, false, false]);
  });

  it('accepts an empty file and fails closed on malformed lines', () => {
    expect(goSumEntries('')).toEqual([]);
    expect(() => goSumEntries('golang.org/x/text v0.14.0\n')).toThrow('go.sum line 1');
    expect(() => goSumEntries(sum('golang.org/x/text 0.14.0'))).toThrow('invalid version');
    expect(() => goSumEntries(sum('golang.org/x/../text v0.14.0'))).toThrow('invalid module path');
    expect(() => goSumEntries(sum('golang.org/x/te xt v0.14.0'))).toThrow('go.sum line 1');
    expect(() => goSumEntries('golang.org/x/text v0.14.0 sha256:abc\n')).toThrow('unsupported hash');
    expect(() => goSumEntries(`${sum('a.io/m v1.0.0')}\n${sum('b.io/m v1.0.0')}`)).toThrow('go.sum line 2');
  });
});

describe('goProxyLookup', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads Time from the .info document of the exact version', async () => {
    const f = proxy({ [`${P}/golang.org/x/text/@v/v0.14.0.info`]: { Version: 'v0.14.0', Time: OLD } });
    expect(await goProxyLookup()('golang.org/x/text', 'v0.14.0')).toEqual({ time: { 'v0.14.0': OLD }, integrity: {} });
    expect(urls(f)).toEqual([`${P}/golang.org/x/text/@v/v0.14.0.info`]);
  });

  it('escapes uppercase letters in the module and in the version', async () => {
    expect(escapeGo('github.com/BurntSushi/toml')).toBe('github.com/!burnt!sushi/toml');
    const f = proxy({
      [`${P}/github.com/!burnt!sushi/toml/@v/v1.3.2.info`]: { Time: OLD },
      [`${P}/example.com/m/@v/v1.0.0-!r!c1.info`]: { Time: OLD },
    });
    await goProxyLookup()('github.com/BurntSushi/toml', 'v1.3.2');
    await goProxyLookup()('example.com/m', 'v1.0.0-RC1');
    expect(urls(f)).toEqual([
      `${P}/github.com/!burnt!sushi/toml/@v/v1.3.2.info`,
      `${P}/example.com/m/@v/v1.0.0-!r!c1.info`,
    ]);
  });

  it('sends pseudo-versions and +incompatible versions to the same path', async () => {
    const f = proxy({
      [`${P}/golang.org/x/net/@v/v0.0.0-20240101000000-abcdef123456.info`]: { Time: OLD },
      [`${P}/github.com/docker/distribution/@v/v2.8.3+incompatible.info`]: { Time: OLD },
    });
    await goProxyLookup()('golang.org/x/net', 'v0.0.0-20240101000000-abcdef123456');
    await goProxyLookup()('github.com/docker/distribution', 'v2.8.3+incompatible');
    expect(urls(f)).toHaveLength(2);
  });

  it.each([
    ['404', () => new Response('not found', { status: 404 }), 'golang.org/x/text@v0.14.0: the Go proxy answered 404'],
    ['410', () => new Response('gone', { status: 410 }), 'the Go proxy answered 410'],
    ['500', () => new Response('boom', { status: 500 }), 'the Go proxy answered 500'],
    ['bad JSON', () => new Response('<html>'), 'golang.org/x/text@v0.14.0: the Go proxy did not return JSON'],
    ['missing Time', () => Response.json({ Version: 'v0.14.0' }), 'golang.org/x/text@v0.14.0: the Go proxy returned no valid "Time"'],
    ['unparseable Time', () => Response.json({ Time: 'last week' }), 'no valid "Time"'],
    ['non-string Time', () => Response.json({ Time: 5 }), 'no valid "Time"'],
    ['JSON null', () => new Response('null'), 'no valid "Time"'],
    ['oversized body', () => new Response('{}', { headers: { 'content-length': String(2 * 1024 * 1024) } }), 'the Go proxy response is over 1 MiB'],
  ])('fails closed on %s', async (_name, response, message) => {
    vi.stubGlobal('fetch', vi.fn(async () => response()));
    await expect(goProxyLookup()('golang.org/x/text', 'v0.14.0')).rejects.toThrow(message);
  });

  it('fails closed on an oversized streamed body, a timeout and a network error', async () => {
    const big = new Uint8Array(1024 * 1024);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Blob([big, big]).stream())));
    await expect(goProxyLookup()('m.io/x', 'v1.0.0')).rejects.toThrow('m.io/x@v1.0.0: the Go proxy response is over 1 MiB');
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    proxy({ [`${P}/m.io/x/@v/v1.0.0.info`]: { Time: OLD } });
    await goProxyLookup()('m.io/x', 'v1.0.0');
    expect(timeout).toHaveBeenCalledWith(15_000);
    timeout.mockRestore();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new DOMException('timed out', 'TimeoutError'); }));
    await expect(goProxyLookup()('m.io/x', 'v1.0.0')).rejects.toThrow('m.io/x@v1.0.0: timed out');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('fetch failed'); }));
    await expect(goProxyLookup()('m.io/x', 'v1.0.0')).rejects.toThrow('m.io/x@v1.0.0: fetch failed');
  });

  it('rejects a proxy that is not https, and a call without a version', async () => {
    expect(() => goProxyLookup('http://proxy.test')).toThrow('must use https');
    await expect(goProxyLookup()('m.io/x')).rejects.toThrow('one version at a time');
  });
});

describe('age check of go.sum entries', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('passes an old module, fails a young one, exempts first party, and checks each version once', async () => {
    const f = proxy({
      [`${P}/golang.org/x/text/@v/v0.14.0.info`]: { Time: OLD },
      [`${P}/github.com/google/fresh-mod/@v/v1.0.0.info`]: { Time: YOUNG },
    });
    const entries = goSumEntries(
      sum(
        'golang.org/x/text v0.14.0',
        'golang.org/x/text v0.14.0/go.mod',
        'github.com/google/fresh-mod v1.0.0',
        'github.com/pipepath/internal-lib v1.0.0',
      ),
    );
    const problems = await checkAges(entries, goProxyLookup(), NOW);
    expect(problems.map((p) => `${p.entry.name}@${p.entry.version}`)).toEqual(['github.com/google/fresh-mod@v1.0.0']);
    expect(problems[0]?.suggestion).toBeNull();
    expect(urls(f).sort()).toEqual([
      `${P}/github.com/google/fresh-mod/@v/v1.0.0.info`,
      `${P}/golang.org/x/text/@v/v0.14.0.info`,
    ]);
  });

  it('asks separately for two versions of the same module', async () => {
    const f = proxy({
      [`${P}/golang.org/x/text/@v/v0.13.0.info`]: { Time: OLD },
      [`${P}/golang.org/x/text/@v/v0.14.0.info`]: { Time: YOUNG },
    });
    const problems = await checkAges(goSumEntries(sum('golang.org/x/text v0.13.0', 'golang.org/x/text v0.14.0')), goProxyLookup(), NOW);
    expect(problems.map((p) => p.entry.version)).toEqual(['v0.14.0']);
    expect(urls(f)).toHaveLength(2);
  });
});

/** A git repository holding fixtures/go/base (go.sum at `at`) at main; returns it and a head directory. */
function repoWith(baseSum: string | null, headSum: string, at = 'go.sum') {
  const repo = mkdtempSync(join(tmpdir(), 'dep-age-go-'));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README'), 'x');
  if (baseSum !== null) {
    mkdirSync(dirname(join(repo, at)), { recursive: true });
    writeFileSync(join(repo, at), baseSum);
  }
  git('add', '.');
  git('commit', '-q', '-m', 'base', '--no-gpg-sign');
  const head = mkdtempSync(join(tmpdir(), 'dep-age-go-head-'));
  mkdirSync(dirname(join(head, at)), { recursive: true });
  writeFileSync(join(head, at), headSum);
  return { repo, head };
}

describe('main with go.sum', () => {
  afterEach(() => vi.unstubAllGlobals());
  const quiet = () => ({
    error: vi.spyOn(console, 'error').mockImplementation(() => undefined),
    log: vi.spyOn(console, 'log').mockImplementation(() => undefined),
  });
  const read = (dir: string) => execFileSync('cat', [join(dir, 'go.sum')], { encoding: 'utf8' });
  const allOld = () => {
    const f = vi.fn<typeof fetch>(async () => Response.json({ Time: OLD }));
    vi.stubGlobal('fetch', f);
    return f;
  };

  it('checks the added entries of the fixture against the Go proxy and keeps the success line', async () => {
    const { log, error } = quiet();
    const repo = mkdtempSync(join(tmpdir(), 'dep-age-go-'));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo });
    git('init', '-q', '-b', 'main');
    cpSync(fixture('go', 'base'), repo, { recursive: true });
    git('add', '.');
    git('commit', '-q', '-m', 'base', '--no-gpg-sign');
    const f = allOld();
    expect(await main(['--base', 'main', '--head-dir', fixture('go', 'head')], repo, undefined, NOW)).toBe(0);
    expect(error).not.toHaveBeenCalled();
    // text, toml, mod (go.mod only), net, distribution, fresh-mod: six entries; pipepath is exempt but counted as added.
    expect(log.mock.calls.join('\n')).toBe('dependency-age: 7 lockfile entries added since main, all at least 14 days old.');
    expect(urls(f).sort()).toEqual(
      [
        `${P}/github.com/!burnt!sushi/toml/@v/v1.3.2.info`,
        `${P}/github.com/docker/distribution/@v/v2.8.3+incompatible.info`,
        `${P}/github.com/google/fresh-mod/@v/v1.0.0.info`,
        `${P}/golang.org/x/mod/@v/v0.14.0.info`,
        `${P}/golang.org/x/net/@v/v0.0.0-20240101000000-abcdef123456.info`,
        `${P}/golang.org/x/text/@v/v0.14.0.info`,
      ].sort(),
    );
  });

  it('fails when an added module is younger than 14 days, naming it, and does not check unchanged entries', async () => {
    const { error } = quiet();
    const { repo, head } = repoWith(sum('golang.org/x/text v0.13.0'), sum('golang.org/x/text v0.13.0', 'golang.org/x/text v0.14.0'));
    const f = proxy({ [`${P}/golang.org/x/text/@v/v0.14.0.info`]: { Time: YOUNG } });
    expect(await main(['--base', 'main', '--head-dir', head], repo, undefined, NOW)).toBe(1);
    expect(error.mock.calls.join('\n')).toContain(`dependency-age: golang.org/x/text@v0.14.0 published ${YOUNG}, less than 14 days ago`);
    expect(urls(f)).toEqual([`${P}/golang.org/x/text/@v/v0.14.0.info`]);
  });

  it('passes without any request when nothing was added', async () => {
    const { log } = quiet();
    const { repo, head } = repoWith(sum('golang.org/x/text v0.13.0'), sum('golang.org/x/text v0.13.0'));
    const f = allOld();
    expect(await main(['--base', 'main', '--head-dir', head], repo, undefined, NOW)).toBe(0);
    expect(f).not.toHaveBeenCalled();
    expect(log.mock.calls.join('\n')).toBe('dependency-age: 0 lockfile entries added since main, all at least 14 days old.');
  });

  it('fails closed with the module named on a 404 and on bad JSON', async () => {
    const { error } = quiet();
    const { repo, head } = repoWith(sum('golang.org/x/text v0.13.0'), sum('golang.org/x/text v0.13.0', 'golang.org/x/mod v0.1.0'));
    proxy({});
    expect(await main(['--base', 'main', '--head-dir', head], repo, undefined, NOW)).toBe(1);
    expect(error.mock.calls.join('\n')).toContain('dependency-age: golang.org/x/mod@v0.1.0: the Go proxy answered 404');
    error.mockClear();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope')));
    expect(await main(['--base', 'main', '--head-dir', head], repo, undefined, NOW)).toBe(1);
    expect(error.mock.calls.join('\n')).toContain('golang.org/x/mod@v0.1.0: the Go proxy did not return JSON');
  });

  it('a go.sum in a subdirectory works with --lockfile', async () => {
    const { log } = quiet();
    const at = 'services/api/go.sum';
    const { repo, head } = repoWith(sum('golang.org/x/text v0.13.0'), sum('golang.org/x/text v0.13.0', 'golang.org/x/mod v0.1.0'), at);
    const f = allOld();
    expect(await main(['--base', 'main', '--head-dir', head, '--lockfile', at], repo, undefined, NOW)).toBe(0);
    expect(urls(f)).toEqual([`${P}/golang.org/x/mod/@v/v0.1.0.info`]);
    expect(log.mock.calls.join('\n')).toContain('1 lockfile entries added since main');
  });

  it('a base without go.sum fails closed unless --allow-missing-base-lockfile, which checks every entry', async () => {
    const { error, log } = quiet();
    const { repo, head } = repoWith(null, sum('golang.org/x/text v0.14.0', 'golang.org/x/mod v0.1.0'));
    const f = allOld();
    expect(await main(['--base', 'main', '--head-dir', head], repo, undefined, NOW)).toBe(1);
    expect(error.mock.calls.join('\n')).toContain('cannot read go.sum at main');
    expect(f).not.toHaveBeenCalled();
    expect(await main(['--base', 'main', '--head-dir', head, '--allow-missing-base-lockfile'], repo, undefined, NOW)).toBe(0);
    expect(urls(f)).toHaveLength(2);
    expect(log.mock.calls.join('\n')).toContain('2 lockfile entries added since main');
    expect(read(head)).toContain('golang.org/x/text');
  });

  it('fails on a malformed head go.sum and on a symlinked one', async () => {
    const { error } = quiet();
    const { repo, head } = repoWith(sum('golang.org/x/text v0.13.0'), 'garbage\n');
    expect(await main(['--base', 'main', '--head-dir', head], repo, undefined, NOW)).toBe(1);
    expect(error.mock.calls.join('\n')).toContain('go.sum line 1');
    const linked = repoWith(sum('golang.org/x/text v0.13.0'), '').head;
    execFileSync('rm', [join(linked, 'go.sum')]);
    symlinkSync('/nonexistent', join(linked, 'go.sum'));
    error.mockClear();
    expect(await main(['--base', 'main', '--head-dir', linked], repo, undefined, NOW)).toBe(1);
    expect(error.mock.calls.join('\n')).toContain('symbolic link');
  });
});

describe('lockfile selection with go.sum', () => {
  const dirWith = (...files: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'dep-age-gopick-'));
    for (const file of files) writeFileSync(join(dir, file), '');
    return dir;
  };

  it('accepts go.sum and a path whose last segment is go.sum', () => {
    expect(pickReader(dirWith(), 'go.sum').file).toBe('go.sum');
    expect(pickReader(dirWith(), 'services/api/go.sum').file).toBe('services/api/go.sum');
    expect(pickReader(dirWith(), 'services/api/go.sum').open).toBe(goLockfile.open);
  });

  it.each(['/etc/go.sum', '../go.sum', 'a/../go.sum', './go.sum', 'a//go.sum', 'a\\go.sum', 'a/go.sum/', 'a/go.mod', 'a/ago.sum', 'go.sum.bak'])(
    'refuses %s',
    (wanted) => {
      expect(() => pickReader(dirWith(), wanted)).toThrow('unsupported lockfile');
    },
  );

  it('auto-detects a root go.sum only when the repository has no JavaScript lockfile', () => {
    expect(pickReader(dirWith('go.sum'), undefined).file).toBe('go.sum');
    expect(pickReader(dirWith('go.sum'), '').file).toBe('go.sum');
    // Existing callers with a JavaScript lockfile and a go.sum keep checking the JavaScript one.
    expect(pickReader(dirWith('package-lock.json', 'go.sum'), undefined).file).toBe('package-lock.json');
    expect(pickReader(dirWith('pnpm-lock.yaml', 'go.sum'), undefined).file).toBe('pnpm-lock.yaml');
    expect(() => pickReader(dirWith('pnpm-lock.yaml', 'package-lock.json', 'go.sum'), undefined)).toThrow('more than one lockfile');
    expect(pickReader(dirWith('package-lock.json', 'go.sum'), 'go.sum').file).toBe('go.sum');
  });

  it('does not look for go.sum in subdirectories and still fails without any lockfile', () => {
    const dir = dirWith();
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'go.sum'), '');
    expect(() => pickReader(dir, undefined)).toThrow('the head has no lockfile (looked for pnpm-lock.yaml or package-lock.json or go.sum)');
  });
});
