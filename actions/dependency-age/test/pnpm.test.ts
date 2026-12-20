import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from '../../test-support/expect.ts';
import {
  addedEntries,
  checkAges,
  readHeadFile,
  registryLookup,
  suggest,
  type Lookup,
} from '../src/core.ts';
import { main } from '../src/main.ts';
import {
  lockEntries,
  registryConfigProblems,
  workspaceNames,
} from '../src/pnpm.ts';

const NPM = 'https://registry.npmjs.org';
const RES = (name: string, version: string, integrity = 'sha512-x') =>
  `{integrity: ${integrity}, tarball: ${NPM}/${name}/-/${name.split('/').pop()}-${version}.tgz}`;
const LOCK = (entries: string[], resolution = '{integrity: sha512-x}', extra = '') =>
  `lockfileVersion: '9.0'\n\nimporters:\n  .: {}\n\npackages:\n${entries.map((e) => `  '${e}':\n    resolution: ${resolution}\n`).join('')}${extra}`;
const NOW = new Date('2026-10-13T12:00:00Z');
const times: Record<string, Record<string, string>> = {
  react: {
    '19.2.0': '2026-06-01T00:00:00Z',
    '19.3.0': '2026-09-09T00:00:00Z',
    '19.3.1': '2026-10-10T00:00:00Z',
  },
  '@types/react': { '19.3.0': '2026-09-09T00:00:00Z' },
};
/** Every version the registry knows has the integrity `sha512-x`, the default of LOCK. */
const lookup: Lookup = async (name) => ({
  time: times[name] ?? {},
  integrity: Object.fromEntries(Object.keys(times[name] ?? {}).map((v) => [v, 'sha512-x'])),
});

