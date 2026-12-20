import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from '../../test-support/expect.ts';
import {
  aggregate,
  countDeleted,
  DEFAULT_CRITICAL_PREFIXES,
  groupsFor,
  main,
  packageGroups,
  parseArgs,
  parseCriticalPrefixes,
  ratchet,
  regressions,
  type CoverageSummary,
} from '../src/ratchet.ts';

const metric = (covered: number, total: number) => ({ covered, total });
const fileSummary = (covered: number, total: number) => ({
  statements: metric(covered, total),
  branches: metric(covered, total),
  functions: metric(covered, total),
  lines: metric(covered, total),
});

function summary(root: string, files: Record<string, [number, number]>): CoverageSummary {
  const out: CoverageSummary = { total: fileSummary(0, 0) };
  for (const [rel, [covered, total]] of Object.entries(files)) {
    out[join(root, rel)] = fileSummary(covered, total);
  }
  return out;
}

const [repo, critical] = groupsFor(DEFAULT_CRITICAL_PREFIXES);
const all = (n: number) => ({ statements: n, branches: n, functions: n, lines: n });

describe('aggregate', () => {
  it('keeps critical files out of the repo group', () => {
    const s = summary('/r', { 'scripts/ci/a.ts': [8, 10], 'src/core/load.ts': [1, 10] });
    expect(aggregate(s, '/r', repo)).toEqual(all(80));
  });

  it('measures a critical group on its own', () => {
    const s = summary('/r', { 'scripts/ci/a.ts': [8, 10], 'src/core/load.ts': [1, 10] });
    expect(aggregate(s, '/r', critical)).toEqual(all(10));
  });

  it('returns null for a group without files', () => {
    const s = summary('/r', { 'scripts/ci/a.ts': [8, 10] });
    expect(aggregate(s, '/r', critical)).toBeNull();
  });

  it('counts a metric without items as fully covered', () => {
    const s = summary('/r', { 'scripts/ci/a.ts': [0, 0] });
    expect(aggregate(s, '/r', repo)).toEqual(all(100));
  });
});

describe('regressions', () => {
  it('reports only the metrics that decreased', () => {
    const now = { statements: 79.5, branches: 90, functions: 90, lines: 90 };
    expect(regressions(now, all(80), 'repo')).toEqual(['repo statements: 79.50% < main 80.00%']);
  });

  it('accepts equal and higher coverage', () => {
    expect(regressions(all(80), all(80), 'repo')).toEqual([]);
    expect(regressions(all(81), all(80), 'repo')).toEqual([]);
  });
});

describe('ratchet', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ratchet-'));
  const write = (name: string, data: CoverageSummary) => {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(data));
    return path;
  };

  it('skips when main has no coverage summary yet (bootstrap)', () => {
    const current = write('a.json', summary('/pr', { 'scripts/ci/a.ts': [5, 10] }));
    const input = {
      current,
      currentRoot: '/pr',
      base: join(dir, 'missing.json'),
      baseRoot: '/main',
    };
    const result = ratchet({ ...input, allowMissingBase: true, criticalPrefixes: ['src/'] });
    expect(result.code).toBe(0);
    expect(result.report).toContain('bootstrap');
  });

  it('fails closed when main has no summary and the bootstrap was not allowed', () => {
    const current = write('a2.json', summary('/pr', { 'scripts/ci/a.ts': [5, 10] }));
    const input = {
      current,
      currentRoot: '/pr',
      base: join(dir, 'missing.json'),
      baseRoot: '/main',
    };
    const result = ratchet({ ...input, allowMissingBase: false, criticalPrefixes: ['src/'] });
    expect(result.code).toBe(1);
    expect(result.report).toContain('--allow-missing-base');
  });

  it('fails when the current summary is missing', () => {
    const base = write('m.json', summary('/main', { 'scripts/ci/a.ts': [8, 10] }));
    const input = { current: join(dir, 'nope.json'), currentRoot: '/pr', base, baseRoot: '/main' };
    const result = ratchet({ ...input, allowMissingBase: true, criticalPrefixes: ['src/'] });
    expect(result.code).toBe(1);
    expect(result.report).toContain('current coverage summary not found');
  });

  it('fails when a group measured on main disappeared', () => {
    const current = write('g1.json', summary('/pr', { 'scripts/ci/a.ts': [8, 10] }));
    const files: Record<string, [number, number]> = {
      'scripts/ci/a.ts': [8, 10],
      'src/core/x.ts': [9, 10],
    };
    const base = write('g2.json', summary('/main', files));
    const result = ratchet({
      current,
      currentRoot: '/pr',
      base,
      baseRoot: '/main',
      allowMissingBase: false,
      criticalPrefixes: ['src/'],
    });
    expect(result.code).toBe(1);
    expect(result.report).toContain('critical src/: no files measured, main has coverage');
  });

  it('fails when coverage decreased, comparing paths relative to each checkout', () => {
    const current = write('b.json', summary('/pr', { 'scripts/ci/a.ts': [7, 10] }));
    const base = write('c.json', summary('/main', { 'scripts/ci/a.ts': [8, 10] }));
    const result = ratchet({
      current,
      currentRoot: '/pr',
      base,
      baseRoot: '/main',
      allowMissingBase: false,
      criticalPrefixes: ['src/'],
    });
    expect(result.code).toBe(1);
    expect(result.report).toContain('repo statements: 70.00% < main 80.00%');
  });

  it('passes when a critical group is new in the PR', () => {
    const current = write(
      'd.json',
      summary('/pr', { 'scripts/ci/a.ts': [8, 10], 'src/core/x.ts': [5, 10] }),
    );
    const base = write('e.json', summary('/main', { 'scripts/ci/a.ts': [8, 10] }));
    const input = {
      current,
      currentRoot: '/pr',
      base,
      baseRoot: '/main',
      allowMissingBase: false,
      criticalPrefixes: ['src/'],
    };
    expect(ratchet(input).code).toBe(0);
  });
});

