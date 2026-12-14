// @vitest-environment node
//
// A build's type check never lets the build pass unchecked: a check that throws fails the build, naming the module it
// was checking, with every other module still checked and every finding reported; while the build is already failing,
// the error that fails it stays the reported one and the type check is a warning.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { azeroth } from '../src/vite.ts';
import { ParseServerError } from '../src/ts-parser.ts';

const state = vi.hoisted(() => ({
    calls: [] as string[],
    throws: new Map<string, unknown>(),
    findings: new Map<string, { code: string; severity: 'error'; message: string; start: number; end: number }[]>()
}));

vi.mock('../src/typecheck-ts.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../src/typecheck-ts.ts')>()),
    createIncrementalChecker: () => ({
        prime: (files: readonly string[]): void =>
        {
            state.calls.push(`prime ${ files.join(',') }`);
        },
        invalidate: (): void => undefined,
        check: (file: string): unknown[] =>
        {
            state.calls.push(`check ${ file }`);
            if (state.throws.has(file))
            {
                throw state.throws.get(file);
            }
            return state.findings.get(file) ?? [];
        }
    })
}));

const SOURCE = 'component C { state count = 0; <button onClick={() => count++}>x</button> }';
type Transform = (this: unknown, code: string, id: string) => Promise<unknown>;

beforeEach(() =>
{
    state.calls.length = 0;
    state.throws.clear();
    state.findings.clear();
});

/** One build cycle over A, B and C; what buildEnd warned and raised through the plugin context, and what it threw. */
async function cycle(err?: Error): Promise<{ warned: string[]; raised: unknown[]; thrown: unknown }>
{
    const warned: string[] = [];
    const raised: unknown[] = [];
    const ctx = { warn: (message: string): void => void warned.push(message), error: (message: unknown): void => void raised.push(message) };
    const plugin = azeroth();
    (plugin.buildStart as () => void).call(ctx);
    for (const id of ['/A.azeroth', '/B.azeroth', '/C.azeroth'])
    {
        await (plugin.transform as unknown as Transform).call(ctx, SOURCE, id);
    }
    // What buildEnd itself warns and raises: the transforms warn about the source on their own.
    warned.length = 0;
    raised.length = 0;
    let thrown: unknown;
    try
    {
        (plugin.buildEnd as (error?: Error) => void).call(ctx, err);
    }
    catch (error)
    {
        thrown = error;
    }
    return { warned, raised, thrown };
}

const finding = { code: 'azeroth/handler-type', severity: 'error' as const, message: 'Event handler must be a function', start: 0, end: 9 };
const failed = (file: string): string => `${ file } azeroth/type-check-failed: the type check threw while checking this module`;
const compileError = Object.assign(new Error('Unclosed <p>'), { name: 'CompileError' });

describe('azeroth() plugin - the type check of a build cycle', () =>
{
    it('primes the recorded modules once, then checks each once', async () =>
    {
        const { thrown } = await cycle();
        expect(thrown).toBeUndefined();
        expect(state.calls).toEqual(['prime /A.azeroth,/B.azeroth,/C.azeroth', 'check /A.azeroth', 'check /B.azeroth', 'check /C.azeroth']);
    });

    it.each([
        ['a TypeError', new TypeError('the checker broke'), 'TypeError: the checker broke'],
        ['a RangeError', new RangeError('Maximum call stack size exceeded'), 'RangeError: Maximum call stack size exceeded'],
        ['a CompileError', compileError, 'CompileError: Unclosed <p>'],
        ['a ParseServerError', new ParseServerError(new Error('the server stopped answering')), 'ParseServerError: AzerothJS could not'],
        ['a thrown string', 'not an error', 'not an error']
    ])('fails the build on %s from a module, naming it, and checks the rest', async (_name, error, text) =>
    {
        state.throws.set('/B.azeroth', error);
        const { thrown, raised, warned } = await cycle();
        expect(thrown).toBeInstanceOf(Error);
        const message = (thrown as Error).message;
        expect(message).toContain(failed('/B.azeroth'));
        expect(message).toContain('so the cause may be another');
        expect(message).toContain(text);
        expect(message).toContain('typeCheck: false');
        expect((thrown as Error).cause).toBe(error);
        expect(raised).toEqual([{ message, id: '/B.azeroth', cause: error }]);
        expect(warned).toEqual([]);
        expect(state.calls).toContain('check /C.azeroth');
    });

    it('reports the findings of the other modules together with the throw, counted apart', async () =>
    {
        const error = new TypeError('the checker broke');
        state.findings.set('/A.azeroth', [finding]);
        state.throws.set('/B.azeroth', error);
        state.findings.set('/C.azeroth', [finding]);
        const { thrown, raised } = await cycle();
        const message = (thrown as Error).message;
        expect(message).toMatch(/^2 type errors, 1 failed check:/);
        expect(message).toContain('/A.azeroth:1:0 azeroth/handler-type: Event handler must be a function');
        expect(message).toContain('/C.azeroth:1:0 azeroth/handler-type');
        expect(message).toContain(failed('/B.azeroth'));
        expect(raised).toEqual([{ message, id: '/A.azeroth', loc: { file: '/A.azeroth', line: 1, column: 0 }, cause: error }]);
    });

    it('fails the build on findings alone with no cause and no advice', async () =>
    {
        state.findings.set('/A.azeroth', [finding, finding]);
        const { thrown, raised } = await cycle();
        const message = (thrown as Error).message;
        expect(message).toMatch(/^2 type errors:/);
        expect(message).not.toContain('typeCheck: false');
        expect((thrown as Error).cause).toBeUndefined();
        expect(raised).toEqual([{ message, id: '/A.azeroth', loc: { file: '/A.azeroth', line: 1, column: 0 } }]);
    });
});

describe('azeroth() plugin - a build cycle that is already failing', () =>
{
    it.each([
        ['a RangeError', new RangeError('Maximum call stack size exceeded')],
        ['a ParseServerError', new ParseServerError(new Error('the server stopped answering'))]
    ])('keeps the build\'s own error and warns with the type check, %s included', async (_name, error) =>
    {
        state.throws.set('/B.azeroth', error);
        state.findings.set('/C.azeroth', [finding]);
        const { thrown, raised, warned } = await cycle(new Error('some compile failure'));
        expect(thrown).toBeUndefined();
        expect(raised).toEqual([]);
        expect(warned).toHaveLength(1);
        expect(warned[0]).toMatch(/^azeroth\/type-check \(deferred while the build is failing\): 1 type error, 1 failed check:/);
        expect(warned[0]).toContain(failed('/B.azeroth'));
        expect(warned[0]).toContain('/C.azeroth:1:0 azeroth/handler-type');
        expect(warned[0]).not.toContain('typeCheck: false');
    });

    it('leaves out a module the compile already refused', async () =>
    {
        state.throws.set('/B.azeroth', compileError);
        const { thrown, raised, warned } = await cycle(new Error('Unclosed <p>'));
        expect([thrown, raised, warned]).toEqual([undefined, [], []]);
        state.findings.set('/C.azeroth', [finding]);
        const second = await cycle(new Error('Unclosed <p>'));
        expect(second.warned).toHaveLength(1);
        expect(second.warned[0]).not.toContain('/B.azeroth');
    });
});