describe('lockEntries', () => {
  it('reads registry packages with their integrity, dropping peer suffixes', () => {
    expect(
      lockEntries(LOCK(['react@19.3.0', '@types/react@19.3.0', 'react@19.3.0(react-dom@19.3.0)'])),
    ).toEqual([
      { name: 'react', version: '19.3.0', integrity: 'sha512-x' },
      { name: '@types/react', version: '19.3.0', integrity: 'sha512-x' },
    ]);
    expect(lockEntries('lockfileVersion: 9.0\n')).toEqual([]);
  });

  it('accepts the canonical registry tarball and keeps it in the entry', () => {
    expect(lockEntries(LOCK(['@types/react@19.3.0'], RES('@types/react', '19.3.0')))).toEqual([
      {
        name: '@types/react',
        version: '19.3.0',
        integrity: 'sha512-x',
        tarball: `${NPM}/@types/react/-/react-19.3.0.tgz`,
      },
    ]);
  });

  it('accepts prereleases with hyphens and build metadata', () => {
    const names = lockEntries(LOCK(['a@1.0.0-rc-1', 'b@1.0.0-rc.1+build.5', 'c@1.0.0+b'])).map(
      (e) => e.registry,
    );
    expect(names).toEqual([undefined, undefined, undefined]);
  });

  it('reads every document of a multi-document lockfile', () => {
    const lock = `---\n${LOCK(['pnpm@12.11.2'])}---\n${LOCK(['react@19.3.0'])}`;
    expect(lockEntries(lock).map((e) => e.name)).toEqual(['pnpm', 'react']);
  });

  it('resolves the real name and version of an alias key', () => {
    expect(lockEntries(LOCK(['alias@npm:real@1.0.0', 'a2@npm:@s/real@2.0.0-rc.1']))).toEqual([
      { name: 'real', version: '1.0.0', integrity: 'sha512-x' },
      { name: '@s/real', version: '2.0.0-rc.1', integrity: 'sha512-x' },
    ]);
  });

  it('keeps non-registry resolutions (tarball, git, file) so the gate can reject them', () => {
    const entries = lockEntries(
      LOCK([
        'tarball@https://x/y.tgz',
        '@s/git@git+ssh://git@github.com/o/r.git#abc',
        'f@file:../f.tgz',
      ]),
    );
    expect(entries.map((e) => [e.name, e.version, e.registry])).toEqual([
      ['tarball', 'https://x/y.tgz', false],
      ['@s/git', 'git+ssh://git@github.com/o/r.git#abc', false],
      ['f', 'file:../f.tgz', false],
    ]);
  });

  describe('classifies by resolution, not by key', () => {
    const bad: Array<[string, string]> = [
      ['tarball on another host', `{integrity: sha512-x, tarball: https://evil.test/x.tgz}`],
      ['tarball without integrity', `{tarball: ${NPM}/left-pad/-/left-pad-1.3.0.tgz}`],
      ['git', '{type: git, repo: https://github.com/o/r.git, commit: abc}'],
      ['directory', '{directory: ../evil, type: directory}'],
      ['unknown type', '{integrity: sha512-x, type: custom}'],
      ['extra field', '{integrity: sha512-x, foo: bar}'],
      ['empty', '{}'],
      [
        'http tarball',
        `{integrity: sha512-x, tarball: http://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz}`,
      ],
      [
        'port in the tarball host',
        `{integrity: sha512-x, tarball: 'https://registry.npmjs.org:443/left-pad/-/left-pad-1.3.0.tgz'}`,
      ],
      [
        'same host, another package (case 03/04)',
        `{integrity: sha512-x, tarball: ${NPM}/fresh/-/fresh-9.9.9.tgz}`,
      ],
      [
        'same host, another version',
        `{integrity: sha512-x, tarball: ${NPM}/left-pad/-/left-pad-9.9.9.tgz}`,
      ],
    ];
    it.each(bad)('%s is non-registry', (_label, shape) => {
      expect(lockEntries(LOCK(['left-pad@1.3.0'], shape))).toEqual([
        expect.objectContaining({ name: 'left-pad', version: '1.3.0', registry: false }),
      ]);
    });

    it('treats an entry with its own name or version field as non-registry (cases 05, 35)', () => {
      for (const extra of ['    version: 9.9.9\n', '    name: fresh\n']) {
        const lock = `lockfileVersion: '9.0'\npackages:\n  old@1.0.0:\n    resolution: {integrity: sha512-x}\n${extra}`;
        expect(lockEntries(lock)[0]?.registry).toBe(false);
      }
    });

    it('keeps both entries when a later document changes the resolution of a key', () => {
      const lock = `${LOCK(['x@1.0.0'], '{directory: ../e, type: directory}')}---\n${LOCK(['x@1.0.0'])}`;
      expect(lockEntries(lock).map((e) => e.registry)).toEqual([false, undefined]);
    });

    it('counts a changed integrity or tarball under an unchanged key as an added entry', () => {
      const base = lockEntries(LOCK(['left-pad@1.3.0']));
      expect(
        addedEntries(base, lockEntries(LOCK(['left-pad@1.3.0'], '{integrity: sha512-y}'))),
      ).toHaveLength(1);
      expect(
        addedEntries(
          base,
          lockEntries(
            LOCK(['left-pad@1.3.0'], '{integrity: sha512-x, tarball: https://evil.test/x.tgz}'),
          ),
        ),
      ).toHaveLength(1);
      expect(addedEntries(base, lockEntries(LOCK(['left-pad@1.3.0'])))).toEqual([]);
    });
  });

  describe('rejects YAML the gate and pnpm could read differently', () => {
    const fails: Array<[string, string]> = [
      [
        'merge key at packages level (case 18)',
        `lockfileVersion: '9.0'\npackages:\n  old@1.0.0:\n    resolution: {integrity: sha512-x}\n  <<: {fresh@1.0.0: {resolution: {integrity: sha512-x}}}\n`,
      ],
      [
        'merge key through an anchor (case 19)',
        `x-hidden: &h\n  fresh@1.0.0:\n    resolution: {integrity: sha512-x}\npackages:\n  <<: *h\n`,
      ],
      [
        'merge key inside an entry (case 20)',
        `packages:\n  old@1.0.0:\n    <<: {resolution: {type: git, repo: https://x/r.git, commit: a}}\n`,
      ],
      [
        'alias of a resolution (case 17)',
        `packages:\n  a@1.0.0:\n    resolution: &r {integrity: sha512-x}\n  old@1.0.0:\n    resolution: *r\n`,
      ],
      ['anchor without alias', `packages:\n  a@1.0.0: &a\n    resolution: {integrity: sha512-x}\n`],
      [
        'YAML 1.1 directive plus merge (case 31)',
        `%YAML 1.1\n---\npackages:\n  <<: {fresh@1.0.0: {resolution: {integrity: sha512-x}}}\n`,
      ],
      [
        'duplicate key (cases 15, 16)',
        `packages:\n  old@1.0.0:\n    resolution: {integrity: sha512-x}\n  old@1.0.0:\n    resolution: {type: git, repo: https://x/r.git, commit: a}\n`,
      ],
      [
        'syntax error (case 33)',
        `packages:\n  fresh@1.0.0: {resolution: {integrity: sha512-x}\n  : : :\n`,
      ],
      ['packages as a list (case 32)', `packages: [fresh@1.0.0]\n`],
      ['packages as a string', `packages: fresh@1.0.0\n`],
      [
        'key without a version (case 29)',
        `packages:\n  fresh:\n    resolution: {integrity: sha512-x}\n`,
      ],
      ['an alias with no anchor of its own', `a: &r 1\nb: *r\n`],
      [
        'explicit !!merge key (M2-M9)',
        `packages:\n  ? !!merge\n  : {fresh@1.0.0: {resolution: {integrity: sha512-x}}}\n`,
      ],
      [
        'explicit tag on a value',
        `packages:\n  a@1.0.0: !!map\n    resolution: {integrity: sha512-x}\n`,
      ],
      [
        'explicit tag on a scalar',
        `packages:\n  a@1.0.0:\n    resolution: {integrity: !!str sha512-x}\n`,
      ],
      [
        'link: leaving the repository (case 37)',
        `importers:\n  .:\n    dependencies:\n      evil:\n        specifier: link:../../evil\n        version: link:../../evil\npackages: {}\n`,
      ],
      [
        'link: leaving the repository from a nested importer',
        `importers:\n  site:\n    devDependencies:\n      evil:\n        specifier: link:../../x\n        version: link:../../x\n`,
      ],
      [
        'link: with an absolute path',
        `importers:\n  .:\n    dependencies:\n      evil:\n        version: link:/etc\n`,
      ],
      ['importers that is not a map', `importers: [a]\n`],
      ['snapshots that is not a map', `snapshots: [a]\n`],
      [
        'snapshots-only entry (case 14)',
        `packages:\n  old@1.0.0:\n    resolution: {integrity: sha512-x}\nsnapshots:\n  old@1.0.0: {}\n  fresh@1.0.0: {}\n`,
      ],
    ];
    it.each(fails)('%s', (_label, lock) => {
      expect(() => lockEntries(lock)).toThrow();
    });

    it('accepts link: dependencies that stay inside the repository', () => {
      const lock = `importers:\n  site:\n    dependencies:\n      '@pipepath/css':\n        specifier: 1.0.0\n        version: link:../packages/css\n`;
      expect(lockEntries(lock)).toEqual([]);
    });

    it('accepts snapshots that match a package, with peer suffixes', () => {
      const lock = `packages:\n  old@1.0.0:\n    resolution: {integrity: sha512-x}\nsnapshots:\n  old@1.0.0(react@19.0.0): {}\n`;
      expect(lockEntries(lock)).toHaveLength(1);
    });
  });

  describe('workspace exemption', () => {
    const dir = '{directory: packages/css, type: directory}';
    const workspace = new Map([['@pipepath/css', 'packages/css']]);

    it('exempts only a directory resolution inside the package own directory', () => {
      expect(lockEntries(LOCK(['@pipepath/css@file:packages/css'], dir), { workspace })).toEqual(
        [],
      );
      expect(lockEntries(LOCK(['@pipepath/css@file:packages/css'], dir))).toHaveLength(1);
      expect(
        lockEntries(LOCK(['@pipepath/evil@file:packages/css'], dir), { workspace }),
      ).toHaveLength(1);
      for (const outside of ['vendor/evil', '../../outside']) {
        const shape = `{directory: ${outside}, type: directory}`;
        expect(lockEntries(LOCK(['@pipepath/css@file:x'], shape), { workspace })).toHaveLength(1);
      }
    });

    const GH = (name: string, version: string, sha = 'f96530dd6a4a200044e030cda5bee459c47105f4') =>
      `{integrity: sha512-x, tarball: https://npm.pkg.github.com/download/${name}/${version}/${sha}}`;

    it('marks a @pipepath/* entry from GitHub Packages as first party', () => {
      expect(
        lockEntries(LOCK(['@pipepath/css@1.0.0'], GH('@pipepath/css', '1.0.0')), { workspace }),
      ).toEqual([
        {
          name: '@pipepath/css',
          version: '1.0.0',
          integrity: 'sha512-x',
          tarball:
            'https://npm.pkg.github.com/download/@pipepath/css/1.0.0/f96530dd6a4a200044e030cda5bee459c47105f4',
          firstParty: true,
        },
      ]);
    });

    it('rejects a @pipepath/* entry that does not resolve from GitHub Packages', () => {
      for (const resolution of [
        '{integrity: sha512-x}',
        RES('@pipepath/css', '1.0.0'),
        GH('@pipepath/other', '1.0.0'),
        GH('@pipepath/css', '1.0.1'),
        GH('@pipepath/css', '1.0.0', 'not-a-sha'),
        '{integrity: sha512-x, tarball: https://evil.test/download/@pipepath/css/1.0.0/f96530dd6a4a200044e030cda5bee459c47105f4}',
      ]) {
        const [entry] = lockEntries(LOCK(['@pipepath/css@1.0.0'], resolution), { workspace });
        expect(entry?.registry, resolution).toBe(false);
        expect(entry?.firstParty).toBeUndefined();
      }
    });
  });
});

