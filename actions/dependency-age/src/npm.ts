import { GITHUB_PACKAGES, isRecord, isGitHubPackagesTarball, NPM_REGISTRY, readHeadFile, SEMVER, type LockEntry } from './core.ts';
import type { LockfileReader } from './lockfile.ts';

const NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9._~-][a-z0-9._~-]*$/;

/** The npm tarball URL of name@version on the public registry. */
export function canonicalTarball(name: string, version: string): string {
  const base = name.startsWith('@') ? name.split('/')[1] : name;
  return `${NPM_REGISTRY}/${name}/-/${base}-${version}.tgz`;
}

const GITHUB_PACKAGES_SCOPE = '@pipepath/';

/**
 * Entries of a `package-lock.json` (npm lockfile v2 or v3), by how npm would install each one:
 *   - a plain public-registry tarball with integrity: a registry entry;
 *   - only an exact version, with no `resolved` and no `integrity`: a registry entry flagged
 *     `unpinned` (npm resolves name@version at install time, so the age is checkable and the bytes
 *     are not pinned by the lockfile);
 *   - a `@pipepath/*` tarball of GitHub Packages for that exact name and version: first party,
 *     exempt from the age check (decision R6);
 *   - a link to a folder inside the repository: skipped, its code is the repository's;
 *   - anything else (git, a foreign tarball, a folder outside the repository, no exact version):
 *     a non-registry entry, which fails closed.
 * `inBundle` is not trusted: the lockfile is author-controlled, so a bundled entry is checked like
 * any other. Throws on a lockfile this parser cannot read the way npm does.
 */
export function lockEntries(text: string): LockEntry[] {
  let lock: unknown;
  try {
    lock = JSON.parse(text);
  } catch (error) {
    throw new Error(`package-lock.json is not valid JSON: ${(error as Error).message}`, {
      cause: error,
    });
  }
  if (!isRecord(lock)) throw new Error('package-lock.json is not a JSON object');
  if (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) {
    throw new Error(`unsupported lockfileVersion ${String(lock.lockfileVersion)} (expected 2 or 3)`);
  }
  if (!isRecord(lock.packages)) throw new Error('package-lock.json has no "packages" object');
  const found = new Map<string, LockEntry>();
  const add = (entry: LockEntry) =>
    found.set(
      [entry.name, entry.version, entry.integrity, entry.tarball, entry.resolution, entry.registry]
        .map(String)
        .join('|'),
      entry,
    );
  for (const [path, meta] of Object.entries(lock.packages)) {
    if (path === '') continue;
    if (!isRecord(meta)) throw new Error(`lockfile entry "${path}" is not an object`);
    const at = path.lastIndexOf('node_modules/');
    if (at === -1) {
      // A workspace folder is the repository's own code; a path leaving the repository is not.
      if (path.startsWith('/') || path.split('/').includes('..')) {
        add({ name: path, version: '', registry: false, resolution: path });
      }
      continue;
    }
    const name =
      typeof meta.name === 'string' ? meta.name : path.slice(at + 'node_modules/'.length);
    if (!NAME.test(name)) {
      throw new Error(`lockfile entry "${path}" has an invalid package name "${name}"`);
    }
    const version = typeof meta.version === 'string' ? meta.version : '';
    const resolved = typeof meta.resolved === 'string' ? meta.resolved : undefined;
    const integrity = typeof meta.integrity === 'string' ? meta.integrity : undefined;
    const bundled = meta.inBundle === true ? ', inBundle' : '';
    const other = (): LockEntry => ({
      name,
      version,
      registry: false,
      resolution: `${path}${bundled}: ${resolved ?? 'no resolved'}`,
    });
    if (meta.link === true) {
      const inside =
        resolved !== undefined && !resolved.startsWith('/') && !resolved.split('/').includes('..');
      if (!inside) add(other());
    } else if (!SEMVER.test(version)) {
      add(other());
    } else if (resolved === undefined && integrity === undefined) {
      add({ name, version, unpinned: true });
    } else if (
      name.startsWith(GITHUB_PACKAGES_SCOPE) &&
      resolved !== undefined &&
      integrity !== undefined &&
      isGitHubPackagesTarball(resolved, name, version)
    ) {
      add({ name, version, integrity, tarball: resolved, firstParty: true });
    } else if (resolved === canonicalTarball(name, version) && integrity !== undefined) {
      add({ name, version, integrity, tarball: resolved });
    } else {
      add(other());
    }
  }
  return [...found.values()];
}

