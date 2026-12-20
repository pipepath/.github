import {
  BodyTooLargeError,
  DAY,
  limit,
  LOOKUPS_AT_ONCE,
  MIN_AGE_DAYS,
  readCapped,
  REQUEST_TIMEOUT_MS,
  type AgeProblem,
  type LockEntry,
} from './core.ts';
import type { LockfileReader } from './lockfile.ts';

export const SUMDB = 'https://sum.golang.org';
export const GO_INDEX = 'https://index.golang.org';
/** Every document of these services is a few lines long; anything near this size is not one. */
const MAX_DOC = 1024 * 1024;
/** How many index entries around the reference time are fetched (and tried, in order). */
const INDEX_LIMIT = 10;
/** First-party modules (private, not in the checksum database): exempt, like `@pipepath/*` for npm. */
const FIRST_PARTY_PREFIX = 'github.com/pipepath/';

const MODULE = /^[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/;
const VERSION = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const HASH = /^h1:\S+$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const validModule = (m: string) => MODULE.test(m) && m.split('/').every((p) => p !== '.' && p !== '..');

/** Go's module path escaping: every uppercase letter becomes `!` and its lowercase. */
export const escapeGo = (text: string): string =>
  text.replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`);

/**
 * module@version pairs of a `go.sum`, each with the hash of its source line and of its `/go.mod`
 * line (either may be absent). Throws on a malformed line, or on two lines of the same kind with
 * different hashes.
 */
export function goSumEntries(text: string): LockEntry[] {
  const found = new Map<string, LockEntry>();
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop(); // the final line break
  lines.forEach((line, index) => {
    const where = `go.sum line ${index + 1}`;
    const fields = line.split(' ');
    if (fields.length !== 3) throw new Error(`${where} is not "<module> <version> <hash>"`);
    const [module, rawVersion, hash] = fields as [string, string, string];
    const isMod = rawVersion.endsWith('/go.mod');
    const version = isMod ? rawVersion.slice(0, -'/go.mod'.length) : rawVersion;
    if (!validModule(module)) throw new Error(`${where} has an invalid module path "${module}"`);
    if (!VERSION.test(version)) throw new Error(`${where} has an invalid version "${rawVersion}"`);
    if (!HASH.test(hash)) throw new Error(`${where} has an unsupported hash "${hash}"`);
    const key = `${module}@${version}`;
    let entry = found.get(key);
    if (entry === undefined) {
      entry = {
        name: module,
        version,
        goSum: {},
        ...(module.startsWith(FIRST_PARTY_PREFIX) ? { firstParty: true as const } : {}),
      };
      found.set(key, entry);
    }
    const sums = entry.goSum as { source?: string; mod?: string };
    const kind = isMod ? 'mod' : 'source';
    if (sums[kind] !== undefined && sums[kind] !== hash) {
      throw new Error(`${where} repeats ${key}${isMod ? '/go.mod' : ''} with another hash`);
    }
    sums[kind] = hash;
  });
  return [...found.values()];
}

/**
 * The module versions whose go.sum lines are new or changed: a head line (source or `/go.mod`)
 * that is not identical to the base line of the same kind. A line that only disappears is not.
 */
export function goAddedEntries(base: LockEntry[], head: LockEntry[]): LockEntry[] {
  const before = new Map(base.map((e) => [`${e.name}@${e.version}`, e.goSum ?? {}]));
  return head.filter((e) => {
    const old = before.get(`${e.name}@${e.version}`) ?? {};
    const now = e.goSum ?? {};
    return (
      (now.source !== undefined && now.source !== old.source) ||
      (now.mod !== undefined && now.mod !== old.mod)
    );
  });
}

/** GET with the shared timeout and size cap; anything but a 200 is an error naming `label`. */
async function get(url: string, label: string): Promise<string> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (response.status !== 200) throw new Error(`the Go server answered ${response.status}`);
    return await readCapped(response, label, MAX_DOC, 'the Go server response');
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw error;
    throw new Error(`${label}: ${(error as Error).message}`, { cause: error });
  }
}

/** A checksum database record: its id and the hashes it holds for the module version. */
export interface SumRecord {
  id: number;
  source?: string;
  mod?: string;
}

/**
 * `GET <sumdb>/lookup/<module>@<version>`: the record id is assigned by the checksum database in
 * the order it first saw the version, so unlike the proxy `.info` time (the author's commit time)
 * an author cannot backdate it. The signed tree note at the end is NOT verified: TLS to
 * sum.golang.org is the trust root here, the same level as the npm registry over HTTPS.
 */
export async function sumLookup(module: string, version: string): Promise<SumRecord> {
  const label = `${module}@${version}`;
  if (!validModule(module) || !VERSION.test(version)) {
    throw new Error(`${label}: not a valid Go module path and version`);
  }
  const text = await get(`${SUMDB}/lookup/${escapeGo(module)}@${escapeGo(version)}`, label);
  const [first, ...rest] = text.split('\n');
  if (first === undefined || !/^\d{1,15}$/.test(first)) {
    throw new Error(`${label}: the checksum database record has no decimal id`);
  }
  const record: SumRecord = { id: Number(first) };
  const end = rest.indexOf('');
  const body = end === -1 ? [] : rest.slice(0, end);
  if (body.length === 0) throw new Error(`${label}: the checksum database record has no hash lines`);
  for (const line of body) {
    const fields = line.split(' ');
    const kind = fields[1] === `${version}/go.mod` ? 'mod' : fields[1] === version ? 'source' : undefined;
    if (fields.length !== 3 || fields[0] !== module || kind === undefined || !HASH.test(fields[2] as string)) {
      throw new Error(`${label}: the checksum database record has an unexpected line "${line}"`);
    }
    if (record[kind] !== undefined) throw new Error(`${label}: the checksum database record repeats a ${kind} line`);
    record[kind] = fields[2] as string;
  }
  return record;
}

interface Reference {
  id: number;
  /** The index timestamp of the version the reference comes from. */
  at: string;
}

/**
 * The record id of a version the Go module index first saw at least `minDays` ago (the index
 * timestamp is set by the proxy). Any module added with a smaller record id entered the checksum
 * database earlier than that. Entries of the index page are tried in order.
 */
export async function reference(now: Date, minDays: number = MIN_AGE_DAYS): Promise<Reference> {
  const cutoff = now.getTime() - minDays * DAY;
  const since = new Date(cutoff - 3_600_000).toISOString();
  const page = await get(`${GO_INDEX}/index?since=${encodeURIComponent(since)}&limit=${INDEX_LIMIT}`, 'the Go module index');
  const candidates: { Path: string; Version: string; Timestamp: string }[] = [];
  for (const line of page.split('\n')) {
    if (line === '') continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      throw new Error('the Go module index did not return NDJSON');
    }
    const e = entry as Record<string, unknown> | null;
    if (typeof e !== 'object' || e === null || typeof e.Path !== 'string' || typeof e.Version !== 'string') {
      throw new Error('the Go module index returned an entry without Path and Version');
    }
    const t = e.Timestamp;
    if (typeof t === 'string' && RFC3339.test(t) && Date.parse(t) <= cutoff) {
      candidates.push({ Path: e.Path, Version: e.Version, Timestamp: t });
    }
  }
  let last = `the index has no version first seen at least ${minDays} days ago`;
  for (const c of candidates.slice(0, INDEX_LIMIT)) {
    try {
      return { id: (await sumLookup(c.Path, c.Version)).id, at: c.Timestamp };
    } catch (error) {
      last = (error as Error).message;
    }
  }
  throw new Error(`cannot find a Go checksum database reference ${minDays} days old: ${last}`);
}

/**
 * Age and integrity of added go.sum entries against the Go checksum database. A version passes
 * when its record id is below the reference id and every go.sum hash equals the record's hash of
 * the same kind. `github.com/pipepath/*` is exempt. A failed request fails the run.
 */
export async function checkGo(
  entries: LockEntry[],
  now: Date = new Date(),
  minDays: number = MIN_AGE_DAYS,
): Promise<AgeProblem[]> {
  const checked = entries.filter((e) => e.firstParty !== true);
  if (checked.length === 0) return [];
  const ref = reference(now, minDays);
  ref.catch(() => undefined);
  const gate = limit(LOOKUPS_AT_ONCE);
  const records = checked.map((e) => {
    const pending = gate(() => sumLookup(e.name, e.version));
    pending.catch(() => undefined);
    return pending;
  });
  const problems: AgeProblem[] = [];
  for (const [i, entry] of checked.entries()) {
    const record = await (records[i] as Promise<SumRecord>);
    const sums = entry.goSum ?? {};
    const same =
      (sums.source === undefined || sums.source === record.source) &&
      (sums.mod === undefined || sums.mod === record.mod);
    if (!same) {
      problems.push({ entry, published: null, suggestion: null, reason: 'go.sum hash differs from the Go checksum database' });
      continue;
    }
    const r = await ref;
    if (record.id >= r.id) {
      problems.push({
        entry,
        published: null,
        suggestion: null,
        reason: `entered the Go checksum database less than ${minDays} days ago (record ${record.id}, reference ${r.id} from ${r.at})`,
      });
    }
  }
  return problems;
}

export const goLockfile: LockfileReader = {
  file: 'go.sum',
  added: goAddedEntries,
  check: checkGo,
  configProblems: () => [],
  open: () => ({ entries: goSumEntries, lockProblems: () => [] }),
};
