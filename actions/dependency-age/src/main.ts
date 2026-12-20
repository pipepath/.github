import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  addedEntries,
  checkAges,
  checkedText,
  MIN_AGE_DAYS,
  readHeadFile,
  registryLookup,
  type Lookup,
} from './core.ts';
import { goLockfile } from './go.ts';
import type { LockfileReader } from './lockfile.ts';
import { npmLockfile } from './npm.ts';
import { pnpmLockfile } from './pnpm.ts';

/** Every lockfile the gate reads. Add the reader of another lockfile here. */
export const READERS: readonly LockfileReader[] = [pnpmLockfile, npmLockfile, goLockfile];

const MAX_LOCKFILE = 64 * 1024 * 1024;

/** A `--lockfile` path for `go.sum`: relative, inside the checkout, whose last segment is `go.sum`. */
function goSumPath(wanted: string): boolean {
  const parts = wanted.split('/');
  return (
    parts.at(-1) === goLockfile.file &&
    !wanted.includes('\\') &&
    parts.every((part) => part !== '' && part !== '.' && part !== '..')
  );
}

const exists = (path: string) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/**
 * The reader of the head's lockfile: the one asked for, or the only one at the repository root.
 * `go.sum` may be asked for by path (`services/api/go.sum`). Auto-detection looks for the
 * JavaScript lockfiles first, exactly as before `go.sum` was supported, and falls back to a root
 * `go.sum` only when the repository has none of them: a repository with both a JavaScript lockfile
 * and a `go.sum` has always passed with the JavaScript one, and must not start failing with
 * "more than one lockfile" (name `go.sum` with `--lockfile` to check it).
 */
export function pickReader(headDir: string, wanted: string | undefined): LockfileReader {
  const names = READERS.map((r) => r.file).join(' or ');
  if (wanted !== undefined && wanted !== '') {
    const reader = READERS.find((r) => r.file === wanted);
    if (reader !== undefined) return reader;
    if (goSumPath(wanted)) return { ...goLockfile, file: wanted };
    throw new Error(`unsupported lockfile "${wanted}" (expected ${names}, or a relative path ending in go.sum)`);
  }
  const present = READERS.filter((r) => r !== goLockfile && exists(resolve(headDir, r.file)));
  if (present.length === 0 && exists(resolve(headDir, goLockfile.file))) return goLockfile;
  if (present.length === 0) throw new Error(`the head has no lockfile (looked for ${names})`);
  if (present.length > 1) {
    throw new Error(
      `the head has more than one lockfile (${present.map((r) => r.file).join(' and ')}): name the one to check with --lockfile`,
    );
  }
  return present[0] as LockfileReader;
}

/**
 * `node main.ts --base <sha> [--head-dir <dir>] [--lockfile <file>] [--allow-missing-base-lockfile]`:
 * every lockfile entry added since the base commit is old enough. The base lockfile comes from git
 * in `root` (default: the current directory); the head's lockfile, `.npmrc`, `pnpm-workspace.yaml`,
 * root `package.json` and workspace packages are read from `--head-dir` (default `root`). The
 * lockfile is `pnpm-lock.yaml`, `package-lock.json` or a `go.sum`, whichever the head has.
 *
 * A base without the lockfile fails closed, except with `--allow-missing-base-lockfile` (a new
 * lockfile, or a switch of package manager): then every head entry counts as added. The flag never
 * excuses a base git cannot read.
 */
export async function main(
  argv: string[],
  root: string = process.cwd(),
  lookup: Lookup = registryLookup(),
  now: Date = new Date(),
): Promise<number> {
  const value = (flag: string) => {
    const at = argv.indexOf(flag);
    return at === -1 ? undefined : argv[at + 1];
  };
  const base = value('--base');
  const headArg = argv.includes('--head-dir') ? value('--head-dir') : root;
  if (base === undefined || headArg === undefined) {
    console.error(
      'usage: node main.ts --base <git ref> [--head-dir <dir>] [--lockfile <file>] [--allow-missing-base-lockfile]',
    );
    return 2;
  }
  const headDir = resolve(headArg);
  try {
    const reader = pickReader(headDir, value('--lockfile'));
    const config = reader.configProblems(headDir);
    for (const problem of config) console.error(`dependency-age: ${problem}`);
    if (config.length > 0) return 1;
    const headLock = readHeadFile(headDir, reader.file);
    if (headLock === null) throw new Error(`the head has no ${reader.file}`);
    const unreadable = (error: unknown) =>
      new Error(
        `cannot read ${reader.file} at ${base} (is the ref fetched and does it contain a lockfile?)`,
        { cause: error },
      );
    let mode: string | undefined;
    try {
      mode = execFileSync('git', ['ls-tree', base, '--', reader.file], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).split(' ')[0];
    } catch (error) {
      throw unreadable(error);
    }
    if (mode !== undefined && mode !== '' && mode !== '100644' && mode !== '100755') {
      throw new Error(`${reader.file} at ${base} is not a regular file (mode ${mode})`);
    }
    // Bootstrap of a lockfile the base does not have yet: every head entry counts as added and is
    // checked. Only the explicit flag allows it; by default a missing lockfile fails.
    const bootstrap =
      (mode === undefined || mode === '') && argv.includes('--allow-missing-base-lockfile');
    let beforeBytes: Buffer;
    try {
      if (bootstrap) {
        beforeBytes = Buffer.alloc(0);
      } else {
        beforeBytes = execFileSync('git', ['show', `${base}:${reader.file}`], {
          cwd: root,
          stdio: ['ignore', 'pipe', 'pipe'],
          maxBuffer: MAX_LOCKFILE,
        });
      }
    } catch (error) {
      throw unreadable(error);
    }
    const before = checkedText(beforeBytes, `${reader.file} at ${base}`);
    const lock = reader.open(headDir);
    const baseEntries = bootstrap ? [] : lock.entries(before);
    const added = (reader.added ?? addedEntries)(baseEntries, lock.entries(headLock));
    const manager = lock.lockProblems(headLock);
    for (const problem of manager) console.error(`dependency-age: ${problem}`);
    if (manager.length > 0) return 1;
    const problems =
      reader.check !== undefined
        ? await reader.check(added, now)
        : await checkAges(added, lookup, now);
    for (const p of problems) {
      const label = `${p.entry.name}@${p.entry.version}`;
      console.error(
        p.reason !== undefined
          ? `dependency-age: ${label} ${p.reason}`
          : `dependency-age: ${label} published ${p.published ?? 'at an unknown date'}, less than ${MIN_AGE_DAYS} days ago${p.suggestion === null ? '' : `; pin or override to ${p.entry.name}@${p.suggestion}`}`,
      );
    }
    if (problems.length > 0) return 1;
    console.log(
      `dependency-age: ${added.length} lockfile entries added since ${base}, all at least ${MIN_AGE_DAYS} days old.`,
    );
    return 0;
  } catch (error) {
    console.error(`dependency-age: ${(error as Error).message}`);
    return 1;
  }
}

/** True when this module is the script Node was started with (and not just imported). */
function isMain(metaUrl: string): boolean {
  const started = process.argv[1];
  if (started === undefined) return false;
  try {
    return realpathSync(started) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
