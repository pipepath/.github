import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const METRICS = ['statements', 'branches', 'functions', 'lines'] as const;
export type MetricName = (typeof METRICS)[number];
export interface Metric {
  total: number;
  covered: number;
}
export type FileSummary = Record<MetricName, Metric>;
/** Shape of Vitest's coverage/coverage-summary.json: absolute file path (or "total") -> metrics. */
export type CoverageSummary = Record<string, FileSummary>;
export type Percentages = Record<MetricName, number>;

export interface Group {
  name: string;
  include: string | null;
  exclude: string[];
}

/** Used when a caller names no critical prefixes. */
export const DEFAULT_CRITICAL_PREFIXES: readonly string[] = ['src/'];

function toPosix(path: string): string {
  return path.split(sep).join('/');
}

/**
 * Rule 10: critical code is measured apart and never averaged into the repo total. The `repo`
 * group is everything but the critical prefixes and `packages/` (each package is its own group,
 * see `packageGroups`). A prefix is a path relative to the checkout root: a folder (`src/lib/`)
 * or a single file (`src/lib/check.ts`).
 */
export function groupsFor(criticalPrefixes: readonly string[]): Group[] {
  return [
    { name: 'repo', include: null, exclude: [...criticalPrefixes, 'packages/'] },
    ...criticalPrefixes.map((prefix) => ({
      name: `critical ${prefix}`,
      include: prefix,
      exclude: [],
    })),
  ];
}

/**
 * Critical prefixes from the action input or the flag: comma or newline separated, `none` for no
 * critical group at all (the whole repository is then one group), empty for the default.
 * Throws on an absolute path, a `..` segment, a backslash or a `./` start, which could never match.
 */
export function parseCriticalPrefixes(raw: string | undefined): string[] {
  const text = (raw ?? '').trim();
  if (text === '') return [...DEFAULT_CRITICAL_PREFIXES];
  if (text === 'none') return [];
  const prefixes = text
    .split(/[\n,]/)
    .map((p) => p.trim())
    .filter((p) => p !== '');
  for (const prefix of prefixes) {
    if (prefix === 'none') throw new Error('"none" cannot be combined with other critical prefixes');
    if (
      prefix.startsWith('/') ||
      prefix.startsWith('./') ||
      prefix.includes('\\') ||
      prefix.split('/').includes('..')
    ) {
      throw new Error(`invalid critical prefix "${prefix}": use a path relative to the repository root, such as src/lib/`);
    }
  }
  return [...new Set(prefixes)];
}

/** One group per `packages/<id>/` with measured files in any of the summaries (sorted). */
export function packageGroups(summaries: { summary: CoverageSummary; root: string }[]): Group[] {
  const prefixes = new Set<string>();
  for (const { summary, root } of summaries) {
    for (const file of Object.keys(summary)) {
      if (file === 'total') continue;
      const match = /^packages\/([^/]+)\//.exec(toPosix(relative(root, file)));
      if (match !== null) prefixes.add(`packages/${match[1]}/`);
    }
  }
  return [...prefixes]
    .sort()
    .map((prefix) => ({ name: `package ${prefix}`, include: prefix, exclude: [] }));
}

/** True when a base file (absolute path under `baseRoot`) no longer exists in the current checkout. */
function deletedByChange(file: string, baseRoot: string, currentRoot: string): boolean {
  // Without a current checkout on disk nothing can be judged deleted (fail closed: keep counting).
  if (!existsSync(currentRoot)) return false;
  return !existsSync(join(currentRoot, relative(baseRoot, file)));
}

/** How many files of the base summary the change deletes (absent from the current checkout). */
export function countDeleted(base: CoverageSummary, baseRoot: string, currentRoot: string): number {
  return Object.keys(base).filter(
    (file) => file !== 'total' && deletedByChange(file, baseRoot, currentRoot),
  ).length;
}

/**
 * Percentages for the files of a group (paths relative to `root`), or null if it has no files.
 * For the base side, pass `currentRoot` to leave out files the change deletes: their coverage is
 * not a regression of the code that remains. Files that still exist stay in, measured or not.
 */
