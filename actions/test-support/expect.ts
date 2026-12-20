/**
 * A small subset of the vitest API on top of `node:test` and `node:assert`, so the tests ported
 * from the per-repository scripts keep their shape and `.github` needs no dev toolchain.
 * Covers only what those tests use: describe/it/it.each/afterEach, expect (with `.not`,
 * `.resolves`, `.rejects`) and vi.fn/spyOn/stubGlobal. Mocks are restored after every test.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it as nodeIt } from 'node:test';
import { format, isDeepStrictEqual } from 'node:util';

export { afterEach, describe };

type Rows = readonly unknown[];

export const it = Object.assign(nodeIt, {
  each:
    (rows: Rows) =>
    (name: string, fn: (...args: any[]) => unknown): void => {
      for (const row of rows) {
        const args = Array.isArray(row) ? row : [row];
        nodeIt(format(name, ...args).split('\n')[0]?.slice(0, 100) ?? name, () => fn(...args));
      }
    },
});

// ---- asymmetric matchers ----

class Asymmetric {
  readonly test: (actual: unknown) => boolean;
  constructor(test: (actual: unknown) => boolean) {
    this.test = test;
  }
}

function equals(actual: unknown, expected: unknown): boolean {
  if (expected instanceof Asymmetric) return expected.test(actual);
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((value, i) => equals(actual[i], value))
    );
  }
  if (expected instanceof Map) {
    return (
      actual instanceof Map &&
      actual.size === expected.size &&
      [...expected].every(([key, value]) => actual.has(key) && equals(actual.get(key), value))
    );
  }
  if (typeof expected === 'object' && expected !== null && !(expected instanceof Date)) {
    if (typeof actual !== 'object' || actual === null || Array.isArray(actual)) return false;
    const defined = (o: object) =>
      Object.entries(o)
        .filter(([, v]) => v !== undefined)
        .map(([k]) => k)
        .sort();
    const a = defined(actual);
    const e = defined(expected);
    return (
      isDeepStrictEqual(a, e) &&
      e.every((key) =>
        equals((actual as Record<string, unknown>)[key], (expected as Record<string, unknown>)[key]),
      )
    );
  }
  return isDeepStrictEqual(actual, expected);
}

// ---- mocks ----

type Fn = (...args: any[]) => any;
export interface Mock<T extends Fn = Fn> {
  (...args: Parameters<T>): ReturnType<T>;
  mock: { calls: Parameters<T>[] };
  mockClear(): void;
  mockImplementation(impl: T): Mock<T>;
  mockRestore(): void;
}

const restorers: Array<() => void> = [];

function makeMock<T extends Fn>(impl: T | undefined, restore?: () => void): Mock<T> {
  let current = impl;
  const mock = ((...args: Parameters<T>) => {
    mock.mock.calls.push(args);
    return current?.(...args);
  }) as Mock<T>;
  mock.mock = { calls: [] };
  mock.mockClear = () => {
    mock.mock.calls.length = 0;
  };
  mock.mockImplementation = (next) => {
    current = next;
    return mock;
  };
  mock.mockRestore = () => restore?.();
  return mock;
}

export const vi = {
  fn<T extends Fn = Fn>(impl?: T): Mock<T> {
    return makeMock(impl);
  },
  spyOn(object: any, key: string): Mock {
    const original = object[key];
    const mock = makeMock(original.bind(object), () => {
      object[key] = original;
    });
    object[key] = mock;
    restorers.push(mock.mockRestore);
    return mock;
  },
  stubGlobal(name: string, value: unknown): void {
    const g = globalThis as Record<string, unknown>;
    const original = g[name];
    g[name] = value;
    restorers.push(() => {
      g[name] = original;
    });
  },
  unstubAllGlobals(): void {
    vi.restoreAllMocks();
  },
  stubEnv(name: string, value: string): void {
    const original = process.env[name];
    process.env[name] = value;
    restorers.push(() => {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    });
  },
  unstubAllEnvs(): void {
    vi.restoreAllMocks();
  },
  restoreAllMocks(): void {
    while (restorers.length > 0) restorers.pop()?.();
  },
};

afterEach(() => vi.restoreAllMocks());

// ---- expect ----

class Matchers {
  private readonly actual: unknown;
  private readonly message: string | undefined;
  private readonly negate: boolean;
  constructor(actual: unknown, message: string | undefined, negate: boolean) {
    this.actual = actual;
    this.message = message;
    this.negate = negate;
  }

  check(pass: boolean, description: string): void {
    const ok = this.negate ? !pass : pass;
    if (!ok) {
      assert.fail(
        `${this.message === undefined ? '' : `${this.message}: `}expected ${format('%O', this.actual)} ${this.negate ? 'not ' : ''}${description}`,
      );
    }
  }

  get not(): Matchers {
    return new Matchers(this.actual, this.message, !this.negate);
  }
  toBe(expected: unknown): void {
    this.check(Object.is(this.actual, expected), `to be ${format('%O', expected)}`);
  }
  toEqual(expected: unknown): void {
    this.check(equals(this.actual, expected), `to equal ${format('%O', expected)}`);
  }
  toBeDefined(): void {
    this.check(this.actual !== undefined, 'to be defined');
  }
  toBeUndefined(): void {
    this.check(this.actual === undefined, 'to be undefined');
  }
  toBeNull(): void {
    this.check(this.actual === null, 'to be null');
  }
  toBeGreaterThan(n: number): void {
    this.check((this.actual as number) > n, `to be greater than ${n}`);
  }
  toHaveLength(n: number): void {
    this.check((this.actual as { length: number }).length === n, `to have length ${n}`);
  }
  toContain(item: unknown): void {
    const actual = this.actual;
    const has =
      typeof actual === 'string'
        ? actual.includes(item as string)
        : (actual as unknown[]).some((value) => equals(value, item));
    this.check(has, `to contain ${format('%O', item)}`);
  }
  toMatch(pattern: RegExp | string): void {
    const text = this.actual as string;
    this.check(typeof pattern === 'string' ? text.includes(pattern) : pattern.test(text), `to match ${String(pattern)}`);
  }
  toThrow(expected?: string | RegExp): void {
    let thrown: unknown;
    let didThrow = false;
    try {
      (this.actual as () => unknown)();
    } catch (error) {
      didThrow = true;
      thrown = error;
    }
    this.checkThrown(didThrow, thrown, expected);
  }
  checkThrown(didThrow: boolean, thrown: unknown, expected?: string | RegExp): void {
    const text = thrown instanceof Error ? thrown.message : String(thrown);
    const matches =
      didThrow &&
      (expected === undefined ||
        (typeof expected === 'string' ? text.includes(expected) : expected.test(text)));
    this.check(matches, `to throw${expected === undefined ? '' : ` ${String(expected)}`} (got ${didThrow ? text : 'no error'})`);
  }
  toHaveBeenCalled(): void {
    this.check((this.actual as Mock).mock.calls.length > 0, 'to have been called');
  }
  toHaveBeenCalledTimes(n: number): void {
    this.check((this.actual as Mock).mock.calls.length === n, `to have been called ${n} times`);
  }
  toHaveBeenCalledWith(...args: unknown[]): void {
    this.check(
      (this.actual as Mock).mock.calls.some((call) => equals(call, args)),
      `to have been called with ${format('%O', args)}`,
    );
  }

  get resolves(): AsyncMatchers {
    return new AsyncMatchers(this.actual, this.message, this.negate, 'resolves');
  }
  get rejects(): AsyncMatchers {
    return new AsyncMatchers(this.actual, this.message, this.negate, 'rejects');
  }
}

class AsyncMatchers {
  private readonly promise: unknown;
  private readonly message: string | undefined;
  private readonly negate: boolean;
  private readonly mode: 'resolves' | 'rejects';
  constructor(
    promise: unknown,
    message: string | undefined,
    negate: boolean,
    mode: 'resolves' | 'rejects',
  ) {
    this.promise = promise;
    this.message = message;
    this.negate = negate;
    this.mode = mode;
  }

  async toThrow(expected?: string | RegExp): Promise<void> {
    if (this.mode !== 'rejects') throw new Error('toThrow needs .rejects');
    let didThrow = false;
    let thrown: unknown;
    try {
      await (this.promise as Promise<unknown>);
    } catch (error) {
      didThrow = true;
      thrown = error;
    }
    new Matchers(undefined, this.message, this.negate).checkThrown(didThrow, thrown, expected);
  }
}

function expectFn(actual: unknown, message?: string): Matchers {
  return new Matchers(actual, message, false);
}

export const expect = Object.assign(expectFn, {
  objectContaining: (subset: Record<string, unknown>) =>
    new Asymmetric(
      (actual) =>
        typeof actual === 'object' &&
        actual !== null &&
        Object.entries(subset).every(([key, value]) => equals((actual as Record<string, unknown>)[key], value)),
    ),
  stringContaining: (text: string) =>
    new Asymmetric((actual) => typeof actual === 'string' && actual.includes(text)),
});