describe('cli', () => {
  it('requires every flag', () => {
    expect(() => parseArgs(['--current', 'a.json'])).toThrow('missing --current-root');
  });

  it('reads the bootstrap flag', () => {
    const argv = ['--current', 'a', '--current-root', 'b', '--base', 'c', '--base-root', 'd'];
    expect(parseArgs(argv).allowMissingBase).toBe(false);
    expect(parseArgs([...argv, '--allow-missing-base']).allowMissingBase).toBe(true);
  });

  it('prints the report and appends it to the GitHub job summary', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ratchet-cli-'));
    const current = join(dir, 'current.json');
    writeFileSync(current, JSON.stringify(summary('/pr', { 'scripts/ci/a.ts': [9, 10] })));
    const stepSummary = join(dir, 'summary.md');
    writeFileSync(stepSummary, '');
    const code = main(
      [
        '--current',
        current,
        '--current-root',
        '/pr',
        '--base',
        join(dir, 'none.json'),
        '--base-root',
        '/main',
        '--allow-missing-base',
      ],
      { GITHUB_STEP_SUMMARY: stepSummary },
    );
    expect(code).toBe(0);
    expect(readFileSync(stepSummary, 'utf8')).toContain('## Coverage');
  });
});

describe('cli exit paths', () => {
  const setup = (currentCovered: number, baseCovered: number) => {
    const dir = mkdtempSync(join(tmpdir(), 'ratchet-exit-'));
    const current = join(dir, 'current.json');
    const base = join(dir, 'base.json');
    writeFileSync(
      current,
      JSON.stringify(summary('/pr', { 'scripts/ci/a.ts': [currentCovered, 10] })),
    );
    writeFileSync(base, JSON.stringify(summary('/main', { 'scripts/ci/a.ts': [baseCovered, 10] })));
    return ['--current', current, '--current-root', '/pr', '--base', base, '--base-root', '/main'];
  };

  it('returns 1 on a regression and writes no job summary without GITHUB_STEP_SUMMARY', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(main(setup(8, 9), {})).toBe(1);
    expect(String(log.mock.calls[0]?.[0])).toContain('Ratchet FAILED');
    log.mockRestore();
  });

  it('returns 0 when coverage did not drop', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(main(setup(9, 9), {})).toBe(0);
    log.mockRestore();
  });

  it('reads the process environment when none is given', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.stubEnv('GITHUB_STEP_SUMMARY', '');
    expect(main(setup(9, 9))).toBe(0);
    vi.unstubAllEnvs();
    log.mockRestore();
  });
});