describe('checkAges', () => {
  const published = (name: string, entryAge: 'yesterday' | 'old') => {
    const date = entryAge === 'yesterday' ? '2026-10-12T12:00:00Z' : '2026-01-01T00:00:00Z';
    return { time: { '1.0.0': date }, integrity: { '1.0.0': 'sha512-x' }, name };
  };

  it('exempts a @pipepath/* entry from GitHub Packages even when it was published yesterday', async () => {
    const asked: string[] = [];
    const spy: Lookup = async (name) => {
      asked.push(name);
      return published(name, 'yesterday');
    };
    const [entry] = lockEntries(
      LOCK(
        ['@pipepath/x@1.0.0'],
        '{integrity: sha512-x, tarball: https://npm.pkg.github.com/download/@pipepath/x/1.0.0/f96530dd6a4a200044e030cda5bee459c47105f4}',
      ),
    );
    expect(entry).toBeDefined();
    expect(await checkAges(entry ? [entry] : [], spy, NOW)).toEqual([]);
    expect(asked).toEqual([]);
  });

  it('fails the same @pipepath/* entry when it resolves from registry.npmjs.org', async () => {
    const [entry] = lockEntries(LOCK(['@pipepath/x@1.0.0'], RES('@pipepath/x', '1.0.0')));
    expect(entry).toBeDefined();
    const [problem] = await checkAges(entry ? [entry] : [], async (n) => published(n, 'old'), NOW);
    expect(problem?.reason).toContain('is not a plain registry resolution');
  });

  it('still fails a third-party entry published yesterday', async () => {
    const [problem] = await checkAges(
      [{ name: 'third', version: '1.0.0', integrity: 'sha512-x' }],
      async (n) => published(n, 'yesterday'),
      NOW,
    );
    expect(problem?.published).toBe('2026-10-12T12:00:00Z');
    expect(problem?.reason).toBeUndefined();
  });

  const react = (version: string) => ({ name: 'react', version, integrity: 'sha512-x' });

  it('passes versions at least 14 days old', async () => {
    expect(await checkAges([react('19.3.0')], lookup, NOW)).toEqual([]);
  });

  it('flags a younger version and suggests the newest old-enough one of the same major', async () => {
    expect(await checkAges([react('19.3.1')], lookup, NOW)).toEqual([
      { entry: react('19.3.1'), published: '2026-10-10T00:00:00Z', suggestion: '19.3.0' },
    ]);
  });

  it('flags a version the registry does not know', async () => {
    const entry = { name: 'ghost', version: '1.0.0', integrity: 'sha512-x' };
    const [problem] = await checkAges([entry], lookup, NOW);
    expect(problem?.reason).toBe('is absent from the registry: it has no version 1.0.0 of ghost');
  });

  it('flags an invalid publish date', async () => {
    const odd: Lookup = async () => ({
      time: { '1.0.0': 'yesterday' },
      integrity: { '1.0.0': 'sha512-x' },
    });
    const [problem] = await checkAges(
      [{ name: 'p', version: '1.0.0', integrity: 'sha512-x' }],
      odd,
      NOW,
    );
    expect(problem?.reason).toContain('invalid publish date "yesterday"');
  });

  it('fails when the lockfile integrity is not the one the registry published', async () => {
    const [problem] = await checkAges(
      [{ ...react('19.3.0'), integrity: 'sha512-EVIL' }],
      lookup,
      NOW,
    );
    expect(problem?.reason).toContain(
      'integrity sha512-EVIL differs from the registry integrity sha512-x',
    );
    const none: Lookup = async () => ({ time: times['react'] ?? {}, integrity: {} });
    const [missing] = await checkAges([react('19.3.0')], none, NOW);
    expect(missing?.reason).toContain('the registry has no integrity');
  });

  it('rejects a non-registry resolution without asking the registry', async () => {
    const spy = vi.fn(lookup);
    const entry = {
      name: 'tarball',
      version: 'https://x/y.tgz',
      registry: false as const,
      resolution: '{"tarball":"https://x/y.tgz"}',
    };
    const [problem] = await checkAges([entry], spy, NOW);
    expect(problem?.reason).toContain('is not a plain registry resolution');
    expect(spy).not.toHaveBeenCalled();
  });

  it('asks the registry once per package', async () => {
    const spy = vi.fn(lookup);
    await checkAges([react('19.2.0'), react('19.3.0')], spy, NOW);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('never suggests another major, a newer version or a pre-release', () => {
    const cutoff = NOW.getTime() - 14 * 86_400_000;
    expect(
      suggest(
        { '18.3.1': '2025-01-01T00:00:00Z', '19.4.0-rc.1': '2026-01-01T00:00:00Z' },
        '19.3.1',
        cutoff,
      ),
    ).toBeNull();
  });
});

/** The environment document pnpm 12 writes first in the lockfile for `packageManager: pnpm@<v>`. */
const ENV = (version = '12.8.2', specifier = version, pkg = `pnpm@${version}`) =>
  `---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    configDependencies: {}\n    packageManagerDependencies:\n      pnpm:\n        specifier: ${specifier}\n        version: ${version}\n\npackages:\n\n  ${pkg}:\n    resolution: {integrity: sha512-x}\n\nsnapshots:\n\n  ${pkg}: {}\n---\n`;
/** Prefixes the environment document, unless the lockfile already starts with a document marker. */
const withEnv = (lock: string) => (lock.startsWith('---') ? lock : `${ENV()}${lock}`);
/** A root package.json pinning pnpm 12.8.2, the version of `ENV()`. */
const PACKAGE_JSON = (fields: Record<string, unknown> = {}) =>
  `${JSON.stringify({ name: 'probe', private: true, packageManager: 'pnpm@12.8.2', ...fields }, null, 2)}\n`;

/**
 * A git repository whose HEAD lockfile is `before` and whose working tree has `after`. Both get
 * the environment document of `ENV()` and the directory gets `PACKAGE_JSON()`, as pnpm 12 writes
 * them, unless the lockfile starts with `---` or `files` has its own package.json.
 */
function repo(before: string, after: string, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'dep-age-'));
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd: dir,
      encoding: 'utf8',
    });
  git('init', '-q', '-b', 'main');
  for (const [file, content] of Object.entries({ 'package.json': PACKAGE_JSON(), ...files })) {
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
  writeFileSync(join(dir, 'pnpm-lock.yaml'), withEnv(before));
  git('add', '.');
  git('commit', '-q', '-m', 'base', '--no-gpg-sign');
  writeFileSync(join(dir, 'pnpm-lock.yaml'), withEnv(after));
  return dir;
}

