import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

/** Supply-chain rule (org rule 16): every version a change adds is at least this old. */
export const MIN_AGE_DAYS = 14;
const DAY = 86_400_000;
/** How long one registry or proxy request may take. */
export const REQUEST_TIMEOUT_MS = 15_000;
export const NPM_REGISTRY = 'https://registry.npmjs.org';
export const GITHUB_PACKAGES = 'https://npm.pkg.github.com';

export interface LockEntry {
  name: string;
  version: string;
  /** Integrity of the installed bytes (registry entries). */
  integrity?: string;
  /** The canonical registry tarball, when the lockfile spells it out. */
  tarball?: string;
  /**
   * Set for a `@pipepath/*` entry resolved from GitHub Packages. First-party packages are exempt
   * from the age check (decision R6); the registry check stays, because this is only set when the
   * lockfile names the GitHub Packages tarball of that exact name and version.
   */
  firstParty?: true;
  /** `false` when pnpm would not install this entry from the registry (git, other tarball, directory, unknown shape). */
  registry?: false;
  /** Fingerprint of a non-registry resolution, so changing it counts as a new entry. */
  resolution?: string;
  /**
   * Set when the lockfile pins only an exact version (npm `package-lock.json` entries without
   * `resolved` and `integrity`): the age is checked, the bytes are not pinned by the lockfile.
   */
  unpinned?: true;
  /**
   * Set when the registry is asked about this exact version (Go: one proxy request per
   * module@version) instead of once per name (npm: one packument with every version).
   */
  perVersion?: true;
}

/** What the registry says about one package: version -> publish date, and version -> `dist.integrity`. */
export interface PackageInfo {
  time: Record<string, string>;
  integrity: Record<string, string>;
}
/**
 * Registry facts of one package. The integrity map ties the checked publish date to the
 * installed bytes: a version only passes when the lockfile integrity is the published one.
 */
export type Lookup = (name: string, version?: string) => Promise<PackageInfo>;

export const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const STABLE = /^\d+\.\d+\.\d+$/;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The tarball of a `@pipepath/*` package on GitHub Packages: `<host>/download/<name>/<version>/<sha1>`. */
export function isGitHubPackagesTarball(tarball: string, name: string, version: string): boolean {
  const prefix = `${GITHUB_PACKAGES}/download/${name}/${version}/`;
  return tarball.startsWith(prefix) && /^[0-9a-f]{40}$/.test(tarball.slice(prefix.length));
}


export function addedEntries(base: LockEntry[], head: LockEntry[]): LockEntry[] {
  const id = (e: LockEntry) => [e.name, e.version, e.integrity, e.tarball, e.resolution].join('|');
  const known = new Set(base.map(id));
  return head.filter((e) => !known.has(id(e)));
}

function compare(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

/** The newest stable version of the same major, not newer than `version`, published before `cutoff`. */
export function suggest(
  times: Record<string, string>,
  version: string,
  cutoff: number,
): string | null {
  const major = version.split('.')[0];
  const candidates = Object.entries(times)
    .filter(
      ([v, date]) =>
        STABLE.test(v) &&
        v.split('.')[0] === major &&
        compare(v, version) <= 0 &&
        Date.parse(date) <= cutoff,
    )
    .map(([v]) => v)
    .sort(compare);
  return candidates.at(-1) ?? null;
}

export interface AgeProblem {
  entry: LockEntry;
  published: string | null;
  suggestion: string | null;
  /** Set when the entry fails for another reason than its age. */
  reason?: string;
}

/** At most `n` calls of the returned function run at once; the rest wait their turn. */
function limit(n: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= n) await new Promise<void>((resolve) => queue.push(resolve));
    else active++;
    try {
      return await fn();
    } finally {
      const next = queue.shift();
      if (next === undefined) active--;
      else next(); // hand the slot over
    }
  };
}

/** Registry lookups that run at once: a first lockfile can add hundreds of packages. */
const LOOKUPS_AT_ONCE = 8;

export async function checkAges(
  entries: LockEntry[],
  lookup: Lookup,
  now: Date = new Date(),
  minDays: number = MIN_AGE_DAYS,
): Promise<AgeProblem[]> {
  const cutoff = now.getTime() - minDays * DAY;
  const cache = new Map<string, Promise<PackageInfo>>();
  const keyOf = (e: LockEntry) => (e.perVersion === true ? `${e.name}\0${e.version}` : e.name);
  const gate = limit(LOOKUPS_AT_ONCE);
  // Start every lookup now; a failure surfaces, in lockfile order, where the entry is judged.
  for (const entry of entries) {
    if (entry.firstParty || entry.registry === false || cache.has(keyOf(entry))) continue;
    const pending = gate(() => lookup(entry.name, entry.perVersion === true ? entry.version : undefined));
    pending.catch(() => undefined);
    cache.set(keyOf(entry), pending);
  }
  const problems: AgeProblem[] = [];
  for (const entry of entries) {
    if (entry.firstParty) continue; // @pipepath/* from GitHub Packages: exempt from the age check (R6)
    if (entry.registry === false) {
      problems.push({
        entry,
        published: null,
        suggestion: null,
        reason: `is not a plain registry resolution (${entry.resolution ?? 'unknown'}): it needs a registry version to have a publish date`,
      });
      continue;
    }
    const info = await (cache.get(keyOf(entry)) as Promise<PackageInfo>);
    const published = info.time[entry.version] ?? null;
    const date = published === null ? Number.NaN : Date.parse(published);
    if (published !== null && Number.isNaN(date)) {
      problems.push({
        entry,
        published,
        suggestion: null,
        reason: `has an invalid publish date "${published}" in the registry`,
      });
    } else if (published === null) {
      problems.push({
        entry,
        published,
        suggestion: null,
        reason: `is absent from the registry: it has no version ${entry.version} of ${entry.name}`,
      });
    } else if (date > cutoff) {
      problems.push({ entry, published, suggestion: suggest(info.time, entry.version, cutoff) });
    } else if (entry.unpinned !== true && info.integrity[entry.version] !== entry.integrity) {
      const real = info.integrity[entry.version];
      problems.push({
        entry,
        published,
        suggestion: null,
        reason:
          real === undefined
            ? `integrity ${entry.integrity ?? 'none'}: the registry has no integrity for this version`
            : `integrity ${entry.integrity ?? 'none'} differs from the registry integrity ${real}: the lockfile would install other bytes than the version whose age was checked`,
      });
    }
  }
  return problems;
}


