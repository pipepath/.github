import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from '../../test-support/expect.ts';
import { checkAges, type Lookup } from '../src/core.ts';
import { main, pickReader } from '../src/main.ts';
import { canonicalTarball, lockEntries, npmLockfile, npmrcProblems } from '../src/npm.ts';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (...parts: string[]) => join(here, 'fixtures', ...parts);

const NPM = 'https://registry.npmjs.org';
const GH_SHA = 'f96530dd6a4a200044e030cda5bee459c47105f4';
const NOW = new Date('2026-10-13T12:00:00Z');
const reg = (name: string, version: string, extra: Record<string, unknown> = {}) => ({
  version,
  resolved: canonicalTarball(name, version),
  integrity: 'sha512-x',
  ...extra,
});
const LOCK = (packages: Record<string, unknown>, lockfileVersion = 3) =>
  JSON.stringify({ name: 'p', lockfileVersion, packages: { '': { name: 'p' }, ...packages } });

const times: Record<string, Record<string, string>> = {
  'left-pad': { '1.3.0': '2026-01-01T00:00:00Z' },
  'is-odd': { '3.0.1': '2026-06-01T00:00:00Z' },
  'fresh-pkg': { '2.0.0': '2026-08-01T00:00:00Z', '2.1.0': '2026-10-10T00:00:00Z' },
};
const lookup: Lookup = async (name) => ({
  time: times[name] ?? {},
  integrity: Object.fromEntries(Object.keys(times[name] ?? {}).map((v) => [v, 'sha512-x'])),
});