describe('main', () => {
  const quiet = () => ({
    error: vi.spyOn(console, 'error').mockImplementation(() => undefined),
    log: vi.spyOn(console, 'log').mockImplementation(() => undefined),
  });

  it('passes when every added entry is old enough', async () => {
    const { log } = quiet();
    expect(
      await main(
        ['--base', 'main'],
        repo(LOCK(['react@19.2.0']), LOCK(['react@19.2.0', 'react@19.3.0'])),
        lookup,
        NOW,
      ),
    ).toBe(0);
    expect(log.mock.calls.join('\n')).toContain(
      '1 lockfile entries added since main, all at least 14 days old',
    );
  });

  it('fails naming the young entry and the version to pin instead', async () => {
    const { error } = quiet();
    expect(
      await main(['--base', 'main'], repo(LOCK([]), LOCK(['react@19.3.1'])), lookup, NOW),
    ).toBe(1);
    expect(error.mock.calls.join('\n')).toContain(
      'dependency-age: react@19.3.1 published 2026-10-10T00:00:00Z, less than 14 days ago; pin or override to react@19.3.0',
    );
  });

  it('reports an unknown version without a pin hint', async () => {
    const { error } = quiet();
    expect(await main(['--base', 'main'], repo(LOCK([]), LOCK(['ghost@1.0.0'])), lookup, NOW)).toBe(
      1,
    );
    expect(error.mock.calls.join('\n')).toContain(
      'ghost@1.0.0 is absent from the registry: it has no version 1.0.0 of ghost',
    );
  });

  it('fails naming a non-registry dependency', async () => {
    const { error } = quiet();
    expect(
      await main(
        ['--base', 'main'],
        repo(LOCK([]), LOCK(['tarball@https://x/y.tgz'])),
        lookup,
        NOW,
      ),
    ).toBe(1);
    expect(error.mock.calls.join('\n')).toContain(
      'dependency-age: tarball@https://x/y.tgz is not a plain registry resolution',
    );
  });

  it('fails a changed integrity under an unchanged key, with the real bytes compared to the registry', async () => {
    const { error } = quiet();
    const dir = repo(LOCK(['react@19.2.0']), LOCK(['react@19.2.0'], '{integrity: sha512-EVIL}'));
    expect(await main(['--base', 'main'], dir, lookup, NOW)).toBe(1);
    expect(error.mock.calls.join('\n')).toContain('react@19.2.0 integrity sha512-EVIL differs');
  });

  it('fails a YAML merge key that pnpm would apply and the gate would not see (case 18)', async () => {
    const { error } = quiet();
    const head = `lockfileVersion: '9.0'\npackages:\n  react@19.2.0:\n    resolution: {integrity: sha512-x}\n  <<: {fresh@1.0.0: {resolution: {integrity: sha512-x}}}\n`;
    expect(await main(['--base', 'main'], repo(LOCK(['react@19.2.0']), head), lookup, NOW)).toBe(1);
    expect(error.mock.calls.join('\n')).toMatch(/merge key|alias|anchor/);
  });

  it('fails when the base lockfile cannot be parsed the same way', async () => {
    quiet();
    const base = `packages:\n  <<: {a@1.0.0: {resolution: {integrity: sha512-x}}}\n`;
    expect(await main(['--base', 'main'], repo(base, LOCK([])), lookup, NOW)).toBe(1);
  });

  it('explains a missing base lockfile instead of showing git output', async () => {
    const { error } = quiet();
    const dir = repo(LOCK([]), LOCK([]));
    execFileSync('git', ['rm', '-q', '--cached', 'pnpm-lock.yaml'], { cwd: dir });
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'x', '--no-gpg-sign'],
      { cwd: dir },
    );
    expect(await main(['--base', 'HEAD~1'], dir, lookup, NOW)).toBe(0);
    expect(await main(['--base', 'HEAD'], dir, lookup, NOW)).toBe(1);
    expect(error.mock.calls.join('\n')).toContain(
      'dependency-age: cannot read pnpm-lock.yaml at HEAD (is the ref fetched and does it contain a lockfile?)',
    );
  });

  it('with --allow-missing-base-lockfile checks every head entry when the base has no lockfile', async () => {
    const { error } = quiet();
    const flag = '--allow-missing-base-lockfile';
    // With no base lockfile the environment document (pnpm itself) counts as added too.
    const withPnpm: Lookup = async (name) =>
      name === 'pnpm'
        ? { time: { '12.8.2': '2026-01-01T00:00:00Z' }, integrity: { '12.8.2': 'sha512-x' } }
        : lookup(name);
    const young = repo(LOCK([]), LOCK(['react@19.3.1']));
    execFileSync('git', ['rm', '-q', '--cached', 'pnpm-lock.yaml'], { cwd: young });
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'x', '--no-gpg-sign'],
      { cwd: young },
    );
    // The base is HEAD, which has no lockfile: the young entry is found, the old one passes.
    expect(await main(['--base', 'HEAD', flag], young, withPnpm, NOW)).toBe(1);
    expect(error.mock.calls.join('\n')).toContain('react@19.3.1 published');
    const old = repo(LOCK([]), LOCK(['react@19.2.0']));
    execFileSync('git', ['rm', '-q', '--cached', 'pnpm-lock.yaml'], { cwd: old });
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'x', '--no-gpg-sign'],
      { cwd: old },
    );
    error.mockClear();
    expect(
      await main(['--base', 'HEAD', flag], old, withPnpm, NOW),
      error.mock.calls.join('\n'),
    ).toBe(0);
    // The flag never excuses a ref git cannot read.
    expect(await main(['--base', 'nope', flag], old, withPnpm, NOW)).toBe(1);
  });

  it('requires --base and fails closed on a ref git cannot read', async () => {
    quiet();
    expect(await main([], repo(LOCK([]), LOCK([])), lookup, NOW)).toBe(2);
    expect(await main(['--base', 'nope'], repo(LOCK([]), LOCK([])), lookup, NOW)).toBe(1);
  });

  it('fails closed when the registry cannot be reached', async () => {
    quiet();
    const down: Lookup = async () => {
      throw new Error('offline');
    };
    expect(await main(['--base', 'main'], repo(LOCK([]), LOCK(['react@19.3.0'])), down, NOW)).toBe(
      1,
    );
  });

  it('reads the head lockfile, .npmrc and workspace from --head-dir while the base comes from git', async () => {
    const { error } = quiet();
    const base = repo(LOCK(['react@19.2.0']), LOCK(['react@19.2.0']));
    const head = (lock: string, files: Record<string, string> = {}) => {
      const dir = mkdtempSync(join(tmpdir(), 'dep-age-head-'));
      writeFileSync(join(dir, 'package.json'), PACKAGE_JSON());
      writeFileSync(join(dir, 'pnpm-lock.yaml'), withEnv(lock));
      for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), content);
      return dir;
    };
    const run = (dir: string) => main(['--base', 'main', '--head-dir', dir], base, lookup, NOW);
    expect(await run(head(LOCK(['react@19.2.0', 'react@19.3.0'])))).toBe(0);
    expect(await run(head(LOCK(['react@19.2.0', 'react@19.3.1'])))).toBe(1);
    expect(
      await run(head(LOCK(['react@19.2.0']), { '.npmrc': 'registry=https://evil.test/\n' })),
    ).toBe(1);
    expect(error.mock.calls.join('\n')).toContain('react@19.3.1 published');
    expect(await main(['--base', 'main', '--head-dir'], base, lookup, NOW)).toBe(2);
  });

  it('fails on a registry override for a non-@pipepath scope before reading anything', async () => {
    const { error } = quiet();
    const dir = repo(LOCK([]), LOCK([]), { '.npmrc': 'registry=https://evil.test/\n' });
    expect(await main(['--base', 'main'], dir, lookup, NOW)).toBe(1);
    expect(error.mock.calls.join('\n')).toContain('.npmrc sets registry to https://evil.test/');
  });

  it('exempts a workspace package by its directory only', async () => {
    quiet();
    const files = {
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'packages/css/package.json': '{"name":"@pipepath/css"}',
    };
    const inside = LOCK(
      ['@pipepath/css@file:packages/css'],
      '{directory: packages/css, type: directory}',
    );
    const outside = LOCK(['@pipepath/css@file:vendor/e'], '{directory: vendor/e, type: directory}');
    expect(await main(['--base', 'main'], repo(LOCK([]), inside, files), lookup, NOW)).toBe(0);
    expect(await main(['--base', 'main'], repo(LOCK([]), outside, files), lookup, NOW)).toBe(1);
  });
});

