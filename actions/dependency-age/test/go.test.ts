import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from '../../test-support/expect.ts';
import { checkGo, escapeGo, goAddedEntries, goLockfile, goSumEntries, reference, sumLookup } from '../src/go.ts';
import { main, pickReader } from '../src/main.ts';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (...parts: string[]) => join(here, 'fixtures', ...parts);
const NOW = new Date('2026-12-20T12:00:00Z');
const H = 'h1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const H2 = 'h1:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=';
const sum = (...lines: string[]) => `${lines.map((l) => (/ h1:/.test(l) ? l : `${l} ${H}`)).join('\n')}\n`;

const SUMDB = 'https://sum.golang.org/lookup';
const INDEX = 'https://index.golang.org/index?since=2026-12-06T11%3A00%3A00.000Z&limit=10';
const REF_ID = 1000;
const REF_AT = '2026-12-06T11:30:00Z';

interface Rec { id: number; source?: string; mod?: string }
const body = (module: string, version: string, r: Rec) =>
  [
    String(r.id),
    ...(r.source === undefined ? [] : [`${module} ${version} ${r.source}`]),
    ...(r.mod === undefined ? [] : [`${module} ${version}/go.mod ${r.mod}`]),
    '',
    'go.sum database tree',
    '1234',
    'abc=',
    '',
    '- sum.golang.org Az3gr...',
    '',
  ].join('\n');
const indexLine = (path: string, version: string, ts: string) => JSON.stringify({ Path: path, Version: version, Timestamp: ts });

/**
 * Go servers stub. `records` maps "<module>@<version>" to its sumdb record; `url` overrides answer
 * any URL with a raw Response. The index page lists `index` (default: one old version, record REF_ID).
 */