describe('package groups (rule 10: each package is measured apart)', () => {
  it('finds one group per package that has measured files, in either checkout', () => {
    const current = summary('/now', {
      'packages/icons/react.js': [9, 10],
      'scripts/ci/a.ts': [1, 1],
    });
    const base = summary('/main', { 'packages/primitives/js/tokens.js': [5, 5] });
    expect(
      packageGroups([
        { summary: current, root: '/now' },
        { summary: base, root: '/main' },
      ]).map((g) => g.name),
    ).toEqual(['package packages/icons/', 'package packages/primitives/']);
  });

  it('keeps package files out of the repo group', () => {
    const s = summary('/r', { 'scripts/ci/a.ts': [8, 10], 'packages/icons/react.js': [0, 10] });
    expect(aggregate(s, '/r', repo)).toEqual(all(80));
  });

  it('fails when a package group decreased', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ratchet-pkg-'));
    const current = join(dir, 'current.json');
    const base = join(dir, 'base.json');
    writeFileSync(current, JSON.stringify(summary('/now', { 'packages/icons/react.js': [8, 10] })));
    writeFileSync(base, JSON.stringify(summary('/main', { 'packages/icons/react.js': [9, 10] })));
    const result = ratchet({
      current,
      currentRoot: '/now',
      base,
      baseRoot: '/main',
      allowMissingBase: false,
      criticalPrefixes: ['src/'],
    });
    expect(result.code).toBe(1);
    expect(result.report).toContain('package packages/icons/ statements: 80.00% < main 90.00%');
  });
});

describe('critical prefixes (the one thing the per-repository copies differed in)', () => {
  const input = (current: string, base: string, criticalPrefixes: string[]) => ({
    current,
    currentRoot: '/pr',
    base,
    baseRoot: '/main',
    allowMissingBase: false,
    criticalPrefixes,
  });
  const write = (name: string, data: CoverageSummary) => {
    const dir = mkdtempSync(join(tmpdir(), 'ratchet-prefix-'));
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(data));
    return path;
  };

  it('defaults to src/', () => {
    expect(parseCriticalPrefixes(undefined)).toEqual(['src/']);
    expect(parseCriticalPrefixes('')).toEqual(['src/']);
    expect(parseCriticalPrefixes('  \n ')).toEqual(['src/']);
  });

  it('reads comma and newline separated lists, folders and single files, without duplicates', () => {
    expect(parseCriticalPrefixes('src/lib/, src/config/\nsrc/money/\n\nsrc/lib/')).toEqual([
      'src/lib/',
      'src/config/',
      'src/money/',
    ]);
    expect(parseCriticalPrefixes('src/model/,src/lib/check.ts')).toEqual([
      'src/model/',
      'src/lib/check.ts',
    ]);
  });

  it('reads "none" as no critical group at all', () => {
    expect(parseCriticalPrefixes('none')).toEqual([]);
    expect(groupsFor([]).map((g) => g.name)).toEqual(['repo']);
    expect(() => parseCriticalPrefixes('none,src/')).toThrow('cannot be combined');
  });

  it.each(['/abs/', '../up/', 'src/../x/', './src/', 'src\\lib\\'])('rejects %s', (bad) => {
    expect(() => parseCriticalPrefixes(bad)).toThrow('invalid critical prefix');
  });

  it('measures several critical groups apart, each out of the repo group', () => {
    const groups = groupsFor(['src/lib/', 'src/config/', 'src/money/']);
    expect(groups.map((g) => g.name)).toEqual([
      'repo',
      'critical src/lib/',
      'critical src/config/',
      'critical src/money/',
    ]);
    const s = summary('/r', {
      'scripts/ci/a.ts': [8, 10],
      'src/lib/load.ts': [1, 10],
      'src/money/sum.ts': [3, 10],
    });
    expect(aggregate(s, '/r', groups[0] as never)).toEqual(all(80));
    expect(aggregate(s, '/r', groups[1] as never)).toEqual(all(10));
    expect(aggregate(s, '/r', groups[2] as never)).toBeNull();
    expect(aggregate(s, '/r', groups[3] as never)).toEqual(all(30));
  });

  it('treats a single file as a critical group, apart from the rest of its folder', () => {
    const [repoGroup, schemaGroup, validateGroup] = groupsFor(['src/model/', 'src/lib/check.ts']);
    const s = summary('/r', {
      'src/lib/collect.ts': [8, 10],
      'src/lib/check.ts': [3, 10],
      'src/model/item.ts': [9, 10],
    });
    expect(aggregate(s, '/r', repoGroup as never)).toEqual(all(80));
    expect(aggregate(s, '/r', validateGroup as never)).toEqual(all(30));
    expect(aggregate(s, '/r', schemaGroup as never)).toEqual(all(90));
  });

  it('a regression in one critical group fails even when the repo group improved', () => {
    const prefixes = ['scripts/gen/', 'scripts/check/'];
    const current = write('c.json', summary('/pr', { 'a.ts': [10, 10], 'scripts/gen/x.ts': [5, 10] }));
    const base = write('b.json', summary('/main', { 'a.ts': [5, 10], 'scripts/gen/x.ts': [6, 10] }));
    const result = ratchet(input(current, base, prefixes));
    expect(result.code).toBe(1);
    expect(result.report).toContain('critical scripts/gen/ statements: 50.00% < main 60.00%');
    expect(result.report).not.toContain('repo statements:');
  });

  it('with "none" the whole repository is one group, like the total of the docs and home copies', () => {
    const current = write('c.json', summary('/pr', { 'a.ts': [9, 10], 'src/x.ts': [9, 10] }));
    const base = write('b.json', summary('/main', { 'a.ts': [9, 10], 'src/x.ts': [9, 10] }));
    expect(ratchet(input(current, base, [])).code).toBe(0);
    const lower = write('l.json', summary('/pr', { 'a.ts': [9, 10], 'src/x.ts': [8, 10] }));
    const result = ratchet(input(lower, base, []));
    expect(result.code).toBe(1);
    expect(result.report).toContain('repo statements: 85.00% < main 90.00%');
    expect(result.report).not.toContain('critical');
  });

  it('reads the prefixes from --critical-prefixes', () => {
    const argv = ['--current', 'a', '--current-root', 'b', '--base', 'c', '--base-root', 'd'];
    expect(parseArgs(argv).criticalPrefixes).toEqual(['src/']);
    expect(parseArgs([...argv, '--critical-prefixes', 'src/a/,src/b/']).criticalPrefixes).toEqual([
      'src/a/',
      'src/b/',
    ]);
    expect(parseArgs([...argv, '--critical-prefixes', 'none']).criticalPrefixes).toEqual([]);
    expect(() => parseArgs([...argv, '--critical-prefixes'])).toThrow('missing --critical-prefixes');
  });

  it('a metric with no items counts as fully covered, so "Unknown" totals never read as 0 %', () => {
    const current = write('c.json', summary('/pr', { 'a.ts': [0, 0] }));
    const base = write('b.json', summary('/main', { 'a.ts': [10, 10] }));
    expect(ratchet(input(current, base, [])).code).toBe(0);
  });

  it('does not fail on float noise: it compares percentages rounded to two decimals from the counts', () => {
    const current = write('c.json', summary('/pr', { 'a.ts': [66666, 100000] }));
    const base = write('b.json', summary('/main', { 'a.ts': [66666, 100000] }));
    expect(ratchet(input(current, base, [])).code).toBe(0);
  });
});