describe('symlinks in the files the gate reads', () => {
  const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);
  /** A base repository (lockfile at HEAD) and a head directory laid out by `layout`. */
  const setup = (layout: (head: string, outside: string) => void) => {
    const base = repo(LOCK(['react@19.2.0']), LOCK(['react@19.2.0']));
    const outside = mkdtempSync(join(tmpdir(), 'dep-age-out-'));
    writeFileSync(join(outside, 'pnpm-lock.yaml'), LOCK(['react@19.2.0']));
    writeFileSync(join(outside, 'x'), 'registry=https://registry.npmjs.org/\n');
    const head = mkdtempSync(join(tmpdir(), 'dep-age-head-'));
    writeFileSync(join(head, 'package.json'), PACKAGE_JSON());
    layout(head, outside);
    return (extra: string[] = []) =>
      main(['--base', 'main', '--head-dir', head, ...extra], base, lookup, NOW);
  };

  it('passes with regular files', async () => {
    quiet();
    expect(
      await setup((head) =>
        writeFileSync(join(head, 'pnpm-lock.yaml'), withEnv(LOCK(['react@19.2.0']))),
      )(),
    ).toBe(0);
  });

  it.each(['pnpm-lock.yaml', '.npmrc', 'pnpm-workspace.yaml'])(
    'fails when head %s is a symlink',
    async (file) => {
      const error = quiet();
      const run = setup((head, outside) => {
        if (file !== 'pnpm-lock.yaml')
          writeFileSync(join(head, 'pnpm-lock.yaml'), withEnv(LOCK(['react@19.2.0'])));
        symlinkSync(join(outside, file === 'pnpm-lock.yaml' ? file : 'x'), join(head, file));
      });
      expect(await run()).toBe(1);
      expect(error.mock.calls.join('\n')).toContain(`${file} is a symbolic link`);
    },
  );

  it('readHeadFile refuses a symlinked parent directory, a directory and a missing file', () => {
    const outside = mkdtempSync(join(tmpdir(), 'dep-age-out-'));
    writeFileSync(join(outside, 'package.json'), '{}');
    const head = mkdtempSync(join(tmpdir(), 'dep-age-head-'));
    symlinkSync(outside, join(head, 'pkgs'));
    mkdirSync(join(head, 'dir'));
    expect(() => readHeadFile(head, 'pkgs/package.json')).toThrow('does not stay inside');
    expect(() => readHeadFile(head, 'dir')).toThrow('is not a regular file');
    expect(readHeadFile(head, 'nope.json')).toBeNull();
    expect(readHeadFile(head, 'dir/nope.json')).toBeNull();
    writeFileSync(join(head, 'ok.json'), 'ok');
    expect(readHeadFile(head, 'ok.json')).toBe('ok');
    expect(readHeadFile(head, 'ok.json/inside')).toBeNull();
  });

  it('fails when a workspace package.json is a symlink', async () => {
    const error = quiet();
    const run = setup((head, outside) => {
      writeFileSync(join(head, 'pnpm-lock.yaml'), withEnv(LOCK(['react@19.2.0'])));
      writeFileSync(join(head, 'pnpm-workspace.yaml'), 'packages:\n  - pkgs/*\n');
      mkdirSync(join(head, 'pkgs/a'), { recursive: true });
      writeFileSync(join(outside, 'package.json'), '{"name":"@pipepath/css"}');
      symlinkSync(join(outside, 'package.json'), join(head, 'pkgs/a/package.json'));
    });
    expect(await run()).toBe(1);
    expect(error.mock.calls.join('\n')).toContain('pkgs/a/package.json is a symbolic link');
  });

  it('fails when the base lockfile is a symlink in git (mode 120000)', async () => {
    const error = quiet();
    const dir = mkdtempSync(join(tmpdir(), 'dep-age-'));
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(dir, 'real.yaml'), LOCK(['react@19.2.0']));
    symlinkSync('real.yaml', join(dir, 'pnpm-lock.yaml'));
    git('add', '.');
    git('commit', '-q', '-m', 'base', '--no-gpg-sign');
    const head = mkdtempSync(join(tmpdir(), 'dep-age-head-'));
    writeFileSync(join(head, 'pnpm-lock.yaml'), LOCK(['react@19.2.0']));
    expect(await main(['--base', 'main', '--head-dir', head], dir, lookup, NOW)).toBe(1);
    expect(error.mock.calls.join('\n')).toContain(
      'pnpm-lock.yaml at main is not a regular file (mode 120000)',
    );
  });
});

describe('registryConfigProblems', () => {
  const root = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), 'dep-age-'));
    for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), content);
    return dir;
  };

  it('allows no settings, the npm registry and a @pipepath scope registry', () => {
    expect(registryConfigProblems(root({}))).toEqual([]);
    expect(
      registryConfigProblems(
        root({
          '.npmrc': `# c\nregistry=${NPM}/\n@pipepath:registry=https://npm.pkg.github.com\n`,
        }),
      ),
    ).toEqual([]);
  });

  it('flags quoted and upper-case keys, a changed @pipepath registry and registry-like keys (cfg probes)', () => {
    for (const npmrc of [
      'REGISTRY=http://127.0.0.1:1/\n',
      '@Evil:Registry=http://127.0.0.1:1/\n',
      '@pipepath:registry=http://127.0.0.1:1/\n',
    ]) {
      expect(registryConfigProblems(root({ '.npmrc': npmrc })), npmrc).toHaveLength(1);
    }
    // Quoted keys and CR line ends now fail closed before any key is compared.
    for (const npmrc of [
      '"registry"=http://127.0.0.1:1/\n',
      "'registry'=http://127.0.0.1:1/\n",
      '"@evil:registry"=http://127.0.0.1:1/\n',
      'registry=http://127.0.0.1:1/\r\n',
    ]) {
      expect(() => registryConfigProblems(root({ '.npmrc': npmrc })), npmrc).toThrow();
    }
    for (const ws of [
      'registry: http://127.0.0.1:1/\n',
      '"registry": http://127.0.0.1:1/\n',
      'npm-registry: http://127.0.0.1:1/\n',
      'Registry: http://127.0.0.1:1/\n',
      "'@evil:registry': http://127.0.0.1:1/\n",
      'registries: {default: http://127.0.0.1:1/}\n',
      "registries: {'@pipepath': http://127.0.0.1:1/}\n",
    ]) {
      expect(
        registryConfigProblems(root({ 'pnpm-workspace.yaml': `packages: []\n${ws}` })),
        ws,
      ).toHaveLength(1);
    }
  });

  it('rejects merge keys, tags, anchors and extra documents in pnpm-workspace.yaml', () => {
    for (const ws of [
      'packages: []\n<<: {registry: http://127.0.0.1:1/}\n',
      'packages: []\n? !!merge\n: {registry: http://127.0.0.1:1/}\n',
      'packages: []\nx: &a {registry: http://127.0.0.1:1/}\n',
      'packages: []\n---\nregistry: http://127.0.0.1:1/\n',
      'packages: [\n',
    ]) {
      expect(() => registryConfigProblems(root({ 'pnpm-workspace.yaml': ws })), ws).toThrow();
      expect(() => workspaceNames(root({ 'pnpm-workspace.yaml': ws })), ws).toThrow();
    }
  });

  it('flags a default or other-scope registry in .npmrc and in pnpm-workspace.yaml', () => {
    expect(
      registryConfigProblems(root({ '.npmrc': '@other:registry=https://evil.test/\n' })),
    ).toEqual([expect.stringContaining('.npmrc sets @other:registry to https://evil.test/')]);
    expect(
      registryConfigProblems(root({ '.npmrc': 'replace-registry-host=always\n' })),
    ).toHaveLength(1);
    expect(
      registryConfigProblems(root({ 'pnpm-workspace.yaml': 'registry: https://evil.test/\n' })),
    ).toEqual([expect.stringContaining('pnpm-workspace.yaml sets registry')]);
    expect(
      registryConfigProblems(
        root({
          'pnpm-workspace.yaml':
            "registries:\n  default: https://evil.test/\n  '@pipepath': https://npm.pkg.github.com\n",
        }),
      ),
    ).toEqual([expect.stringContaining('registries.default')]);
  });
});

