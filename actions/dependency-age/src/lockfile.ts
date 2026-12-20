import type { LockEntry, Lookup } from './core.ts';

/**
 * One kind of lockfile the gate can read. To support another one (for example `yarn.lock`), add a
 * module that exports a reader and list it in `READERS`; `main` and the age check do not change.
 */
export interface LockfileReader {
  /** The file name at the repository root (or, for a reader that accepts a path, the path chosen). */
  file: string;
  /** The registry lookup of this lockfile's ecosystem; the npm registry when absent. */
  lookup?(): Lookup;
  /**
   * Problems of the head checkout's configuration that would make the package manager install
   * from somewhere the age check does not look at (registry overrides). Read before anything else.
   */
  configProblems(headDir: string): string[];
  /** Opens the head checkout once; the returned parser reads both the base and the head lockfile. */
  open(headDir: string): {
    /** Registry entries of a lockfile's text. Throws on anything the package manager could read differently. */
    entries(text: string): LockEntry[];
    /** Further problems that need the head lockfile (for example the pinned package manager). */
    lockProblems(headLock: string): string[];
  };
}
