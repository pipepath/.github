import { existsSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import { isScalar, parseAllDocuments, visit, type Document } from 'yaml';
import {
  GITHUB_PACKAGES,
  isGitHubPackagesTarball,
  isRecord,
  NPM_REGISTRY,
  readHeadFile,
  SEMVER,
  trimSlash,
  type LockEntry,
} from './core.ts';
import type { LockfileReader } from './lockfile.ts';

export interface LockOptions {
  /** The workspace's own packages: name -> directory relative to the root. */
  workspace?: ReadonlyMap<string, string>;
  /** Base URL whose canonical tarballs count as plain registry resolutions. */
  registry?: string;
}

/** Splits `name@spec` (scoped names start with `@`); the spec may itself contain `@`. */
function splitKey(key: string): [string, string] | null {
  const at = key.indexOf('@', 1);
  return at <= 0 ? null : [key.slice(0, at), key.slice(at + 1)];
}

/** `name@version` of a `packages:` or `snapshots:` key: peer suffix dropped, `alias@npm:real@1.0.0` resolved. */
function identify(rawKey: string): [string, string] {
  const key = rawKey.split('(')[0] ?? rawKey;
  let parts = splitKey(key);
  if (parts === null) throw new Error(`the lockfile key "${rawKey}" has no name@version form`);
  if (parts[1].startsWith('npm:')) parts = splitKey(parts[1].slice(4)) ?? parts;
  return parts;
}

/**
 * pnpm never writes anchors, aliases, merge keys or explicit tags. pnpm 12 reads YAML 1.1 merge
 * keys (also spelled `!!merge`) while the `yaml` parser keeps them as plain or symbol keys, so a
 * merged package would be installed unseen.
 */
function assertPlainYaml(document: Document.Parsed, what = 'the lockfile'): void {
  if (document.errors.length > 0) {
    throw new Error(`${what} is not valid YAML: ${document.errors[0]?.message}`);
  }
  if (document.directives.yaml.explicit && document.directives.yaml.version !== '1.2') {
    throw new Error(`${what} declares a YAML version other than 1.2`);
  }
  // Aliases first: an alias needs an anchor, which the second pass would report instead.
  visit(document, {
    Alias() {
      throw new Error(`${what} uses a YAML alias, which pnpm never writes`);
    },
  });
  visit(document, {
    Node(_key, node) {
      if ('anchor' in node && node.anchor) {
        throw new Error(`${what} uses a YAML anchor, which pnpm never writes`);
      }
      if ('tag' in node && node.tag) {
        throw new Error(`${what} uses the explicit YAML tag ${node.tag}, which pnpm never writes`);
      }
    },
    Pair(_key, pair) {
      if (isScalar(pair.key) && (pair.key.value === '<<' || typeof pair.key.value === 'symbol')) {
        throw new Error(`${what} uses a YAML merge key (<<), which pnpm never writes`);
      }
    },
  });
}

/** One plain YAML document (see `assertPlainYaml`) as data; `undefined` for an empty file. */
function parsePlainYaml(text: string, what: string): unknown {
  const documents = parseAllDocuments(text);
  if (documents.length > 1) throw new Error(`${what} has more than one YAML document`);
  for (const document of documents) assertPlainYaml(document, what);
  return documents[0]?.toJS();
}

function canonicalTarball(registry: string, name: string, version: string): string | null {
  // @pipepath/* packages come from GitHub Packages, whose tarball URLs are not name-derived.
  if (name.startsWith('@pipepath/')) return null;
  return `${registry}/${name}/-/${name.split('/').pop()}-${version}.tgz`;
}

/** pnpm installs from the entry's `resolution`, not from its key, so the resolution decides. */
function registryEntry(
  name: string,
  version: string,
  value: unknown,
  registry: string,
): LockEntry | null {
  if (!SEMVER.test(version) || !isRecord(value) || 'name' in value || 'version' in value)
    return null;
  const resolution = value.resolution;
  if (!isRecord(resolution)) return null;
  if (!Object.keys(resolution).every((k) => k === 'integrity' || k === 'tarball')) return null;
  const { integrity, tarball } = resolution;
  if (typeof integrity !== 'string' || integrity === '') return null;
  if (name.startsWith('@pipepath/')) {
    // Only a tarball on GitHub Packages counts; npmjs.org (or no tarball: the registry is then
    // unknown) is a dependency-confusion risk and stays a failing, non-registry entry.
    return typeof tarball === 'string' && isGitHubPackagesTarball(tarball, name, version)
      ? { name, version, integrity, tarball, firstParty: true }
      : null;
  }
  if (tarball === undefined) return { name, version, integrity };
  return typeof tarball === 'string' && tarball === canonicalTarball(registry, name, version)
    ? { name, version, integrity, tarball }
    : null;
}

/** `link:` dependencies of the importers must point inside the repository: their code is never checked. */
function assertLinksStayInside(importers: unknown): void {
  if (importers == null) return;
  if (!isRecord(importers)) throw new Error('the lockfile "importers" is not a map');
  for (const [dir, importer] of Object.entries(importers)) {
    if (!isRecord(importer)) continue;
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      const deps = importer[section];
      if (!isRecord(deps)) continue;
      for (const [name, dep] of Object.entries(deps)) {
        if (!isRecord(dep)) continue;
        for (const spec of [dep.version, dep.specifier]) {
          if (typeof spec !== 'string' || !spec.startsWith('link:')) continue;
          const target = spec.slice(5);
          const resolved = posix.normalize(posix.join(dir, target));
          if (posix.isAbsolute(target) || resolved === '..' || resolved.startsWith('../')) {
            throw new Error(`the lockfile links ${name} to ${target}, outside the repository`);
          }
        }
      }
    }
  }
}

