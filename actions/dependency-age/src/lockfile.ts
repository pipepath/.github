import type { AgeProblem, LockEntry } from './core.ts';

/**
 * One kind of lockfile the gate can read. To support another one (for example `yarn.lock`), add a
 * module that exports a reader and list it in `READERS`; `main` and the age check do not change.
 */
export interface LockfileReader {
  /** The file name at the repository root. */
  file: string;
  /**
   * Problems of the head checkout's configuration that would make the package manager install
   * from somewhere the age check does not look at (registry overrides). Read before anything else.
   */
  configProblems(headDir: string): string[];
  /**
   * Entries of the head lockfile that are new or changed against the base; `addedEntries` of
   * `core.ts` when absent.
   */
  added?(base: LockEntry[], head: LockEntry[]): LockEntry[];
  /**
   * The age (and integrity) check of this lockfile's ecosystem; `checkAges` over the npm registry
   * when absent. Receives the main clock.
   */
  check?(entries: LockEntry[], now: Date): Promise<AgeProblem[]>;
  /** Opens the head checkout once; the returned parser reads both the base and the head lockfile. */
  open(headDir: string): {
    /** Registry entries of a lockfile's text. Throws on anything the package manager could read differently. */
    entries(text: string): LockEntry[];
    /** Further problems that need the head lockfile (for example the pinned package manager). */
    lockProblems(headLock: string): string[];
  };
}