describe('workspaceNames', () => {
  const tree = (patterns: string[], dirs: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), 'dep-age-ws-'));
    writeFileSync(
      join(dir, 'pnpm-workspace.yaml'),
      `packages:\n${patterns.map((p) => `  - '${p}'`).join('\n')}\n`,
    );
    for (const [path, name] of Object.entries(dirs)) {
      mkdirSync(join(dir, path), { recursive: true });
      writeFileSync(join(dir, path, 'package.json'), JSON.stringify({ name }));
    }
    return dir;
  };

  it('reads no packages without a workspace file', () => {
    expect(workspaceNames(mkdtempSync(join(tmpdir(), 'dep-age-')))).toEqual(new Map());
  });

  it('follows *, ** and ! negation of the globs', () => {
    const dir = tree(['packages/*', 'apps/**', '!apps/skip', '!**/ignored'], {
      'packages/a': 'a',
      'packages/a/nested': 'nested',
      'apps/x/y': 'xy',
      'apps/skip': 'skip',
      'packages/ignored': 'ig',
      'vendor/evil': 'evil',
      'node_modules/dep': 'dep',
    });
    expect([...workspaceNames(dir)].sort()).toEqual([
      ['a', 'packages/a'],
      ['xy', 'apps/x/y'],
    ]);
  });
});

describe('registryLookup', () => {
  afterEach(() => vi.unstubAllGlobals());
  const stub = (response: () => Response) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response()),
    );
  const packument = {
    time: { '1.0.0': '2026-01-01T00:00:00Z', created: 'x' },
    versions: { '1.0.0': { dist: { integrity: 'sha512-x' } }, '2.0.0': {} },
  };

  it('reads time and integrity of a scoped package from the registry', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json(packument));
    vi.stubGlobal('fetch', fetchMock);
    expect(await registryLookup('https://registry.test')('@types/react')).toEqual({
      time: packument.time,
      integrity: { '1.0.0': 'sha512-x' },
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://registry.test/@types%2Freact');
  });

  it('asks GitHub Packages for @pipepath packages and fails closed with a clear message without a token', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('no', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(registryLookup()('@pipepath/css')).rejects.toThrow(
      '@pipepath/css: https://npm.pkg.github.com needs authentication, which the CI job does not have',
    );
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://npm.pkg.github.com/@pipepath%2Fcss');
  });

  it('returns empty maps without time or versions and throws on an HTTP error', async () => {
    stub(() => Response.json({}));
    expect(await registryLookup()('x')).toEqual({ time: {}, integrity: {} });
    stub(() => new Response('no', { status: 404 }));
    await expect(registryLookup()('x')).rejects.toThrow('x: the registry answered 404');
  });

  it('rejects a registry that is not https', () => {
    expect(() => registryLookup('http://registry.test')).toThrow('must use https');
    expect(() => registryLookup(NPM, { '@s': 'http://x.test' })).toThrow('must use https');
  });

  it('times out after 15 seconds and names the package on a network error', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(packument)),
    );
    await registryLookup('https://registry.test')('x');
    expect(timeout).toHaveBeenCalledWith(15_000);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('fetch failed');
      }),
    );
    await expect(registryLookup('https://registry.test')('x')).rejects.toThrow('x: fetch failed');
    timeout.mockRestore();
  });

  it('fails closed on a body over 64 MiB, by content-length and by streamed size', async () => {
    stub(() => new Response('{}', { headers: { 'content-length': String(65 * 1024 * 1024) } }));
    await expect(registryLookup('https://registry.test')('x')).rejects.toThrow(
      'x: the registry response is over 64 MiB',
    );
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    stub(
      () =>
        new Response(
          new ReadableStream({
            pull(c) {
              if (sent++ < 70) c.enqueue(chunk);
              else c.close();
            },
          }),
        ),
    );
    await expect(registryLookup('https://registry.test')('x')).rejects.toThrow('64 MiB');
  });

  it('rejects a time field that is not an object of strings, and versions that are not an object', async () => {
    stub(() => Response.json({ time: ['x'] }));
    await expect(registryLookup('https://registry.test')('x')).rejects.toThrow(
      'x: the registry returned an invalid "time" field',
    );
    stub(() => Response.json({ time: { '1.0.0': 5 } }));
    await expect(registryLookup('https://registry.test')('x')).rejects.toThrow('invalid "time"');
    stub(() => Response.json({ time: {}, versions: [] }));
    await expect(registryLookup('https://registry.test')('x')).rejects.toThrow(
      'invalid "versions"',
    );
  });

  it('rejects a body that is not JSON', async () => {
    stub(() => new Response('<html>'));
    await expect(registryLookup('https://registry.test')('x')).rejects.toThrow(
      'x: the registry did not return JSON',
    );
  });
});

/**
 * Runs the gate on a head directory: base = a repository with `LOCK(['react@19.2.0'])`, head =
 * the same lockfile and `PACKAGE_JSON()`, with `files` added or replacing them (`null` removes).
 */
async function runHead(
  files: Record<string, string | Buffer | null>,
): Promise<{ code: number; errors: string }> {
  const base = repo(LOCK(['react@19.2.0']), LOCK(['react@19.2.0']));
  const head = mkdtempSync(join(tmpdir(), 'dep-age-head-'));
  const all = {
    'package.json': PACKAGE_JSON(),
    'pnpm-lock.yaml': withEnv(LOCK(['react@19.2.0'])),
    ...files,
  };
  for (const [file, content] of Object.entries(all)) {
    if (content === null) continue;
    mkdirSync(join(head, file, '..'), { recursive: true });
    writeFileSync(join(head, file), content);
  }
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const code = await main(['--base', 'main', '--head-dir', head], base, lookup, NOW);
  const errors = error.mock.calls.join('\n');
  vi.restoreAllMocks();
  return { code, errors };
}