describe('package-lock.json entries', () => {
  it('reads registry packages, aliases and scoped names', () => {
    expect(
      lockEntries(
        LOCK({
          'node_modules/left-pad': reg('left-pad', '1.3.0'),
          'node_modules/@types/node': reg('@types/node', '24.0.0'),
          'node_modules/a/node_modules/alias': { ...reg('real', '2.0.0'), name: 'real' },
        }),
      ),
    ).toEqual([
      { name: 'left-pad', version: '1.3.0', integrity: 'sha512-x', tarball: `${NPM}/left-pad/-/left-pad-1.3.0.tgz` },
      { name: '@types/node', version: '24.0.0', integrity: 'sha512-x', tarball: `${NPM}/@types/node/-/node-24.0.0.tgz` },
      { name: 'real', version: '2.0.0', integrity: 'sha512-x', tarball: `${NPM}/real/-/real-2.0.0.tgz` },
    ]);
  });

  it('accepts lockfile v2 and rejects other versions, non-JSON and a missing packages map', () => {
    expect(lockEntries(LOCK({}, 2))).toEqual([]);
    expect(() => lockEntries(LOCK({}, 1))).toThrow('unsupported lockfileVersion 1');
    expect(() => lockEntries('{')).toThrow('not valid JSON');
    expect(() => lockEntries('[]')).toThrow('not a JSON object');
    expect(() => lockEntries('{"lockfileVersion":3}')).toThrow('no "packages" object');
    expect(() => lockEntries(LOCK({ 'node_modules/x': 5 }))).toThrow('is not an object');
    expect(() => lockEntries(LOCK({ 'node_modules/Bad Name': reg('x', '1.0.0') }))).toThrow(
      'invalid package name',
    );
  });

  it('keeps an entry with only an exact version, flagged as unpinned', () => {
    expect(lockEntries(LOCK({ 'node_modules/x': { version: '1.0.0' } }))).toEqual([
      { name: 'x', version: '1.0.0', unpinned: true },
    ]);
  });

  it('treats everything npm could install from elsewhere as non-registry', () => {
    const bad: Record<string, unknown> = {
      'node_modules/git': { version: '1.0.0', resolved: 'git+ssh://git@github.com/o/r.git#abc' },
      'node_modules/tarball': { version: '1.0.0', resolved: 'https://evil.test/x.tgz', integrity: 'sha512-x' },
      'node_modules/other': { version: '1.0.0', resolved: canonicalTarball('left-pad', '1.0.0'), integrity: 'sha512-x' },
      'node_modules/range': { version: '^1.0.0', resolved: canonicalTarball('range', '1.0.0'), integrity: 'sha512-x' },
      'node_modules/noint': { version: '1.0.0', resolved: canonicalTarball('noint', '1.0.0') },
      'node_modules/out': { resolved: '../outside', link: true },
      'node_modules/abs': { resolved: '/etc', link: true },
      '../outside': {},
      '/abs/path': {},
    };
    const entries = lockEntries(LOCK(bad));
    const names = entries.map((e) => e.name);
    expect(names).toEqual(['git', 'tarball', 'other', 'range', 'noint', 'out', 'abs', '../outside', '/abs/path']);
    expect(entries.every((e) => e.registry === false)).toBe(true);
  });

  it('does not trust inBundle: a bundled entry is age-checked like any other', () => {
    expect(lockEntries(LOCK({ 'node_modules/b': { version: '1.0.0', inBundle: true } }))).toEqual([
      { name: 'b', version: '1.0.0', unpinned: true },
    ]);
  });

  it('skips workspace folders and links that stay inside the repository', () => {
    expect(
      lockEntries(
        LOCK({
          'packages/a': { name: 'a', version: '1.0.0' },
          'node_modules/a': { resolved: 'packages/a', link: true },
        }),
      ),
    ).toEqual([]);
  });

  it('exempts a @pipepath/* tarball of GitHub Packages of that exact name and version only', () => {
    const gh = (name: string, version: string, sha = GH_SHA) => ({
      version,
      integrity: 'sha512-x',
      resolved: `https://npm.pkg.github.com/download/${name}/${version}/${sha}`,
    });
    const first = lockEntries(LOCK({ 'node_modules/@pipepath/ui': gh('@pipepath/ui', '1.0.0') }));
    expect(first).toEqual([
      {
        name: '@pipepath/ui',
        version: '1.0.0',
        integrity: 'sha512-x',
        tarball: `https://npm.pkg.github.com/download/@pipepath/ui/1.0.0/${GH_SHA}`,
        firstParty: true,
      },
    ]);
    for (const meta of [
      gh('@pipepath/other', '1.0.0'),
      { ...gh('@pipepath/ui', '1.0.1'), version: '1.0.0' },
      gh('@pipepath/ui', '1.0.0', 'not-a-sha'),
      reg('@pipepath/ui', '1.0.0'),
      { version: '1.0.0' },
      { version: '1.0.0', integrity: 'sha512-x', resolved: `https://evil.test/download/@pipepath/ui/1.0.0/${GH_SHA}` },
    ]) {
      const [entry] = lockEntries(LOCK({ 'node_modules/@pipepath/ui': meta }));
      expect(entry?.firstParty, JSON.stringify(meta)).toBeUndefined();
    }
    // The exemption needs the @pipepath scope: another name on the same host is age-checked.
    const [other] = lockEntries(LOCK({ 'node_modules/@evil/ui': gh('@evil/ui', '1.0.0') }));
    expect(other?.registry).toBe(false);
  });
});