function servers(
  records: Record<string, Rec | Response>,
  opts: { index?: string[]; url?: Record<string, Response> } = {},
) {
  const index = opts.index ?? [indexLine('golang.org/x/ref', 'v1.0.0', REF_AT)];
  const all: Record<string, Rec | Response> = { 'golang.org/x/ref@v1.0.0': { id: REF_ID, source: H }, ...records };
  const fetchMock = vi.fn<typeof fetch>(async (input) => {
    const url = String(input);
    if (opts.url?.[url] !== undefined) return opts.url[url] as Response;
    if (url === INDEX) return new Response(`${index.join('\n')}\n`);
    if (url.startsWith(`${SUMDB}/`)) {
      const key = url.slice(SUMDB.length + 1).replace(/!([a-z])/g, (_m, c: string) => c.toUpperCase());
      const rec = all[key];
      if (rec instanceof Response) return rec;
      if (rec !== undefined) {
        const at = key.lastIndexOf('@');
        return new Response(body(key.slice(0, at), key.slice(at + 1), rec));
      }
    }
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}
const urls = (m: ReturnType<typeof servers>) => m.mock.calls.map((c) => String(c[0]));
const lookups = (m: ReturnType<typeof servers>) =>
  urls(m).filter((u) => u.startsWith(SUMDB) && !u.endsWith('golang.org/x/ref@v1.0.0'));
const OLDREC = (extra: Partial<Rec> = {}): Rec => ({ id: 500, source: H, mod: H, ...extra });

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

describe('go.sum hashes and changes', () => {
  it('keeps the source and /go.mod hash of each version, and rejects a repeat with another hash', () => {
    const [e] = goSumEntries(`golang.org/x/text v0.14.0 ${H}\ngolang.org/x/text v0.14.0/go.mod ${H2}\n`);
    expect(e?.goSum).toEqual({ source: H, mod: H2 });
    expect(goSumEntries(sum('a.io/m v1.0.0', 'a.io/m v1.0.0'))).toHaveLength(1);
    expect(() => goSumEntries(`a.io/m v1.0.0 ${H}\na.io/m v1.0.0 ${H2}\n`)).toThrow('repeats a.io/m@v1.0.0 with another hash');
  });

  it('selects versions with a new or changed line, and ignores unchanged and removed lines', () => {
    const base = goSumEntries(
      `a.io/same v1.0.0 ${H}\na.io/same v1.0.0/go.mod ${H}\na.io/hash v1.0.0 ${H}\na.io/modonly v1.0.0/go.mod ${H}\na.io/drop v1.0.0 ${H}\na.io/drop v1.0.0/go.mod ${H}\n`,
    );
    const head = goSumEntries(
      `a.io/same v1.0.0 ${H}\na.io/same v1.0.0/go.mod ${H}\na.io/hash v1.0.0 ${H2}\na.io/modonly v1.0.0 ${H}\na.io/modonly v1.0.0/go.mod ${H}\na.io/drop v1.0.0/go.mod ${H}\na.io/new v1.0.0/go.mod ${H}\n`,
    );
    expect(goAddedEntries(base, head).map((e) => e.name)).toEqual(['a.io/hash', 'a.io/modonly', 'a.io/new']);
  });
});

describe('checksum database lookup', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads the record id and both hashes of the exact module version', async () => {
    const f = servers({ 'golang.org/x/text@v0.14.0': { id: 20485573, source: H, mod: H2 } });
    expect(await sumLookup('golang.org/x/text', 'v0.14.0')).toEqual({ id: 20485573, source: H, mod: H2 });
    expect(urls(f)).toEqual([`${SUMDB}/golang.org/x/text@v0.14.0`]);
  });

  it('escapes uppercase letters in the module and in the version', async () => {
    expect(escapeGo('github.com/BurntSushi/toml')).toBe('github.com/!burnt!sushi/toml');
    const f = servers({ 'github.com/BurntSushi/toml@v1.3.2': OLDREC(), 'example.com/m@v1.0.0-RC1': OLDREC() });
    await sumLookup('github.com/BurntSushi/toml', 'v1.3.2');
    await sumLookup('example.com/m', 'v1.0.0-RC1');
    expect(urls(f)).toEqual([`${SUMDB}/github.com/!burnt!sushi/toml@v1.3.2`, `${SUMDB}/example.com/m@v1.0.0-!r!c1`]);
  });

  it('handles pseudo-versions and +incompatible versions', async () => {
    servers({
      'golang.org/x/net@v0.0.0-20240101000000-abcdef123456': OLDREC(),
      'github.com/docker/distribution@v2.8.3+incompatible': OLDREC(),
    });
    await sumLookup('golang.org/x/net', 'v0.0.0-20240101000000-abcdef123456');
    await sumLookup('github.com/docker/distribution', 'v2.8.3+incompatible');
  });

  const NAMED = 'golang.org/x/text v0.14.0';
  it.each([
    ['404', new Response('nf', { status: 404 }), 'golang.org/x/text@v0.14.0: the Go server answered 404'],
    ['410', new Response('gone', { status: 410 }), 'answered 410'],
    ['an empty body', new Response(''), 'has no decimal id'],
    ['a non-decimal id', new Response(`12x\n${NAMED} ${H}\n\n`), 'has no decimal id'],
    ['a negative id', new Response(`-1\n${NAMED} ${H}\n\n`), 'has no decimal id'],
    ['no hash lines', new Response('12\n\nnote\n'), 'has no hash lines'],
    ['no blank line after the hashes', new Response(`12\n${NAMED} ${H}`), 'has no hash lines'],
    ['another module', new Response(`12\ngolang.org/x/mod v0.14.0 ${H}\n\n`), 'unexpected line'],
    ['another version', new Response(`12\ngolang.org/x/text v0.13.0 ${H}\n\n`), 'unexpected line'],
    ['a foreign hash type', new Response(`12\n${NAMED} sha256:abc\n\n`), 'unexpected line'],
    ['extra fields', new Response(`12\n${NAMED} ${H} x\n\n`), 'unexpected line'],
    ['a repeated line', new Response(`12\n${NAMED} ${H}\n${NAMED} ${H}\n\n`), 'repeats a source line'],
    ['an oversized body', new Response('1', { headers: { 'content-length': String(2 * 1024 * 1024) } }), 'is over 1 MiB'],
  ])('fails closed on %s', async (_n, response, message) => {
    vi.stubGlobal('fetch', vi.fn(async () => response.clone()));
    await expect(sumLookup('golang.org/x/text', 'v0.14.0')).rejects.toThrow(message);
  });

  it('fails closed on a streamed oversized body, a timeout and a network error', async () => {
    const big = new Uint8Array(1024 * 1024);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Blob([big, big]).stream())));
    await expect(sumLookup('m.io/x', 'v1.0.0')).rejects.toThrow('m.io/x@v1.0.0: the Go server response is over 1 MiB');
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    servers({ 'm.io/x@v1.0.0': OLDREC() });
    await sumLookup('m.io/x', 'v1.0.0');
    expect(timeout).toHaveBeenCalledWith(15_000);
    timeout.mockRestore();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new DOMException('timed out', 'TimeoutError'); }));
    await expect(sumLookup('m.io/x', 'v1.0.0')).rejects.toThrow('m.io/x@v1.0.0: timed out');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('fetch failed'); }));
    await expect(sumLookup('m.io/x', 'v1.0.0')).rejects.toThrow('m.io/x@v1.0.0: fetch failed');
  });

  it('refuses an invalid module or version without a request', async () => {
    const f = servers({});
    await expect(sumLookup('a.io/../x', 'v1.0.0')).rejects.toThrow('not a valid Go module path');
    await expect(sumLookup('a.io/x', '1.0.0')).rejects.toThrow('not a valid Go module path');
    expect(f).not.toHaveBeenCalled();
  });
});