export function aggregate(
  summary: CoverageSummary,
  root: string,
  group: Group,
  currentRoot?: string,
): Percentages | null {
  const sums: Record<MetricName, Metric> = {
    statements: { total: 0, covered: 0 },
    branches: { total: 0, covered: 0 },
    functions: { total: 0, covered: 0 },
    lines: { total: 0, covered: 0 },
  };
  let files = 0;
  for (const [file, data] of Object.entries(summary)) {
    if (file === 'total') continue;
    if (currentRoot !== undefined && deletedByChange(file, root, currentRoot)) continue;
    const rel = toPosix(relative(root, file));
    if (group.include !== null && !rel.startsWith(group.include)) continue;
    if (group.exclude.some((prefix) => rel.startsWith(prefix))) continue;
    files += 1;
    for (const m of METRICS) {
      sums[m].total += data[m].total;
      sums[m].covered += data[m].covered;
    }
  }
  if (files === 0) return null;
  const pct = (m: MetricName): number =>
    sums[m].total === 0 ? 100 : Math.round((sums[m].covered / sums[m].total) * 10000) / 100;
  return {
    statements: pct('statements'),
    branches: pct('branches'),
    functions: pct('functions'),
    lines: pct('lines'),
  };
}

export function regressions(current: Percentages, base: Percentages, group: string): string[] {
  return METRICS.filter((m) => current[m] < base[m]).map(
    (m) => `${group} ${m}: ${current[m].toFixed(2)}% < main ${base[m].toFixed(2)}%`,
  );
}

export interface RatchetInput {
  current: string;
  currentRoot: string;
  base: string;
  baseRoot: string;
  /** Bootstrap only: lets a PR pass when main has no coverage summary at all. */
  allowMissingBase: boolean;
  /** Critical prefixes (see `groupsFor`). */
  criticalPrefixes: readonly string[];
}

function readSummary(path: string): CoverageSummary {
  return JSON.parse(readFileSync(path, 'utf8')) as CoverageSummary;
}

function cell(p: Percentages | null): string {
  return p === null ? 'n/a' : METRICS.map((m) => p[m].toFixed(2)).join(' / ');
}

export function ratchet(input: RatchetInput): { code: number; report: string } {
  if (!existsSync(input.current)) {
    return {
      code: 1,
      report: `## Coverage\n\nRatchet FAILED: current coverage summary not found at ${input.current}.`,
    };
  }
  const current = readSummary(input.current);
  const base = existsSync(input.base) ? readSummary(input.base) : null;
  if (base === null && !input.allowMissingBase) {
    return {
      code: 1,
      report: `## Coverage\n\nRatchet FAILED: no coverage summary on main at ${input.base}. Pass --allow-missing-base only while main has no test setup yet (bootstrap).`,
    };
  }
  const lines = [
    '## Coverage',
    '',
    '| Group | This PR (statements / branches / functions / lines) | main |',
    '|---|---|---|',
  ];
  const problems: string[] = [];
  const groups = [
    ...groupsFor(input.criticalPrefixes),
    ...packageGroups([
      { summary: current, root: input.currentRoot },
      ...(base === null ? [] : [{ summary: base, root: input.baseRoot }]),
    ]),
  ];
  for (const group of groups) {
    const now = aggregate(current, input.currentRoot, group);
    const before = base === null ? null : aggregate(base, input.baseRoot, group, input.currentRoot);
    lines.push(`| ${group.name} | ${cell(now)} | ${cell(before)} |`);
    if (now !== null && before !== null) problems.push(...regressions(now, before, group.name));
    if (now === null && before !== null) {
      problems.push(`${group.name}: no files measured, main has coverage`);
    }
  }
  lines.push('');
  const deleted = base === null ? 0 : countDeleted(base, input.baseRoot, input.currentRoot);
  if (deleted > 0) lines.push(`Left out of main's side: ${deleted} files this change deletes.`, '');
  if (base === null) lines.push('No coverage summary on main yet (bootstrap): ratchet skipped.');
  else if (problems.length === 0) lines.push('Ratchet: coverage did not decrease.');
  else lines.push('Ratchet FAILED, coverage decreased:', ...problems.map((p) => `- ${p}`));
  return { code: problems.length === 0 ? 0 : 1, report: lines.join('\n') };
}

export function parseArgs(argv: string[]): RatchetInput {
  const get = (flag: string): string => {
    const i = argv.indexOf(flag);
    const value = i === -1 ? undefined : argv[i + 1];
    if (value === undefined) throw new Error(`missing ${flag} <value>`);
    return value;
  };
  return {
    current: get('--current'),
    currentRoot: get('--current-root'),
    base: get('--base'),
    baseRoot: get('--base-root'),
    allowMissingBase: argv.includes('--allow-missing-base'),
    criticalPrefixes: parseCriticalPrefixes(
      argv.includes('--critical-prefixes') ? get('--critical-prefixes') : undefined,
    ),
  };
}

export function main(argv: string[], env: NodeJS.ProcessEnv = process.env): number {
  const result = ratchet(parseArgs(argv));
  console.log(result.report);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${result.report}\n`);
  return result.code;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`coverage-ratchet: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