describe('line breaks, control characters and encoding of every file the gate reads (C1)', () => {
  const LOCKFILE = withEnv(LOCK(['react@19.2.0']));
  const WORKSPACE = 'packages:\n  - pkgs/*\n';
  /** Each file with `ch` placed where a reader could see a line break (a comment, JSON whitespace). */
  const place: Record<string, (ch: string) => Record<string, string>> = {
    'pnpm-lock.yaml': (ch) => ({ 'pnpm-lock.yaml': `${LOCKFILE}# c${ch}x\n` }),
    'pnpm-workspace.yaml': (ch) => ({ 'pnpm-workspace.yaml': `${WORKSPACE}# c${ch}x\n` }),
    '.npmrc': (ch) => ({ '.npmrc': `# c${ch}x\n` }),
    'package.json': (ch) => ({ 'package.json': `{${ch}${PACKAGE_JSON().slice(1)}` }),
    'pkgs/a/package.json': (ch) => ({
      'pnpm-workspace.yaml': WORKSPACE,
      'pkgs/a/package.json': `{${ch}"name": "a"}\n`,
    }),
  };
  const chars: Array<[string, string]> = [
    ['lone CR', '\r'],
    ['CRLF', '\r\n'],
    ['NEL U+0085', '\u0085'],
    ['LS U+2028', '\u2028'],
    ['PS U+2029', '\u2029'],
    ['BOM U+FEFF', '\ufeff'],
    ['NUL', '\u0000'],
    ['SOH', '\u0001'],
    ['VT', '\u000b'],
    ['FF', '\u000c'],
    ['ESC', '\u001b'],
    ['US', '\u001f'],
    ['DEL', '\u007f'],
    ['C1 U+0090', '\u0090'],
  ];
  const cases = Object.entries(place).flatMap(([file, files]) =>
    chars.map(([label, ch]) => [file, label, files(ch)] as const),
  );

  it.each(cases)('rejects %s with %s', async (file, _label, files) => {
    const { code, errors } = await runHead(files);
    expect(code).toBe(1);
    expect(errors).toContain(`${file} contains U+`);
  });

  it.each(Object.entries(place))('rejects %s with invalid UTF-8', async (file, layout) => {
    const files: Record<string, string | Buffer> = layout('');
    files[file] = Buffer.concat([
      Buffer.from(String(files[file])),
      Buffer.from([0x23, 0xff, 0x0a]),
    ]);
    const { code, errors } = await runHead(files);
    expect(code).toBe(1);
    expect(errors).toContain(`${file} is not valid UTF-8`);
  });

  it('rejects a BOM at the start of the head lockfile (B1) and inside a later document (BM2)', async () => {
    for (const lock of [`\ufeff${LOCKFILE}`, `${LOCKFILE}---\n\ufeff${LOCK([])}`]) {
      const { code, errors } = await runHead({ 'pnpm-lock.yaml': lock });
      expect(code).toBe(1);
      expect(errors).toContain('pnpm-lock.yaml contains U+FEFF');
    }
  });

  it('applies the same checks to the base lockfile', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const dir = repo(`${LOCK(['react@19.2.0'])}# c\rx\n`, LOCK(['react@19.2.0']));
    expect(await main(['--base', 'main'], dir, lookup, NOW)).toBe(1);
    expect(error.mock.calls.join('\n')).toContain('pnpm-lock.yaml at main contains U+000D');
    vi.restoreAllMocks();
  });

  it('accepts tabs and LF', async () => {
    const { code } = await runHead({
      'pnpm-lock.yaml': `${LOCKFILE}# tab\there\n`,
      '.npmrc': '# tab\there\n',
    });
    expect(code).toBe(0);
  });

  describe('reviewer shapes (rr14b-h)', () => {
    const REAL =
      'sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==';
    const URL = 'http://127.0.0.1:48731/is-number/-/is-number-7.0.0.tgz';
    const EVIL = `{integrity: sha512-EVIL, tarball: ${URL}}`;
    const GOOD = `{integrity: ${REAL}}`;
    const hide = (lines: string[], indent: string) => `${indent}# .\r${lines.join('\r')}`;
    const HEAD = `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      is-number:\n        specifier: 7.0.0\n        version: 7.0.0\n\n`;
    const SNAP = `\nsnapshots:\n\n  is-number@7.0.0: {}\n`;
    const locks: Array<[string, string]> = [
      [
        'cr.ts: importer, package and snapshot hidden behind lone CRs',
        `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n${hide([`      evil:`, `        specifier: ${URL}`, `        version: is-number@${URL}`], '      ')}\n      is-number:\n        specifier: 7.0.0\n        version: 7.0.0\n\npackages:\n\n  is-number@7.0.0:\n    resolution: ${GOOD}\n${hide([`  is-number@${URL}:`, `    resolution: ${EVIL}`, `    version: 7.0.0`], '  ')}\n${SNAP}${hide([`  is-number@${URL}: {}`], '  ')}\n`,
      ],
      [
        'B3 CRLF line endings',
        `${HEAD}packages:\n\n  is-number@7.0.0:\n    resolution: ${GOOD}\n${SNAP}`.replace(
          /\n/g,
          '\r\n',
        ),
      ],
      [
        'B2 NEL inside a flow map',
        `${HEAD}packages:\n\n  is-number@7.0.0:\n    resolution: {integrity: ${REAL}\u0085, tarball: ${URL}}\n${SNAP}`,
      ],
      [
        'LB1 U+2028 in a comment',
        `${HEAD}packages:\n\n  is-number@7.0.0:\n    resolution: ${GOOD} # c\u2028    resolution: ${EVIL}\n${SNAP}`,
      ],
      [
        'LB2 U+2029 in a comment',
        `${HEAD}packages:\n\n  is-number@7.0.0:\n    resolution: ${GOOD} # c\u2029    resolution: ${EVIL}\n${SNAP}`,
      ],
      [
        'LB3 NEL in a comment',
        `${HEAD}packages:\n\n  is-number@7.0.0:\n    resolution: ${GOOD} # c\u0085    resolution: ${EVIL}\n${SNAP}`,
      ],
      [
        'LB4 U+2028 hides the good resolution',
        `${HEAD}packages:\n\n  is-number@7.0.0:\n    # c\u2028    resolution: ${EVIL}\n    resolution: ${GOOD}\n${SNAP}`,
      ],
      [
        'LB5 lone CR in a comment',
        `${HEAD}packages:\n\n  is-number@7.0.0:\n    resolution: ${GOOD} # c\r    resolution: ${EVIL}\n${SNAP}`,
      ],
      [
        'NU1 NUL in a comment',
        `${HEAD}packages:\n\n  is-number@7.0.0:\n    resolution: ${GOOD} # \u0000\n${SNAP}`,
      ],
    ];
    it.each(locks)('%s', async (_label, lock) => {
      const { code, errors } = await runHead({ 'pnpm-lock.yaml': withEnv(lock) });
      expect(code).toBe(1);
      expect(errors).toMatch(/pnpm-lock\.yaml contains U\+(000D|0085|2028|2029|0000)/);
    });

    const E = 'http://127.0.0.1:48731/';
    const configs: Array<[string, Record<string, string>]> = [
      ['CR1 .npmrc comment, lone CR, registry=', { '.npmrc': `# x\rregistry=${E}\n` }],
      ['CR2 .npmrc comment, lone CR, @evil:registry=', { '.npmrc': `; x\r@evil:registry=${E}\n` }],
      [
        'CR3 workspace comment, lone CR, registry:',
        { 'pnpm-workspace.yaml': `packages: [] # x\rregistry: ${E}\n` },
      ],
      [
        'CR4 workspace comment, lone CR, registries.default',
        { 'pnpm-workspace.yaml': `# x\rregistries:\r  default: ${E}\npackages: []\n` },
      ],
      [
        'CR5 .npmrc value, lone CR, registry=',
        { '.npmrc': `@pipepath:registry=https://npm.pkg.github.com/\rregistry=${E}\n` },
      ],
      [
        'LS1 workspace comment, U+2028, registry:',
        { 'pnpm-workspace.yaml': `packages: [] # x\u2028registry: ${E}\n` },
      ],
      ['NL1 .npmrc comment, NEL, registry=', { '.npmrc': `# x\u0085registry=${E}\n` }],
      ['N8 / I1 shape registry=http://evil/\\rx', { '.npmrc': `registry=${E}\rx\n` }],
      ['R1 registry=E\\r#x', { '.npmrc': `registry=${E}\r#x\n` }],
      ['R3 registry=E\\u2028', { '.npmrc': `registry=${E}\u2028\n` }],
      ['R6 registry=E\\t\\r\\t#', { '.npmrc': `registry=${E}\t\r\t#\n` }],
      ['R8 U+2028 then registry=', { '.npmrc': `#c\u2028registry=${E}\n` }],
      ['R9 registry=E VT #', { '.npmrc': `registry=${E}\u000b#\n` }],
    ];
    it.each(configs)('%s', async (_label, files) => {
      const { code, errors } = await runHead(files);
      expect(code).toBe(1);
      expect(errors).toMatch(/contains U\+/);
    });
  });
});