describe('reference record', () => {
  afterEach(() => vi.unstubAllGlobals());
  const ref = (path: string, ts: string) => indexLine(path, 'v1.0.0', ts);

  it('asks the index for the 14 days + 1 hour window and uses the first old enough entry', async () => {
    const f = servers({});
    expect(await reference(NOW)).toEqual({ id: REF_ID, at: REF_AT });
    expect(urls(f)).toEqual([INDEX, `${SUMDB}/golang.org/x/ref@v1.0.0`]);
  });

  it('skips an entry that is too new, or has no valid Timestamp', async () => {
    servers(
      { 'a.io/new@v1.0.0': { id: 1 }, 'a.io/bad@v1.0.0': { id: 2 }, 'a.io/ok@v1.0.0': { id: 777, source: H } },
      { index: [ref('a.io/new', '2026-12-06T12:30:00Z'), ref('a.io/bad', 'yesterday'), ref('a.io/ok', REF_AT)] },
    );
    expect(await reference(NOW)).toEqual({ id: 777, at: REF_AT });
  });

  it('falls through to the next entry when the reference lookup fails', async () => {
    const f = servers({ 'a.io/ok@v1.0.0': { id: 888, source: H } }, { index: [ref('a.io/gone', REF_AT), ref('a.io/ok', REF_AT)] });
    expect((await reference(NOW)).id).toBe(888);
    expect(urls(f)).toEqual([INDEX, `${SUMDB}/a.io/gone@v1.0.0`, `${SUMDB}/a.io/ok@v1.0.0`]);
  });

  it('fails closed when no entry is old enough, none resolves, or the index is broken', async () => {
    servers({}, { index: [ref('a.io/new', '2026-12-10T00:00:00Z')] });
    await expect(reference(NOW)).rejects.toThrow('no version first seen at least 14 days ago');
    servers({}, { index: [] });
    await expect(reference(NOW)).rejects.toThrow('cannot find a Go checksum database reference');
    servers({}, { index: [ref('a.io/x', REF_AT), ref('a.io/y', REF_AT)] });
    await expect(reference(NOW)).rejects.toThrow('answered 404');
    servers({}, { url: { [INDEX]: new Response('boom', { status: 500 }) } });
    await expect(reference(NOW)).rejects.toThrow('the Go module index: the Go server answered 500');
    servers({}, { url: { [INDEX]: new Response('<html>') } });
    await expect(reference(NOW)).rejects.toThrow('did not return NDJSON');
    servers({}, { index: ['{"Path":5}'] });
    await expect(reference(NOW)).rejects.toThrow('without Path and Version');
  });
});