/**
 * Plain `key=value` settings the gate lets a head `.npmrc` carry: none of them changes where npm
 * fetches packages from, loads another config file, runs a command, or stops npm from installing
 * the lockfile's exact versions (so `package-lock` is not here: `package-lock=false` makes npm
 * resolve ranges). The few other shapes are matched exactly in `npmrcProblems`.
 */
export const NPMRC_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'audit',
  'engine-strict',
  'fund',
  'legacy-peer-deps',
  'loglevel',
  'prefer-offline',
  'progress',
  'save-exact',
  'save-prefix',
  'strict-peer-deps',
  'update-notifier',
]);

/** `min-release-age-exclude[]` value: a package name, `@scope/name` or a `@scope/*` pattern. */
const AGE_EXCLUDE_VALUE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?(?:[a-z0-9][a-z0-9._~-]*|\*)$/;
/** Auth token of GitHub Packages, always read from the environment, never a literal. */
const GITHUB_PACKAGES_TOKEN = /^\/\/npm\.pkg\.github\.com\/:_authToken\s*=\s*\$\{[A-Z_][A-Z0-9_]*\}$/;

/**
 * Problems of the head's `.npmrc`. Rather than emulate npm's parser (ini quoting, JSON inside
 * quotes, backslash escapes, `${VAR}` expansion in keys and values), the gate accepts only plain
 * `key=value` lines: a lowercase key from `NPMRC_ALLOWED_KEYS` (`strict-allow-scripts` only as
 * `true` or `false`), or `registry` set to the public registry, and a value of URL-safe
 * characters with no quotes, escapes, `$` or inline comment. It also accepts, in these exact
 * shapes only: `@pipepath:registry` set to GitHub Packages (the one place the `@pipepath/*`
 * exemption trusts), `//npm.pkg.github.com/:_authToken=${ENV_NAME}` (a token never changes where
 * packages come from; a literal token fails so none gets committed), `min-release-age=<digits>`
 * and `min-release-age-exclude[]=<name or scope pattern>` (npm's own release-age protection).
 * Everything else fails closed, including `[section]` lines, `userconfig` and `globalconfig`
 * (which would load another file from the checkout) and any other per-scope or per-host setting.
 */
export function npmrcProblems(text: string): string[] {
  const problems: string[] = [];
  for (const raw of text.split(/[\r\n]+/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    if (GITHUB_PACKAGES_TOKEN.test(line)) continue;
    const excluded = /^min-release-age-exclude\[\]\s*=\s*(\S*)$/.exec(line);
    if (excluded !== null) {
      if (!AGE_EXCLUDE_VALUE.test(excluded[1] ?? '')) {
        problems.push(`.npmrc line ${line} is not a package name or scope pattern`);
      }
      continue;
    }
    const match = /^(@?[a-z][a-z0-9:-]*)\s*=\s*([A-Za-z0-9._:/@^~+-]*)$/.exec(line);
    if (match === null) {
      problems.push(`.npmrc line ${line} is not a plain key=value setting the gate accepts`);
      continue;
    }
    const [, key = '', value = ''] = match;
    if (key === 'registry') {
      if (value.replace(/\/+$/, '') !== NPM_REGISTRY) {
        problems.push(`.npmrc sets registry=${value}: only registry=${NPM_REGISTRY} is allowed`);
      }
    } else if (key === '@pipepath:registry') {
      if (value.replace(/\/+$/, '') !== GITHUB_PACKAGES) {
        problems.push(`.npmrc sets ${key}=${value}: only ${GITHUB_PACKAGES} is allowed`);
      }
    } else if (key === 'min-release-age') {
      if (!/^[0-9]+$/.test(value)) problems.push(`.npmrc sets ${key}=${value}: expected a number of days`);
    } else if (key === 'strict-allow-scripts') {
      if (value !== 'true' && value !== 'false') {
        problems.push(`.npmrc sets ${key}=${value}: expected true or false`);
      }
    } else if (!NPMRC_ALLOWED_KEYS.has(key)) {
      problems.push(`.npmrc sets ${key}: not on the gate's list of allowed settings`);
    }
  }
  return problems;
}

/** `package-lock.json` (npm lockfile v2 or v3). */
export const npmLockfile: LockfileReader = {
  file: 'package-lock.json',
  configProblems(headDir) {
    const npmrc = readHeadFile(headDir, '.npmrc');
    return npmrc === null ? [] : npmrcProblems(npmrc);
  },
  open: () => ({ entries: lockEntries, lockProblems: () => [] }),
};