describe('files the change deletes are left out of the base side', () => {
  /** Real checkouts on disk: `current` holds the files that still exist after the change. */
  function checkouts(existing: string[]) {
    const dir = mkdtempSync(join(tmpdir(), 'ratchet-del-'));
    const currentRoot = join(dir, 'pr');
    const baseRoot = join(dir, 'main');
    mkdirSync(currentRoot);
    mkdirSync(baseRoot);
    for (const rel of existing) {
      mkdirSync(dirname(join(currentRoot, rel)), { recursive: true });
      writeFileSync(join(currentRoot, rel), '');
    }
    const input = (current: CoverageSummary, base: CoverageSummary) => {
      writeFileSync(join(dir, 'current.json'), JSON.stringify(current));
      writeFileSync(join(dir, 'base.json'), JSON.stringify(base));
      return {
        current: join(dir, 'current.json'),
        currentRoot,
        base: join(dir, 'base.json'),
        baseRoot,
        allowMissingBase: false,
        criticalPrefixes: ['src/'],
      };
    };
    return { currentRoot, baseRoot, input };
  }

  it('aggregate skips base files missing from the current checkout when asked to', () => {
    const c = checkouts(['scripts/keep.ts']);
    const base = summary(c.baseRoot, { 'scripts/keep.ts': [8, 10], 'scripts/gone.ts': [10, 10] });
    expect(aggregate(base, c.baseRoot, repo)).toEqual(all(90));
    expect(aggregate(base, c.baseRoot, repo, c.currentRoot)).toEqual(all(80));
  });

  it('countDeleted counts each deleted base file once, across groups', () => {
    const c = checkouts(['scripts/keep.ts']);
    const base = summary(c.baseRoot, {
      'scripts/keep.ts': [8, 10],
      'scripts/gone.ts': [10, 10],
      'src/lib/gone.ts': [10, 10],
      'packages/icons/gone.js': [10, 10],
    });
    expect(countDeleted(base, c.baseRoot, c.currentRoot)).toBe(3);
  });

  it('passes when the drop comes only from deleted, well covered files, and says how many', () => {
    const c = checkouts(['scripts/keep.ts']);
    const current = summary(c.currentRoot, { 'scripts/keep.ts': [8, 10] });
    const base = summary(c.baseRoot, {
      'scripts/keep.ts': [8, 10],
      'scripts/gone.ts': [10, 10],
      'scripts/gone2.ts': [10, 10],
    });
    const result = ratchet(c.input(current, base));
    expect(result.code).toBe(0);
    expect(result.report).toContain('Ratchet: coverage did not decrease.');
    expect(result.report).toContain("Left out of main's side: 2 files this change deletes.");
  });

  it('still fails when a remaining file lost coverage', () => {
    const c = checkouts(['scripts/keep.ts']);
    const current = summary(c.currentRoot, { 'scripts/keep.ts': [7, 10] });
    const base = summary(c.baseRoot, { 'scripts/keep.ts': [8, 10], 'scripts/gone.ts': [10, 10] });
    const result = ratchet(c.input(current, base));
    expect(result.code).toBe(1);
    expect(result.report).toContain('Ratchet FAILED');
    expect(result.report).toContain("Left out of main's side: 1 files this change deletes.");
  });

  it('keeps counting a base file that still exists but is no longer measured', () => {
    const c = checkouts(['scripts/keep.ts', 'scripts/excluded.ts']);
    const current = summary(c.currentRoot, { 'scripts/keep.ts': [8, 10] });
    const base = summary(c.baseRoot, {
      'scripts/keep.ts': [8, 10],
      'scripts/excluded.ts': [10, 10],
    });
    const result = ratchet(c.input(current, base));
    expect(result.code).toBe(1);
    expect(result.report).toContain('repo statements: 80.00% < main 90.00%');
    expect(result.report).not.toContain("Left out of main's side");
  });

  it('counts new files in the current side as before', () => {
    const c = checkouts(['scripts/keep.ts', 'scripts/new.ts']);
    const current = summary(c.currentRoot, { 'scripts/keep.ts': [8, 10], 'scripts/new.ts': [0, 10] });
    const base = summary(c.baseRoot, { 'scripts/keep.ts': [8, 10] });
    const result = ratchet(c.input(current, base));
    expect(result.code).toBe(1);
    expect(result.report).toContain('repo statements: 40.00% < main 80.00%');
  });

  it('does not fail a package whose files were all deleted', () => {
    const c = checkouts(['scripts/keep.ts']);
    const current = summary(c.currentRoot, { 'scripts/keep.ts': [8, 10] });
    const base = summary(c.baseRoot, { 'scripts/keep.ts': [8, 10], 'packages/icons/a.js': [9, 10] });
    const result = ratchet(c.input(current, base));
    expect(result.code).toBe(0);
    expect(result.report).toContain("Left out of main's side: 1 files this change deletes.");
  });

  it('still fails a package whose files exist but are no longer measured', () => {
    const c = checkouts(['scripts/keep.ts', 'packages/icons/a.js']);
    const current = summary(c.currentRoot, { 'scripts/keep.ts': [8, 10] });
    const base = summary(c.baseRoot, { 'scripts/keep.ts': [8, 10], 'packages/icons/a.js': [9, 10] });
    const result = ratchet(c.input(current, base));
    expect(result.code).toBe(1);
    expect(result.report).toContain('package packages/icons/: no files measured, main has coverage');
  });

  it('does not mention deletions when there are none', () => {
    const c = checkouts(['scripts/keep.ts']);
    const s = (root: string) => summary(root, { 'scripts/keep.ts': [8, 10] });
    const result = ratchet(c.input(s(c.currentRoot), s(c.baseRoot)));
    expect(result.report).not.toContain("Left out of main's side");
  });
});