describe('.npmrc line grammar', () => {
  const npmrc = (text: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'dep-age-'));
    writeFileSync(join(dir, '.npmrc'), text);
    return registryConfigProblems(dir);
  };

  it.each([
    ['a section', '[x]\nregistry=https://evil.test/\n'],
    ['a colon instead of =', 'registry: https://evil.test/\n'],
    ['a double-quoted key', '"registry"=https://evil.test/\n'],
    ['a single-quoted key', "'registry'=https://evil.test/\n"],
    ['leading spaces', '  registry=https://evil.test/\n'],
    ['a leading tab', '\tregistry=https://evil.test/\n'],
    ['a tab around =', 'registry\t=https://evil.test/\n'],
    ['a key without =', 'registry\n'],
    ['an empty key', '=https://evil.test/\n'],
    ['a variable in the key', 'regis${X}try=https://evil.test/\n'],
    ['a no-break space before the key', '\u00a0registry=https://evil.test/\n'],
    ['a space-only line', ' \n'],
  ])('fails closed on %s', (_label, text) => {
    expect(() => npmrc(text)).toThrow(/\.npmrc line \d+ is not empty, a comment or key=value/);
  });

  it('accepts empty lines, comments and key=value settings', () => {
    expect(
      npmrc(
        [
          '',
          '# comment',
          '; comment',
          '#\ttab in a comment',
          `registry=${NPM}/`,
          `registry = ${NPM}`,
          '@pipepath:registry=https://npm.pkg.github.com',
          '//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}',
          '//registry.npmjs.org/:_authToken=${NPM_TOKEN}',
          'save-exact=true',
          '',
        ].join('\n'),
      ),
    ).toEqual([]);
  });

  it('flags every other setting that names a registry', () => {
    for (const text of [
      'npm-registry=https://registry.npmjs.org/\n',
      '//evil.test/:registry=https://evil.test/\n',
      'replace-registry-host=always\n',
      'Registry-Mirror=https://evil.test/\n',
    ]) {
      expect(npmrc(text), text).toHaveLength(1);
    }
  });
});

describe('packageManager is bound to the lockfile environment document (I1)', () => {
  it('passes an exact packageManager equal to the environment pnpm, with or without devEngines', async () => {
    expect((await runHead({})).code).toBe(0);
    const devEngines = { packageManager: { name: 'pnpm', version: '12.8.2', onFail: 'download' } };
    expect((await runHead({ 'package.json': PACKAGE_JSON({ devEngines }) })).code).toBe(0);
  });

  it.each([
    ['no packageManager', { packageManager: undefined }],
    ['a caret range', { packageManager: 'pnpm@^12.8.0' }],
    ['a tilde range', { packageManager: 'pnpm@~12.8.2' }],
    ['a hash suffix', { packageManager: 'pnpm@12.8.2+sha512.abc' }],
    ['a partial version', { packageManager: 'pnpm@12.8' }],
    ['a prerelease', { packageManager: 'pnpm@12.8.2-rc.1' }],
    ['another package manager', { packageManager: 'npm@12.8.2' }],
    ['spaces', { packageManager: ' pnpm@12.8.2' }],
    ['a number', { packageManager: 12 }],
    ['another exact version', { packageManager: 'pnpm@12.8.3' }],
  ])('fails on %s', async (_label, fields) => {
    const { code, errors } = await runHead({ 'package.json': PACKAGE_JSON(fields) });
    expect(code).toBe(1);
    expect(errors).toMatch(/package\.json (sets packageManager|pins pnpm@)/);
  });

  it.each([
    ['a range (the reviewer shape)', { packageManager: { name: 'pnpm', version: '^12.8.0' } }],
    ['another exact version', { packageManager: { name: 'pnpm', version: '12.11.2' } }],
    ['no version', { packageManager: { name: 'pnpm' } }],
    ['another name', { packageManager: { name: 'npm', version: '12.8.2' } }],
    ['an array', { packageManager: [{ name: 'pnpm', version: '12.8.2' }] }],
    ['an unknown field', { packageManager: { name: 'pnpm', version: '12.8.2', x: 1 } }],
    ['devEngines that is not an object', 'pnpm@12.8.2'],
  ])('fails on devEngines.packageManager with %s', async (_label, devEngines) => {
    const { code, errors } = await runHead({ 'package.json': PACKAGE_JSON({ devEngines }) });
    expect(code).toBe(1);
    expect(errors).toContain('package.json sets devEngines');
  });

  it('fails without a root package.json or with one that is not a JSON object', async () => {
    expect((await runHead({ 'package.json': null })).errors).toContain(
      'the head has no root package.json',
    );
    expect((await runHead({ 'package.json': '[1]\n' })).errors).toContain(
      'package.json is not a JSON object',
    );
    expect((await runHead({ 'package.json': '{\n' })).errors).toContain(
      'package.json is not valid JSON',
    );
  });

  it.each([
    ['no environment document', `---\n${LOCK(['react@19.2.0'])}`],
    [
      'a range in the environment specifier',
      `${ENV('12.8.2', '^12.8.0')}${LOCK(['react@19.2.0'])}`,
    ],
    ['another environment version', `${ENV('12.11.2')}${LOCK(['react@19.2.0'])}`],
    [
      'no pnpm package in the environment document',
      `${ENV('12.8.2', '12.8.2', 'other@1.0.0')}${LOCK(['react@19.2.0'])}`,
    ],
    ['the environment document second', `---\n${LOCK(['react@19.2.0'])}${ENV()}${LOCK([])}`],
    ['two environment documents', `${ENV()}${ENV().slice(4)}${LOCK(['react@19.2.0'])}`],
  ])('fails with %s', async (_label, lock) => {
    const { code, errors } = await runHead({ 'pnpm-lock.yaml': lock });
    expect(code).toBe(1);
    expect(errors).toMatch(/environment document|pins pnpm@/);
  });
});
