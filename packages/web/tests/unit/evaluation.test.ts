import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JsonValue } from '@e2e-dev/core';
import { compileEvaluation, decodeEvaluation, encodeArgument, pageFunctionSource, pageValueEncoder } from '../../src/evaluation.ts';

async function run(source: string, hasArgument: boolean, arg?: JsonValue): Promise<unknown> {
  return decodeEvaluation(await compileEvaluation(source, hasArgument)(encodeArgument(arg)));
}

describe('compileEvaluation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('runs a keepNames-compiled source that references __name', async () => {
    await expect(run('input=>{const pick=__name(key=>input[key],"pick");return pick("a")+pick("b")}', true, { a: 2, b: 40 }))
      .resolves.toBe(42);
  });

  it('gives the wrapped binding the name esbuild kept', async () => {
    await expect(run('() => __name(() => 1, "pick").name', false)).resolves.toBe('pick');
  });

  it('leaves a page global of any name visible to the source', async () => {
    vi.stubGlobal('result', 'page value');
    vi.stubGlobal('value', 'page value');
    vi.stubGlobal('arg', 'page value');
    await expect(run('[result, value, arg]', false)).resolves.toEqual(['page value', 'page value', 'page value']);
    await expect(run('(input) => [arg, input]', true, 'test value')).resolves.toEqual(['page value', 'test value']);
  });

  it('answers without a promise unless the source returns one or awaits, so a navigation it starts cannot discard the answer', async () => {
    const answer = (source: string) => compileEvaluation(source, false)(undefined);
    expect(answer('() => ({ then: 1 })')).toBe('{"ok":true,"value":[1,["then",1]]}');
    expect(answer('() => undefined')).toBe('{"ok":true}');
    for (const source of ['async () => 7', '() => ({ then: (resolve) => resolve(7) })', 'await Promise.resolve(7)', '() => { throw new Error("late") }']) {
      expect(answer(source)).toBeInstanceOf(Promise);
    }
    await expect(run('await Promise.resolve(7)', false)).resolves.toBe(7);
    await expect(run('() => ({ then: (resolve) => resolve(7) })', false)).resolves.toBe(7);
    await expect(run('() => { throw new Error("late") }', false)).rejects.toMatchObject({ code: 'EVALUATE_FAILED', message: 'late' });
  });

  it('reports a result that is not JSON by why', async () => {
    await expect(run('() => [1, undefined]', false)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'evaluate result must be JSON-safe, found undefined',
    });
  });
});

describe('pageValueEncoder', () => {
  const encodePageValue = pageValueEncoder();
  const roundTrip = (value: unknown) => decodeEvaluation(`{"ok":true,"value":${encodePageValue(value)!}}`);

  it.each([
    [{ a: [1, 'b', null, true], c: { d: -1.5 } }],
    ['tab\t "quoted" \\ \u0000 \u2028 \ud83d\ude00'],
    [[]],
    [{}],
    [JSON.parse('{"__proto__":{"admin":true}}') as JsonValue],
  ])('encodes text that decodes back to the value: %j', (value) => {
    expect(roundTrip(value)).toEqual(value);
  });

  it.each([
    ['NaN', Number.NaN, 'contains a non-finite number'],
    ['a Date', { when: new Date(0) }, 'must be JSON-safe'],
    ['a Map', [new Map()], 'must be JSON-safe'],
    ['an object with toJSON', new (class { toJSON() { return 1; } })(), 'must be JSON-safe'],
    ['a bigint', { id: 1n }, 'must be JSON-safe, found bigint'],
    ['a symbol', [Symbol('x')], 'must be JSON-safe, found symbol'],
    ['an undefined member', { missing: undefined }, 'must be JSON-safe, found undefined'],
    ['a function', () => 1, 'must be JSON-safe, found function'],
  ])('rejects %s', (_label, value, invalid) => {
    expect(() => encodePageValue(value)).toThrow(expect.objectContaining({ invalid }));
  });

  it('rejects a cycle and keeps a shared object shared', () => {
    const shared = { sku: 'a' };
    const [first, second] = roundTrip([shared, shared]) as JsonValue[];
    expect(first).toEqual({ sku: 'a' });
    expect(second).toBe(first);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => encodePageValue(cyclic)).toThrow(expect.objectContaining({ invalid: 'contains a cycle' }));
  });

  it('rejects a shared result that would hold too many values once each object counts at every place it appears', () => {
    let doubled: unknown = 0;
    for (let level = 0; level < 40; level++) doubled = [doubled, doubled];
    expect(() => roundTrip(doubled)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  });

  it('decodes a result nested deeper than the host stack allows recursion', () => {
    const depth = 20_000;
    const wire = `${'[1,["next",'.repeat(depth)}null${']]'.repeat(depth)}`;
    let node = decodeEvaluation(`{"ok":true,"value":${wire}}`) as { next: unknown } | null;
    let levels = 0;
    for (; node !== null; node = node.next as { next: unknown } | null) levels += 1;
    expect(levels).toBe(depth);
  });

  it('encodes a null-prototype object', () => {
    expect(roundTrip(Object.assign(Object.create(null), { sku: 'a' }))).toEqual({ sku: 'a' });
  });

  it('returns no text for an undefined root', () => {
    expect(encodePageValue(undefined)).toBeUndefined();
  });
});

describe('encodeArgument', () => {
  it('rejects a Proxy that is a Secret only on its first read', () => {
    let brandReads = 0;
    const flipping = new Proxy({ token: 'value' }, {
      get: (target, key) => (typeof key === 'symbol' && brandReads++ === 0 ? true : Reflect.get(target, key)),
    });
    expect(() => encodeArgument({ flipping })).toThrow(expect.objectContaining({ code: 'POLICY_DENIED' }));
  });
});

describe('pageFunctionSource', () => {
  it('evaluates an ordinary method with its argument', async () => {
    const functions = { add(value: number) { return value + 1; } };
    await expect(run(pageFunctionSource(functions.add), true, 41)).resolves.toBe(42);
  });

  it('evaluates an async method with its argument', async () => {
    const functions = { async add(value: number) { return value + 1; } };
    await expect(run(pageFunctionSource(functions.add), true, 41)).resolves.toBe(42);
  });
});