describe('npm age check', () => {
  it('fails an entry published yesterday, even without a pinned integrity, and suggests a version', async () => {
    const entries = lockEntries(LOCK({ 'node_modules/fresh-pkg': reg('fresh-pkg', '2.1.0') }));
    const [problem] = await checkAges(entries, lookup, NOW);
    expect(problem?.published).toBe('2026-10-10T00:00:00Z');
    expect(problem?.suggestion).toBe('2.0.0');
    const unpinned = lockEntries(LOCK({ 'node_modules/fresh-pkg': { version: '2.1.0' } }));
    expect((await checkAges(unpinned, lookup, NOW))[0]?.published).toBe('2026-10-10T00:00:00Z');
  });

  it('does not require an integrity for an unpinned entry, but does for a pinned one', async () => {
    const unpinned = lockEntries(LOCK({ 'node_modules/left-pad': { version: '1.3.0' } }));
    expect(await checkAges(unpinned, lookup, NOW)).toEqual([]);
    const wrong = lockEntries(LOCK({ 'node_modules/left-pad': reg('left-pad', '1.3.0', { integrity: 'sha512-EVIL' }) }));
    expect((await checkAges(wrong, lookup, NOW))[0]?.reason).toContain('integrity sha512-EVIL differs');
  });

  it('never asks the registry about a first-party entry', async () => {
    const spy = vi.fn(lookup);
    const entries = lockEntries(
      LOCK({
        'node_modules/@pipepath/ui': {
          version: '1.0.0',
          integrity: 'sha512-x',
          resolved: `https://npm.pkg.github.com/download/@pipepath/ui/1.0.0/${GH_SHA}`,
        },
      }),
    );
    expect(await checkAges(entries, spy, NOW)).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('.npmrc of an npm head', () => {
  it('allows the public registry and the listed settings', () => {
    expect(npmrcProblems(`# c\nregistry=${NPM}/\nsave-exact=true\nfund = false\n`)).toEqual([]);
    expect(npmrcProblems('')).toEqual([]);
  });

  it.each([
    'registry=https://evil.test/',
    '@pipepath:registry=https://evil.test/',
    '//npm.pkg.github.com/:_authToken=abc',
    'package-lock=false',
    'userconfig=./evil',
    'globalconfig=./evil',
    '[section]',
    'registry="https://evil.test"',
    'registry=${EVIL}',
    'script-shell=/bin/sh',
  ])('rejects %s', (line) => {
    expect(npmrcProblems(`${line}\n`)).toHaveLength(1);
  });

  it.each([
    '@pipepath:registry=https://npm.pkg.github.com',
    '@pipepath:registry=https://npm.pkg.github.com/',
    '//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}',
    '//npm.pkg.github.com/:_authToken=${_TOKEN_2}',
    'min-release-age=14',
    'min-release-age = 7',
    'min-release-age-exclude[]=@pipepath/*',
    'min-release-age-exclude[]=left-pad',
    'min-release-age-exclude[]=@scope/name',
    'strict-allow-scripts=true',
    'strict-allow-scripts=false',
  ])('allows %s', (line) => {
    expect(npmrcProblems(`${line}\n`)).toEqual([]);
  });

  it.each([
    '@other:registry=https://npm.pkg.github.com',
    '@pipepath:registry=https://npm.pkg.github.com.evil.test',
    '@pipepath:registry=http://npm.pkg.github.com',
    '@pipepath:registry=${REGISTRY}',
    '//npm.pkg.github.com/:_authToken=ghp_literal',
    '//npm.pkg.github.com/:_authToken=${lower}',
    '//npm.pkg.github.com/:_authToken=${A}${B}',
    '//npm.pkg.github.com/:_authToken=x${A}',
    '//npm.pkg.github.com/:registry=https://evil.test/',
    '//evil.test/:_authToken=${NODE_AUTH_TOKEN}',
    '//npm.pkg.github.com/:_authToken="${NODE_AUTH_TOKEN}"',
    'min-release-age=abc',
    'min-release-age=',
    'min-release-age=${AGE}',
    'min-release-age-exclude[]=',
    'min-release-age-exclude[]=@pipepath/*/x',
    'min-release-age-exclude[]=${PKG}',
    'min-release-age-exclude[]="@pipepath/*"',
    'min-release-age-exclude=@pipepath/*',
    'strict-allow-scripts=maybe',
    'strict-allow-scripts[]=true',
  ])('still rejects %s', (line) => {
    expect(npmrcProblems(`${line}\n`)).toHaveLength(1);
  });
});

describe('npmLockfile.configProblems', () => {
  it('accepts the .npmrc of an npm repo that publishes to GitHub Packages', () => {
    const head = mkdtempSync(join(tmpdir(), 'dep-age-npmrc-'));
    writeFileSync(
      join(head, '.npmrc'),
      [
        'save-exact=true',
        'engine-strict=true',
        'min-release-age=14',
        '# First-party packages (published to GitHub Packages) skip the age gate; everything else keeps it.',
        'min-release-age-exclude[]=@pipepath/*',
        '@pipepath:registry=https://npm.pkg.github.com',
        '//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}',
        'strict-allow-scripts=true',
        '',
      ].join('\n'),
    );
    expect(npmLockfile.configProblems(head)).toEqual([]);
    writeFileSync(join(head, '.npmrc'), 'min-release-age=14\npackage-lock=false\n');
    expect(npmLockfile.configProblems(head)).toHaveLength(1);
    rmSync(head, { recursive: true, force: true });
  });
});

/** A git repository holding the fixture `dir/base` at HEAD; returns it and the path of `dir/head`. */
function fixtureRepo(dir: string): { repo: string; head: string } {
  const repo = mkdtempSync(join(tmpdir(), 'dep-age-npm-'));
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo });
  git('init', '-q', '-b', 'main');
  cpSync(fixture(dir, 'base'), repo, { recursive: true });
  git('add', '.');
  git('commit', '-q', '-m', 'base', '--no-gpg-sign');
  const head = mkdtempSync(join(tmpdir(), 'dep-age-npm-head-'));
  cpSync(fixture(dir, 'head'), head, { recursive: true });
  return { repo, head };
}


for (const kind of ['npm', 'pnpm'] as const) {
  describe(`${kind} fixtures, end to end`, () => {
    const quiet = () => ({
      error: vi.spyOn(console, 'error').mockImplementation(() => undefined),
      log: vi.spyOn(console, 'log').mockImplementation(() => undefined),
    });
    const withIs: Lookup = async (name) =>
      name === 'is-odd' || name === 'fresh-pkg' || name === 'left-pad' ? lookup(name) : { time: {}, integrity: {} };

    it('fails with the young package named and the first-party bump left alone', async () => {
      const { error } = quiet();
      const { repo, head } = fixtureRepo(kind);
      expect(await main(['--base', 'main', '--head-dir', head], repo, withIs, NOW)).toBe(1);
      const errors = error.mock.calls.join('\n');
      expect(errors).toContain(
        'dependency-age: fresh-pkg@2.1.0 published 2026-10-10T00:00:00Z, less than 14 days ago; pin or override to fresh-pkg@2.0.0',
      );
      expect(errors).not.toContain('is-odd');
      expect(errors).not.toContain('@pipepath/ui');
    });

    it('passes and prints the success line once the young package is gone', async () => {
      const { log } = quiet();
      const { repo, head } = fixtureRepo(kind);
      const file = kind === 'npm' ? 'package-lock.json' : 'pnpm-lock.yaml';
      const text = execFileSync('cat', [join(head, file)], { encoding: 'utf8' });
      const stripped =
        kind === 'npm'
          ? JSON.stringify(
              (() => {
                const lock = JSON.parse(text) as { packages: Record<string, unknown> };
                delete lock.packages['node_modules/fresh-pkg'];
                return lock;
              })(),
              null,
              2,
            )
          : text.replace(/  fresh-pkg@2\.1\.0:\n    resolution: \{[^\n]*\n\n/, '').replace(/  fresh-pkg@2\.1\.0: \{\}\n\n/, '');
      writeFileSync(join(head, file), `${stripped}\n`);
      expect(await main(['--base', 'main', '--head-dir', head], repo, withIs, NOW)).toBe(0);
      const line = log.mock.calls.join('\n');
      expect(line).toMatch(/^dependency-age: \d+ lockfile entries added since main, all at least 14 days old\.$/);
      expect(line).toContain('2 lockfile entries added since main');
    });
  });
}

describe('lockfile detection', () => {
  const dirWith = (...files: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'dep-age-pick-'));
    for (const file of files) writeFileSync(join(dir, file), '');
    return dir;
  };

  it('picks the only lockfile at the root', () => {
    expect(pickReader(dirWith('pnpm-lock.yaml'), undefined).file).toBe('pnpm-lock.yaml');
    expect(pickReader(dirWith('package-lock.json'), undefined).file).toBe('package-lock.json');
    expect(pickReader(dirWith('package-lock.json'), '').file).toBe('package-lock.json');
  });

  it('fails closed without a lockfile, with two of them, or with an unknown name', () => {
    expect(() => pickReader(dirWith(), undefined)).toThrow('the head has no lockfile');
    expect(() => pickReader(dirWith('pnpm-lock.yaml', 'package-lock.json'), undefined)).toThrow(
      'more than one lockfile',
    );
    expect(() => pickReader(dirWith('pnpm-lock.yaml'), 'yarn.lock')).toThrow('unsupported lockfile');
  });

  it('honors an explicit lockfile name even when both exist', () => {
    const dir = dirWith('pnpm-lock.yaml', 'package-lock.json');
    expect(pickReader(dir, 'package-lock.json').file).toBe('package-lock.json');
  });

  it('counts a symlinked lockfile as present, so the gate refuses it later', () => {
    const dir = dirWith();
    symlinkSync('/nonexistent', join(dir, 'package-lock.json'));
    expect(pickReader(dir, undefined).file).toBe('package-lock.json');
  });
});

describe('main with npm lockfiles', () => {
  const quiet = () => ({
    error: vi.spyOn(console, 'error').mockImplementation(() => undefined),
    log: vi.spyOn(console, 'log').mockImplementation(() => undefined),
  });

  it('fails without a lockfile in the head, and on a symlinked .npmrc-style config problem first', async () => {
    const { error } = quiet();
    const { repo } = fixtureRepo('npm');
    const empty = mkdtempSync(join(tmpdir(), 'dep-age-empty-'));
    expect(await main(['--base', 'main', '--head-dir', empty], repo, lookup, NOW)).toBe(1);
    expect(error.mock.calls.join('\n')).toContain('the head has no lockfile');
    const { head } = fixtureRepo('npm');
    writeFileSync(join(head, '.npmrc'), 'registry=https://evil.test/\n');
    error.mockClear();
    expect(await main(['--base', 'main', '--head-dir', head], repo, lookup, NOW)).toBe(1);
    expect(error.mock.calls.join('\n')).toContain('.npmrc sets registry=https://evil.test/');
  });

  it('switching package manager needs --allow-missing-base-lockfile, and then checks every entry', async () => {
    const { error } = quiet();
    const { repo } = fixtureRepo('pnpm'); // base has pnpm-lock.yaml only
    const head = fixtureRepo('npm').head; // head has package-lock.json only
    expect(await main(['--base', 'main', '--head-dir', head], repo, lookup, NOW)).toBe(1);
    expect(error.mock.calls.join('\n')).toContain('cannot read package-lock.json at main');
    error.mockClear();
    const everything: Lookup = async (name) =>
      name === 'fresh-pkg' ? lookup(name) : { time: { '1.3.0': '2026-01-01T00:00:00Z', '3.0.1': '2026-01-01T00:00:00Z' }, integrity: { '1.3.0': 'sha512-x', '3.0.1': 'sha512-x' } };
    expect(
      await main(['--base', 'main', '--head-dir', head, '--allow-missing-base-lockfile'], repo, everything, NOW),
    ).toBe(1);
    // left-pad is in the head and was not in the base lockfile of the other manager: it is checked, and old.
    expect(error.mock.calls.join('\n')).toContain('fresh-pkg@2.1.0 published');
    expect(error.mock.calls.join('\n')).not.toContain('left-pad');
    rmSync(repo, { recursive: true, force: true });
  });

  it('keeps the pnpm packageManager check away from npm repositories', async () => {
    quiet();
    const { repo, head } = fixtureRepo('npm');
    // The npm head has no packageManager at all and still passes the configuration checks.
    mkdirSync(join(head, 'x'), { recursive: true });
    const withoutYoung: Lookup = async (name) => ({
      time: { [name === 'is-odd' ? '3.0.1' : '2.1.0']: '2026-01-01T00:00:00Z' },
      integrity: { [name === 'is-odd' ? '3.0.1' : '2.1.0']: 'sha512-x' },
    });
    expect(await main(['--base', 'main', '--head-dir', head], repo, withoutYoung, NOW)).toBe(0);
  });
});