const MAX_BODY = 64 * 1024 * 1024;

export class BodyTooLargeError extends Error {}

export async function readCapped(
  response: Response,
  name: string,
  max: number = MAX_BODY,
  what = 'the registry response',
): Promise<string> {
  const tooBig = () =>
    new BodyTooLargeError(`${name}: ${what} is over ${max / (1024 * 1024)} MiB`);
  if (Number(response.headers.get('content-length') ?? 0) > max) throw tooBig();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body !== null) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel();
        throw tooBig();
      }
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

function httpsOnly(url: string): string {
  if (new URL(url).protocol !== 'https:')
    throw new Error(`the registry URL must use https: ${url}`);
  return url;
}

/**
 * The public npm registry for every package, and GitHub Packages for the `@pipepath` scope (the
 * scope `.npmrc` routes there). GitHub Packages needs a token CI does not have, so a
 * `@pipepath/*` registry entry fails closed with a clear message.
 */
export function registryLookup(
  registry = NPM_REGISTRY,
  scopes: Record<string, string> = { '@pipepath': GITHUB_PACKAGES },
): Lookup {
  httpsOnly(registry);
  for (const url of Object.values(scopes)) httpsOnly(url);
  return async (name) => {
    const scope = name.startsWith('@') ? name.split('/')[0] : undefined;
    const base = (scope !== undefined ? scopes[scope] : undefined) ?? registry;
    let body: { time?: unknown; versions?: unknown };
    try {
      const response = await fetch(`${base}/${name.replace('/', '%2F')}`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (
        base !== registry &&
        (response.status === 401 || response.status === 403 || response.status === 404)
      ) {
        throw new Error(
          `${base} needs authentication, which the CI job does not have (answered ${response.status}); a ${scope} package from the registry cannot be age-checked`,
        );
      }
      if (!response.ok) throw new Error(`the registry answered ${response.status}`);
      body = JSON.parse(await readCapped(response, name)) as typeof body;
    } catch (error) {
      if (error instanceof BodyTooLargeError) throw error;
      const message = (error as Error).message;
      throw new Error(
        `${name}: ${error instanceof SyntaxError ? 'the registry did not return JSON' : message}`,
        { cause: error },
      );
    }
    const { time, versions } = body;
    if (
      time !== undefined &&
      (!isRecord(time) || !Object.values(time).every((v) => typeof v === 'string'))
    ) {
      throw new Error(`${name}: the registry returned an invalid "time" field`);
    }
    if (versions !== undefined && !isRecord(versions)) {
      throw new Error(`${name}: the registry returned an invalid "versions" field`);
    }
    const integrity: Record<string, string> = {};
    for (const [version, meta] of Object.entries(versions ?? {})) {
      const dist = isRecord(meta) ? meta.dist : undefined;
      if (isRecord(dist) && typeof dist.integrity === 'string') integrity[version] = dist.integrity;
    }
    return { time: (time ?? {}) as Record<string, string>, integrity };
  };
}


/**
 * Characters pnpm never writes and its readers do not treat like the `yaml` library or this
 * script: CR (pnpm 12 reads a lone CR as a line break, `yaml` keeps it inside a comment), NEL,
 * LS, PS, the byte order mark, and every C0 or C1 control except tab and LF (DEL included).
 */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const FORBIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\ufeff]/;

/**
 * The text of a file the gate reads, refused unless it is valid UTF-8 with LF line breaks only
 * and none of the `FORBIDDEN` characters (a BOM anywhere included): whatever pnpm and the gate
 * could split into different lines fails closed before any parser sees it.
 */
export function checkedText(bytes: Uint8Array, what: string): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(`${what} is not valid UTF-8`);
  }
  const found = FORBIDDEN.exec(text);
  if (found !== null) {
    const code = found[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, '0');
    const line = text.slice(0, found.index).split('\n').length;
    throw new Error(
      `${what} contains U+${code} at line ${line}: only LF line breaks, tabs and printable characters are allowed (pnpm reads other line breaks and controls differently)`,
    );
  }
  return text;
}

/**
 * Reads a file of the head checkout that pnpm reads too. Anything but a regular file at its real
 * place (a symlink, or a path that resolves outside `headDir`) is refused: the gate must read the
 * bytes pnpm installs from. The content must pass `checkedText`. Returns null when the file does
 * not exist.
 */
export function readHeadFile(headDir: string, rel: string): string | null {
  const file = join(headDir, rel);
  let stat;
  try {
    stat = lstatSync(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
  if (stat.isSymbolicLink())
    throw new Error(`${rel} is a symbolic link: the gate reads only regular files`);
  if (!stat.isFile()) throw new Error(`${rel} is not a regular file`);
  if (realpathSync(file) !== join(realpathSync(headDir), rel)) {
    throw new Error(
      `${rel} does not stay inside the checkout (a parent directory is a symbolic link)`,
    );
  }
  return checkedText(readFileSync(file), rel);
}

export const trimSlash = (url: string) => url.replace(/\/+$/, '');