/**
 * Packages of a pnpm lockfile (`packages:` of every YAML document), classified by `resolution`.
 * Only a plain registry resolution (integrity, plus the canonical tarball of the same name and
 * version) is a registry entry; anything else is kept with `registry: false`. A `directory`
 * resolution of a workspace package, at that package's own directory, is skipped. Throws on
 * anything pnpm and this parser could read differently (see `assertPlainYaml`), on a `packages`
 * that is not a map, on a key without `name@version`, and on a snapshot without a package.
 */
export function lockEntries(lockfile: string, options: LockOptions = {}): LockEntry[] {
  const { workspace = new Map<string, string>(), registry = NPM_REGISTRY } = options;
  const found = new Map<string, LockEntry>();
  // pnpm 12 may write several YAML documents (an environment lockfile before the project one).
  for (const document of parseAllDocuments(lockfile)) {
    assertPlainYaml(document);
    const doc: unknown = document.toJS() ?? {};
    if (!isRecord(doc)) throw new Error('the lockfile is not a YAML map');
    if (doc.packages != null && !isRecord(doc.packages)) {
      throw new Error('the lockfile "packages" is not a map');
    }
    const packages = doc.packages ?? {}; // `packages:` with no entries is null
    const known = new Set<string>();
    for (const [rawKey, value] of Object.entries(packages)) {
      const [name, version] = identify(rawKey);
      known.add(`${name}@${version}`);
      const resolution = isRecord(value) ? value.resolution : undefined;
      if (isRecord(resolution) && resolution.type === 'directory') {
        const dir =
          typeof resolution.directory === 'string' ? posix.normalize(resolution.directory) : '';
        if (workspace.get(name) === dir) continue;
      }
      const entry: LockEntry = registryEntry(name, version, value, registry) ?? {
        name,
        version,
        registry: false,
        resolution: JSON.stringify(resolution ?? null),
      };
      found.set(
        [entry.name, entry.version, entry.integrity, entry.tarball, entry.resolution].join('|'),
        entry,
      );
    }
    assertLinksStayInside(doc.importers);
    if (doc.snapshots != null && !isRecord(doc.snapshots)) {
      throw new Error('the lockfile "snapshots" is not a map');
    }
    for (const rawKey of Object.keys(doc.snapshots ?? {})) {
      const [name, version] = identify(rawKey);
      if (!known.has(`${name}@${version}`)) {
        throw new Error(`the lockfile snapshot ${name}@${version} has no entry in "packages"`);
      }
    }
  }
  return [...found.values()];
}


/**
 * Registry settings that would send a non-`@pipepath` package to another registry than npm
 * (`.npmrc` and `pnpm-workspace.yaml`): the age check asks the public registry, so the lockfile
 * must not be able to install from elsewhere.
 */
