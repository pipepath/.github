import { BodyTooLargeError, readCapped, REQUEST_TIMEOUT_MS, type LockEntry, type Lookup } from './core.ts';
import type { LockfileReader } from './lockfile.ts';

/** The Go module proxy every lookup uses, whatever GOPROXY says: the result must not depend on the runner. */
export const GO_PROXY = 'https://proxy.golang.org';
/** A `.info` document is a few dozen bytes; anything near this size is not one. */
const MAX_INFO = 1024 * 1024;
/** First-party modules (private, not on the proxy): exempt, like `@pipepath/*` for npm. */
const FIRST_PARTY_PREFIX = 'github.com/pipepath/';

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const MODULE = /^[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/;
const VERSION = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** Go's module path escaping: every uppercase letter becomes `!` and its lowercase. */
export const escapeGo = (text: string): string =>
  text.replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`);

/**
 * module@version pairs of a `go.sum`. A pair counts once, whether the file lists its source hash,
 * its `/go.mod` hash or both. Throws on any line that is not `<module> <version>[/go.mod] h1:<hash>`.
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
    const version = rawVersion.endsWith('/go.mod') ? rawVersion.slice(0, -'/go.mod'.length) : rawVersion;
    if (!MODULE.test(module) || module.split('/').some((part) => part === '.' || part === '..')) {
      throw new Error(`${where} has an invalid module path "${module}"`);
    }
    if (!VERSION.test(version)) throw new Error(`${where} has an invalid version "${rawVersion}"`);
    if (!/^h1:\S+$/.test(hash)) throw new Error(`${where} has an unsupported hash "${hash}"`);
    const key = `${module}@${version}`;
    if (found.has(key)) return;
    found.set(key, {
      name: module,
      version,
      unpinned: true, // go.sum pins the bytes with its own hash, which the proxy `.info` does not carry
      perVersion: true,
      ...(module.startsWith(FIRST_PARTY_PREFIX) ? { firstParty: true as const } : {}),
    });
  });
  return [...found.values()];
}

/**
 * Publication time of one module version, from `<proxy>/<module>/@v/<version>.info`. Any answer
 * that is not a 200 with a parseable `Time`, and any timeout or network error, fails closed.
 */
export function goProxyLookup(proxy: string = GO_PROXY): Lookup {
  if (new URL(proxy).protocol !== 'https:') throw new Error(`the Go proxy URL must use https: ${proxy}`);
  const base = proxy.replace(/\/+$/, '');
  return async (module, version) => {
    const label = `${module}@${version ?? ''}`;
    if (version === undefined) throw new Error(`${module}: the Go proxy is asked about one version at a time`);
    let body: unknown;
    try {
      const response = await fetch(`${base}/${escapeGo(module)}/@v/${escapeGo(version)}.info`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.status !== 200) throw new Error(`the Go proxy answered ${response.status}`);
      body = JSON.parse(await readCapped(response, label, MAX_INFO, 'the Go proxy response'));
    } catch (error) {
      if (error instanceof BodyTooLargeError) throw error;
      throw new Error(
        `${label}: ${error instanceof SyntaxError ? 'the Go proxy did not return JSON' : (error as Error).message}`,
        { cause: error },
      );
    }
    const time = typeof body === 'object' && body !== null ? (body as { Time?: unknown }).Time : undefined;
    if (typeof time !== 'string' || !RFC3339.test(time) || Number.isNaN(Date.parse(time))) {
      throw new Error(`${label}: the Go proxy returned no valid "Time"`);
    }
    return { time: { [version]: time }, integrity: {} };
  };
}

export const goLockfile: LockfileReader = {
  file: 'go.sum',
  lookup: () => goProxyLookup(),
  configProblems: () => [],
  open: () => ({ entries: goSumEntries, lockProblems: () => [] }),
};