describe('age and integrity of added go.sum entries', () => {
  afterEach(() => vi.unstubAllGlobals());
  const added = (...lines: string[]) => goSumEntries(sum(...lines));
  const text = (e: { entry: { name: string; version: string }; reason?: string }) => `${e.entry.name}@${e.entry.version} ${e.reason}`;

  it('passes a record below the reference and fails one at or above it, with the numbers', async () => {
    servers({
      'golang.org/x/text@v0.14.0': OLDREC({ id: REF_ID - 1 }),
      'golang.org/x/mod@v0.1.0': OLDREC({ id: REF_ID }),
      'golang.org/x/sys@v0.1.0': OLDREC({ id: REF_ID + 5 }),
    });
    const problems = await checkGo(added('golang.org/x/text v0.14.0', 'golang.org/x/mod v0.1.0', 'golang.org/x/sys v0.1.0'), NOW);
    expect(problems.map(text)).toEqual([
      `golang.org/x/mod@v0.1.0 entered the Go checksum database less than 14 days ago (record ${REF_ID}, reference ${REF_ID} from ${REF_AT})`,
      `golang.org/x/sys@v0.1.0 entered the Go checksum database less than 14 days ago (record ${REF_ID + 5}, reference ${REF_ID} from ${REF_AT})`,
    ]);
  });

  it('fails when the source or the /go.mod hash differs from the record, and when the record lacks that line', async () => {
    servers({
      'a.io/src@v1.0.0': OLDREC({ source: H2 }),
      'a.io/mod@v1.0.0': OLDREC({ mod: H2 }),
      'a.io/nomod@v1.0.0': { id: 5, source: H },
      'a.io/ok@v1.0.0': OLDREC(),
    });
    const problems = await checkGo(added('a.io/src v1.0.0', 'a.io/mod v1.0.0/go.mod', 'a.io/nomod v1.0.0/go.mod', 'a.io/ok v1.0.0', 'a.io/ok v1.0.0/go.mod'), NOW);
    expect(problems.map(text)).toEqual([
      'a.io/src@v1.0.0 go.sum hash differs from the Go checksum database',
      'a.io/mod@v1.0.0 go.sum hash differs from the Go checksum database',
      'a.io/nomod@v1.0.0 go.sum hash differs from the Go checksum database',
    ]);
  });

  it('exempts github.com/pipepath/ modules without any request, and makes none when nothing needs checking', async () => {
    const f = servers({});
    expect(await checkGo(added('github.com/pipepath/internal-lib v1.0.0'), NOW)).toEqual([]);
    expect(await checkGo([], NOW)).toEqual([]);
    expect(f).not.toHaveBeenCalled();
  });

  it('makes one index request, one reference lookup and one lookup per module version', async () => {
    const f = servers({ 'golang.org/x/text@v0.14.0': OLDREC(), 'golang.org/x/text@v0.13.0': OLDREC() });
    await checkGo(added('golang.org/x/text v0.14.0', 'golang.org/x/text v0.14.0/go.mod', 'golang.org/x/text v0.13.0'), NOW);
    expect(urls(f).filter((u) => u === INDEX)).toHaveLength(1);
    expect(urls(f).filter((u) => u.endsWith('x/ref@v1.0.0'))).toHaveLength(1);
    expect(lookups(f).sort()).toEqual([`${SUMDB}/golang.org/x/text@v0.13.0`, `${SUMDB}/golang.org/x/text@v0.14.0`]);
  });

  it('uses the clock it is given for the reference time', async () => {
    const f = servers({});
    await reference(new Date('2027-01-01T00:00:00Z')).catch(() => undefined); // the stub only serves NOW's page
    expect(urls(f)[0]).toBe('https://index.golang.org/index?since=2026-12-17T23%3A00%3A00.000Z&limit=10');
  });

  it('fails closed (the run fails) when a lookup fails or the reference cannot be found', async () => {
    servers({});
    await expect(checkGo(added('a.io/missing v1.0.0'), NOW)).rejects.toThrow('a.io/missing@v1.0.0: the Go server answered 404');
    servers({ 'a.io/x@v1.0.0': OLDREC() }, { index: [] });
    await expect(checkGo(added('a.io/x v1.0.0'), NOW)).rejects.toThrow('cannot find a Go checksum database reference');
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
  const run = (repo: string, head: string, extra: string[] = []) =>
    main(['--base', 'main', '--head-dir', head, ...extra], repo, undefined, NOW);

  it('checks the added entries of the fixture against the checksum database and keeps the success line', async () => {
    const { log, error } = quiet();
    const repo = mkdtempSync(join(tmpdir(), 'dep-age-go-'));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo });
    git('init', '-q', '-b', 'main');
    cpSync(fixture('go', 'base'), repo, { recursive: true });
    git('add', '.');
    git('commit', '-q', '-m', 'base', '--no-gpg-sign');
    // The sumdb answers with exactly the hashes of the head fixture, all older than the reference.
    const records: Record<string, Rec> = {};
    for (const e of goSumEntries(readFileSync(fixture('go', 'head', 'go.sum'), 'utf8'))) {
      records[`${e.name}@${e.version}`] = { id: 500, ...e.goSum };
    }
    const f = servers(records);
    expect(await run(repo, fixture('go', 'head'))).toBe(0);
    expect(error).not.toHaveBeenCalled();
    expect(log.mock.calls.join('\n')).toBe('dependency-age: 7 lockfile entries added since main, all at least 14 days old.');
    expect(lookups(f).sort()).toEqual(
      [
        `${SUMDB}/github.com/!burnt!sushi/toml@v1.3.2`,
        `${SUMDB}/github.com/docker/distribution@v2.8.3+incompatible`,
        `${SUMDB}/github.com/google/fresh-mod@v1.0.0`,
        `${SUMDB}/golang.org/x/mod@v0.14.0`,
        `${SUMDB}/golang.org/x/net@v0.0.0-20240101000000-abcdef123456`,
        `${SUMDB}/golang.org/x/text@v0.14.0`,
      ].sort(),
    );
  });

  it('fails naming the module when it entered the database recently, and requests nothing for unchanged lines', async () => {
    const { error } = quiet();
    const { repo, head } = repoWith(sum('golang.org/x/text v0.13.0'), sum('golang.org/x/text v0.13.0', 'golang.org/x/text v0.14.0'));
    const f = servers({ 'golang.org/x/text@v0.14.0': OLDREC({ id: REF_ID + 1 }) });
    expect(await run(repo, head)).toBe(1);
    expect(error.mock.calls.join('\n')).toContain(
      `dependency-age: golang.org/x/text@v0.14.0 entered the Go checksum database less than 14 days ago (record ${REF_ID + 1}, reference ${REF_ID} from ${REF_AT})`,
    );
    expect(lookups(f)).toEqual([`${SUMDB}/golang.org/x/text@v0.14.0`]);
  });

  it('checks a version whose hash changed, and one that gained a source line next to its /go.mod line', async () => {
    const { error } = quiet();
    const { repo, head } = repoWith(
      `a.io/changed v1.0.0 ${H}\na.io/gained v1.0.0/go.mod ${H}\n`,
      `a.io/changed v1.0.0 ${H2}\na.io/gained v1.0.0 ${H}\na.io/gained v1.0.0/go.mod ${H}\n`,
    );
    const f = servers({ 'a.io/changed@v1.0.0': OLDREC({ source: H }), 'a.io/gained@v1.0.0': OLDREC({ id: REF_ID + 1 }) });
    expect(await run(repo, head)).toBe(1);
    const text = error.mock.calls.join('\n');
    expect(text).toContain('dependency-age: a.io/changed@v1.0.0 go.sum hash differs from the Go checksum database');
    expect(text).toContain('dependency-age: a.io/gained@v1.0.0 entered the Go checksum database less than 14 days ago');
    expect(lookups(f).sort()).toEqual([`${SUMDB}/a.io/changed@v1.0.0`, `${SUMDB}/a.io/gained@v1.0.0`]);
  });

  it('passes without any request when nothing was added', async () => {
    const { log } = quiet();
    const { repo, head } = repoWith(sum('golang.org/x/text v0.13.0'), sum('golang.org/x/text v0.13.0'));
    const f = servers({});
    expect(await run(repo, head)).toBe(0);
    expect(f).not.toHaveBeenCalled();
    expect(log.mock.calls.join('\n')).toBe('dependency-age: 0 lockfile entries added since main, all at least 14 days old.');
  });

  it('fails closed with the module named on a 404', async () => {
    const { error } = quiet();
    const { repo, head } = repoWith(sum('golang.org/x/text v0.13.0'), sum('golang.org/x/text v0.13.0', 'golang.org/x/mod v0.1.0'));
    servers({});
    expect(await run(repo, head)).toBe(1);
    expect(error.mock.calls.join('\n')).toContain('dependency-age: golang.org/x/mod@v0.1.0: the Go server answered 404');
  });

  it('a go.sum in a subdirectory works with --lockfile', async () => {
    const { log } = quiet();
    const at = 'services/api/go.sum';
    const { repo, head } = repoWith(sum('golang.org/x/text v0.13.0'), sum('golang.org/x/text v0.13.0', 'golang.org/x/mod v0.1.0'), at);
    const f = servers({ 'golang.org/x/mod@v0.1.0': OLDREC() });
    expect(await run(repo, head, ['--lockfile', at])).toBe(0);
    expect(lookups(f)).toEqual([`${SUMDB}/golang.org/x/mod@v0.1.0`]);
    expect(log.mock.calls.join('\n')).toContain('1 lockfile entries added since main');
  });

  it('a base without go.sum fails closed unless --allow-missing-base-lockfile, which checks every entry', async () => {
    const { error, log } = quiet();
    const { repo, head } = repoWith(null, sum('golang.org/x/text v0.14.0', 'golang.org/x/mod v0.1.0'));
    const f = servers({ 'golang.org/x/text@v0.14.0': OLDREC(), 'golang.org/x/mod@v0.1.0': OLDREC() });
    expect(await run(repo, head)).toBe(1);
    expect(error.mock.calls.join('\n')).toContain('cannot read go.sum at main');
    expect(f).not.toHaveBeenCalled();
    expect(await run(repo, head, ['--allow-missing-base-lockfile'])).toBe(0);
    expect(lookups(f)).toHaveLength(2);
    expect(log.mock.calls.join('\n')).toContain('2 lockfile entries added since main');
  });

  it('fails on a malformed head go.sum and on a symlinked one', async () => {
    const { error } = quiet();
    const { repo, head } = repoWith(sum('golang.org/x/text v0.13.0'), 'garbage\n');
    expect(await run(repo, head)).toBe(1);
    expect(error.mock.calls.join('\n')).toContain('go.sum line 1');
    const linked = repoWith(sum('golang.org/x/text v0.13.0'), '').head;
    execFileSync('rm', [join(linked, 'go.sum')]);
    symlinkSync('/nonexistent', join(linked, 'go.sum'));
    error.mockClear();
    expect(await run(repo, linked)).toBe(1);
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