export function registryConfigProblems(root: string): string[] {
  const problems: string[] = [];
  const check = (file: string, key: string, value: unknown, allowed = NPM_REGISTRY) => {
    if (typeof value !== 'string' || trimSlash(value) !== allowed) {
      problems.push(`${file} sets ${key} to ${String(value)}: only ${allowed}/ is allowed for it`);
    }
  };
  const npmrc = readHeadFile(root, '.npmrc');
  if (npmrc !== null) {
    for (const [index, line] of npmrc.split('\n').entries()) {
      if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
      // Strict grammar: `key=value` at the start of the line (spaces around `=` allowed), a key
      // without whitespace, quotes, brackets or `${`, and no tab. Anything else fails closed.
      const setting = /^([^\s"'#;=[\]$][^\s"'=[\]$]*) *= *([^\t]*?) *$/.exec(line);
      if (setting === null) {
        throw new Error(
          `.npmrc line ${index + 1} is not empty, a comment or key=value: the gate reads only that grammar`,
        );
      }
      const key = (setting[1] ?? '').toLowerCase();
      const value = setting[2] ?? '';
      // `//host/:name` settings are scoped to a registry host; only their name matters here.
      const name = key.startsWith('//') ? key.slice(key.lastIndexOf(':') + 1) : key;
      if (key === '@pipepath:registry') check('.npmrc', key, value, GITHUB_PACKAGES);
      else if (key === 'registry' || key.endsWith(':registry')) check('.npmrc', key, value);
      else if (name.includes('registry')) {
        problems.push(
          `.npmrc sets ${key} to ${value}: only registry and @scope:registry may name a registry`,
        );
      }
    }
  }
  const workspace = readHeadFile(root, 'pnpm-workspace.yaml');
  if (workspace !== null) {
    const config = parsePlainYaml(workspace, 'pnpm-workspace.yaml');
    if (isRecord(config)) {
      for (const [key, value] of Object.entries(config)) {
        if (key !== 'registries' && /registry/i.test(key)) {
          check(
            'pnpm-workspace.yaml',
            key,
            value,
            key === '@pipepath:registry' ? GITHUB_PACKAGES : NPM_REGISTRY,
          );
        }
      }
      if (isRecord(config.registries)) {
        for (const [scope, value] of Object.entries(config.registries)) {
          if (scope === '@pipepath')
            check('pnpm-workspace.yaml', 'registries.@pipepath', value, GITHUB_PACKAGES);
          else check('pnpm-workspace.yaml', `registries.${scope}`, value);
        }
      }
    }
  }
  return problems;
}

const EXACT = /^\d+\.\d+\.\d+$/;

/**
 * The pnpm version of the lockfile's environment document: the first YAML document, and the only
 * one, whose root importer has `packageManagerDependencies`. It must hold exactly `pnpm` with an
 * exact specifier equal to its version, and a `pnpm@<version>` package (which the age check
 * covers like any other entry).
 */
export function environmentPnpmVersion(lockfile: string): string {
  const documents = parseAllDocuments(lockfile).map((document) => {
    assertPlainYaml(document);
    return document.toJS() as unknown;
  });
  const deps = documents.map((doc) => {
    const importers = isRecord(doc) ? doc.importers : undefined;
    const root = isRecord(importers) ? importers['.'] : undefined;
    return isRecord(root) ? root.packageManagerDependencies : undefined;
  });
  const found = deps.filter((d) => d !== undefined).length;
  if (found !== 1 || deps[0] === undefined) {
    throw new Error(
      `the lockfile must start with one environment document (importers "." packageManagerDependencies), found ${found}${found > 0 && deps[0] === undefined ? ' not first' : ''}`,
    );
  }
  const env = deps[0];
  const pnpm = isRecord(env) ? env.pnpm : undefined;
  const version = isRecord(pnpm) ? pnpm.version : undefined;
  if (
    !isRecord(env) ||
    Object.keys(env).join() !== 'pnpm' ||
    !isRecord(pnpm) ||
    typeof version !== 'string' ||
    !EXACT.test(version) ||
    pnpm.specifier !== version
  ) {
    throw new Error(
      `the lockfile environment document must pin only pnpm, with an exact specifier equal to its version (found ${JSON.stringify(env)})`,
    );
  }
  const doc = documents[0];
  const packages = isRecord(doc) ? doc.packages : undefined;
  if (!isRecord(packages) || !(`pnpm@${version}` in packages)) {
    throw new Error(`the lockfile environment document has no pnpm@${version} package`);
  }
  return version;
}

/**
 * The root package.json must pin the pnpm of the lockfile environment document exactly:
 * `packageManager` is `pnpm@<x.y.z>` (no range, no hash), and `devEngines.packageManager`, which
 * pnpm and pnpm/action-setup prefer over it and accept as a range, is absent or the same exact
 * version. Otherwise a range could make them install a pnpm the age check never saw.
 */
export function packageManagerProblems(root: string, lockfile: string): string[] {
  const text = readHeadFile(root, 'package.json');
  if (text === null) return ['the head has no root package.json: packageManager must pin pnpm'];
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch {
    return ['package.json is not valid JSON'];
  }
  if (!isRecord(manifest)) return ['package.json is not a JSON object'];
  const problems: string[] = [];
  const env = environmentPnpmVersion(lockfile);
  const { packageManager, devEngines } = manifest;
  const pinned =
    typeof packageManager === 'string' ? /^pnpm@(\d+\.\d+\.\d+)$/.exec(packageManager) : null;
  if (pinned === null) {
    problems.push(
      `package.json sets packageManager to ${JSON.stringify(packageManager)}: it must be exactly pnpm@<major.minor.patch>, no range and no hash`,
    );
  } else if (pinned[1] !== env) {
    problems.push(
      `package.json pins pnpm@${pinned[1]} but the lockfile environment document has pnpm ${env}`,
    );
  }
  if (devEngines !== undefined) {
    const wanted = isRecord(devEngines) ? devEngines.packageManager : null;
    const exact =
      isRecord(wanted) &&
      Object.keys(wanted).every((k) => k === 'name' || k === 'version' || k === 'onFail') &&
      wanted.name === 'pnpm' &&
      wanted.version === env;
    if (wanted !== undefined && !exact) {
      problems.push(
        `package.json sets devEngines${isRecord(devEngines) ? '.packageManager' : ''} to ${JSON.stringify(wanted ?? devEngines)}: it must be absent or {"name": "pnpm", "version": "${env}"}`,
      );
    }
  }
  return problems;
}

function globToRegExp(glob: string): RegExp {
  const source = glob
    .replace(/^\.\//, '')
    .replace(/\/+$/, '')
    .split('**/')
    .map((part) =>
      part
        .split('**')
        .map((piece) =>
          piece
            .split('*')
            .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
            .join('[^/]*'),
        )
        .join('.*'),
    )
    .join('(?:.*/)?');
  return new RegExp(`^${source}$`);
}

function packageDirs(root: string, rel = ''): string[] {
  const dirs: string[] = [];
  for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules')
      continue;
    const dir = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (existsSync(join(root, dir, 'package.json'))) dirs.push(dir);
    dirs.push(...packageDirs(root, dir));
  }
  return dirs;
}

/** The workspace's own packages (name -> directory), from the `packages:` globs of pnpm-workspace.yaml (`*`, `**`, `!` negation). */
export function workspaceNames(root: string): Map<string, string> {
  const names = new Map<string, string>();
  const text = readHeadFile(root, 'pnpm-workspace.yaml');
  if (text === null) return names; // no workspace file: nothing is exempt
  const config = parsePlainYaml(text, 'pnpm-workspace.yaml');
  const patterns = isRecord(config) ? config.packages : undefined;
  if (!Array.isArray(patterns)) return names;
  const globs = patterns.filter((p): p is string => typeof p === 'string');
  const include = globs.filter((g) => !g.startsWith('!')).map(globToRegExp);
  const exclude = globs.filter((g) => g.startsWith('!')).map((g) => globToRegExp(g.slice(1)));
  for (const dir of packageDirs(root)) {
    if (!include.some((r) => r.test(dir)) || exclude.some((r) => r.test(dir))) continue;
    const { name } = JSON.parse(readHeadFile(root, `${dir}/package.json`) ?? '{}') as {
      name?: string;
    };
    if (typeof name === 'string') names.set(name, dir);
  }
  return names;
}


/** `pnpm-lock.yaml` (lockfile v9, as pnpm 10 and 12 write it). */
export const pnpmLockfile: LockfileReader = {
  file: 'pnpm-lock.yaml',
  configProblems: registryConfigProblems,
  open(headDir) {
    const options = { workspace: workspaceNames(headDir) };
    return {
      entries: (text) => lockEntries(text, options),
      lockProblems: (headLock) => packageManagerProblems(headDir, headLock),
    };
  },
};
