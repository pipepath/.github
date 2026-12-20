import { describe, expect, it, vi } from './expect.ts';

const fails = (fn: () => void) => {
  try {
    fn();
  } catch {
    return true;
  }
  return false;
};

describe('the assertion helper itself (a helper that cannot fail would make every test pass)', () => {
  it('fails when an assertion is false', () => {
    expect(fails(() => expect(1).toBe(2))).toBe(true);
    expect(fails(() => expect({ a: 1 }).toEqual({ a: 2 }))).toBe(true);
    expect(fails(() => expect([1]).toEqual([1, 2]))).toBe(true);
    expect(fails(() => expect('abc').toContain('d'))).toBe(true);
    expect(fails(() => expect(() => undefined).toThrow())).toBe(true);
    expect(fails(() => expect(() => { throw new Error('x'); }).toThrow('y'))).toBe(true);
    expect(fails(() => expect(1).not.toBe(1))).toBe(true);
    expect(fails(() => expect(vi.fn()).toHaveBeenCalled())).toBe(true);
  });

  it('compares like toEqual: undefined properties are ignored, extra defined ones are not', () => {
    expect({ a: 1, b: undefined }).toEqual({ a: 1 });
    expect(fails(() => expect({ a: 1, b: 2 }).toEqual({ a: 1 }))).toBe(true);
    expect(new Map([['a', 1]])).toEqual(new Map([['a', 1]]));
    expect(fails(() => expect(new Map([['a', 1]])).toEqual(new Map()))).toBe(true);
    expect({ a: { b: 1, c: 2 } }).toEqual({ a: expect.objectContaining({ b: 1 }) });
  });

  it('rejects: passes only when the promise rejects with the message', async () => {
    await expect(Promise.reject(new Error('boom'))).rejects.toThrow('boom');
    let failed = false;
    try {
      await expect(Promise.resolve(1)).rejects.toThrow('boom');
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
  });

  it('restores spies after each test', () => {
    const original = console.log;
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(console.log).not.toBe(original);
    vi.restoreAllMocks();
    expect(console.log).toBe(original);
  });
});
