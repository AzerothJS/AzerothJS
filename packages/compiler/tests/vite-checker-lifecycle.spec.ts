// @vitest-environment node
//
// A build's type check never lets the build pass unchecked: a check that throws fails the build, naming the module it
// was checking, with every other module still checked and every finding reported; while the build is already failing,
// the error that fails it stays the reported one and the type check is a warning. Every checker the plugin checks with is
// released: a build cycle's once its modules are checked, each dev server's own when that server closes.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { azeroth } from '../src/vite.ts';
import { ParseServerError } from '../src/ts-parser.ts';

const state = vi.hoisted(() => ({
    calls: [] as string[],
    made: 0,
    released: 0,
    // Which checker, by the order it was made, checked, was told of a change and was released.
    checkedBy: [] as number[],
    invalidatedBy: [] as number[],
    releasedIds: [] as number[],
    throws: new Map<string, unknown>(),
    findings: new Map<string, { code: string; severity: 'error'; message: string; start: number; end: number }[]>()
}));

vi.mock('../src/typecheck-ts.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../src/typecheck-ts.ts')>()),
    createIncrementalChecker: () =>
    {
        const id = ++state.made;
        return {
            prime: (files: readonly string[]): void =>
            {
                state.calls.push(`prime ${ files.join(',') }`);
            },
            invalidate: (): void =>
            {
                state.invalidatedBy.push(id);
            },
            check: (file: string): unknown[] =>
            {
                state.calls.push(`check ${ file }`);
                state.checkedBy.push(id);
                if (state.throws.has(file))
                {
                    throw state.throws.get(file);
                }
                return state.findings.get(file) ?? [];
            },
            dispose: (): void =>
            {
                state.released++;
                state.releasedIds.push(id);
            }
        };
    }
}));

const SOURCE = 'component C { state count = 0; <button onClick={() => count++}>x</button> }';
type Transform = (this: unknown, code: string, id: string) => Promise<unknown>;

beforeEach(() =>
{
    state.calls.length = 0;
    state.made = 0;
    state.released = 0;
    state.checkedBy.length = 0;
    state.invalidatedBy.length = 0;
    state.releasedIds.length = 0;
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

describe('azeroth() plugin - the checkers it makes are released', () =>
{
    it('releases a build cycle\'s checker once its modules are checked, also when a check threw', async () =>
    {
        await cycle();
        expect([state.made, state.released]).toEqual([1, 1]);
        state.throws.set('/B.azeroth', new TypeError('the checker broke'));
        await cycle();
        expect([state.made, state.released]).toEqual([2, 2]);
    });

    // A dev server's environments share its top-level config, as in Vite; a restarted server brings a new one.
    const serve = (): ReturnType<typeof azeroth> =>
    {
        const plugin = azeroth();
        (plugin.configResolved as (resolved: { root: string; command: string }) => void)({ root: '/azeroth-no-such-root', command: 'serve' });
        return plugin;
    };
    const server = (): Record<'client' | 'ssr' | 'config', object> =>
    {
        const config = {};
        return { client: { name: 'client', getTopLevelConfig: () => config }, ssr: { name: 'ssr', getTopLevelConfig: () => config }, config };
    };
    const hook = (plugin: ReturnType<typeof azeroth>, name: 'buildStart' | 'buildEnd', environment: object): void =>
    {
        (plugin[name] as (this: unknown) => void).call({ environment });
    };
    const transform = async (plugin: ReturnType<typeof azeroth>, environment: object, id: string): Promise<void> =>
    {
        const ctx = { environment, warn: (): void => undefined, error: (message: unknown): never => { throw new Error(String(message)); } };
        await (plugin.transform as unknown as Transform).call(ctx, SOURCE, id);
    };

    it('releases a dev checker a transform made, when the server closes', async () =>
    {
        const plugin = serve();
        const one = server();
        await transform(plugin, one.ssr, '/A.azeroth');
        expect([state.made, state.released]).toEqual([1, 0]);
        hook(plugin, 'buildEnd', one.client);
        expect(state.released).toBe(1);
    });

    it('releases the dev checker when its server closes, once', () =>
    {
        const plugin = serve();
        const one = server();
        hook(plugin, 'buildStart', one.client);
        hook(plugin, 'buildEnd', one.client);
        expect([state.made, state.released]).toEqual([1, 1]);
        hook(plugin, 'buildEnd', one.client);
        expect(state.released).toBe(1);
    });

    it('takes hooks called without a server for one server, with one checker released when it closes', async () =>
    {
        const plugin = serve();
        (plugin.buildStart as (this: unknown) => void).call({});
        await (plugin.transform as unknown as Transform).call({ warn: (): void => undefined, error: (message: unknown): never => { throw new Error(String(message)); } }, SOURCE, '/A.azeroth');
        (plugin.buildEnd as (this: unknown) => void).call({});
        expect([state.made, state.released, state.checkedBy]).toEqual([1, 1, [1]]);
    });

    it('keeps a restarted server\'s checker when the old server closes after the new one started', () =>
    {
        const plugin = serve();
        const old = server();
        const restarted = server();
        hook(plugin, 'buildStart', old.client);
        hook(plugin, 'buildStart', restarted.client);
        expect([state.made, state.released]).toEqual([2, 0]);
        hook(plugin, 'buildEnd', old.client);
        expect(state.releasedIds).toEqual([1]);
        hook(plugin, 'buildEnd', restarted.client);
        expect(state.releasedIds).toEqual([1, 2]);
    });

    it('keeps each server on its own checker while an old server\'s transforms land between a restart\'s hooks', async () =>
    {
        const plugin = serve();
        const old = server();
        const restarted = server();
        hook(plugin, 'buildStart', old.client);
        hook(plugin, 'buildStart', restarted.client);
        await transform(plugin, old.ssr, '/A.azeroth');
        await transform(plugin, restarted.client, '/B.azeroth');
        hook(plugin, 'buildEnd', old.client);
        expect(state.releasedIds).toEqual([1]);
        // The restarted server keeps the checker its buildStart primed.
        await transform(plugin, restarted.ssr, '/C.azeroth');
        expect([state.made, state.checkedBy]).toEqual([2, [1, 2, 2]]);
        hook(plugin, 'buildEnd', restarted.client);
        expect(state.releasedIds).toEqual([1, 2]);
    });

    it('checks nothing for a transform a server runs after it closed, and makes no checker for it', async () =>
    {
        // Vite still transforms for a closed server's SSR environment.
        const plugin = serve();
        const one = server();
        hook(plugin, 'buildStart', one.client);
        await transform(plugin, one.client, '/A.azeroth');
        hook(plugin, 'buildEnd', one.client);
        await transform(plugin, one.ssr, '/B.azeroth');
        expect([state.made, state.released, state.checkedBy]).toEqual([1, 1, [1]]);
    });

    it('makes no checker for an environment that starts after its server closed, and checks nothing for it', async () =>
    {
        // Vite starts the SSR environment at its first request, which can come after the server closed.
        const plugin = serve();
        const one = server();
        hook(plugin, 'buildStart', one.client);
        hook(plugin, 'buildEnd', one.client);
        hook(plugin, 'buildStart', one.ssr);
        await transform(plugin, one.ssr, '/A.azeroth');
        expect([state.made, state.checkedBy, state.releasedIds]).toEqual([1, [], [1]]);
    });

    it('keeps the server\'s checker when another of its environments starts, and primes it again', async () =>
    {
        const plugin = serve();
        const one = server();
        hook(plugin, 'buildStart', one.client);
        await transform(plugin, one.client, '/A.azeroth');
        hook(plugin, 'buildStart', one.ssr);
        await transform(plugin, one.ssr, '/B.azeroth');
        expect([state.made, state.checkedBy, state.calls.filter((call) => call.startsWith('prime')).length]).toEqual([1, [1, 1], 2]);
        hook(plugin, 'buildEnd', one.client);
        hook(plugin, 'buildEnd', one.ssr);
        expect(state.releasedIds).toEqual([1]);
    });

    it('keeps a checker a transform made, and primes it when its server starts', async () =>
    {
        const plugin = serve();
        const one = server();
        await transform(plugin, one.ssr, '/A.azeroth');
        hook(plugin, 'buildStart', one.client);
        expect([state.made, state.checkedBy, state.calls.filter((call) => call.startsWith('prime')).length]).toEqual([1, [1], 1]);
        hook(plugin, 'buildEnd', one.client);
        expect(state.releasedIds).toEqual([1]);
    });

    it.each(['add', 'change', 'unlink'])('tells what a watcher reports with %s only to the checker of its server', async (reported) =>
    {
        const plugin = serve();
        const old = server();
        const restarted = server();
        const notices: ((path: string) => void)[][] = [];
        for (const one of [old, restarted])
        {
            const heard: ((path: string) => void)[] = [];
            notices.push(heard);
            const watcher = { on: (event: string, fn: (path: string) => void): void => void (event === reported && heard.push(fn)) };
            await (plugin.configureServer as (server: object) => Promise<void>)({ config: one.config, watcher });
        }
        hook(plugin, 'buildStart', old.client);
        hook(plugin, 'buildStart', restarted.client);
        for (const notice of notices[1] ?? [])
        {
            notice('/A.azeroth');
        }
        expect(state.invalidatedBy).toEqual([2]);
    });

    it('leaves the checker of a failed restart, which nothing checked with, to that server', async () =>
    {
        // The failed server never closes; its buildStart only primed its checker, which holds nothing on the server.
        const plugin = serve();
        const old = server();
        const failed = server();
        hook(plugin, 'buildStart', old.client);
        hook(plugin, 'buildStart', failed.client);
        await transform(plugin, old.client, '/A.azeroth');
        hook(plugin, 'buildEnd', old.client);
        expect([state.made, state.checkedBy, state.releasedIds]).toEqual([2, [1], [1]]);
    });

    it('releases a checker a transform made after its server\'s checker was released, when that server closes', async () =>
    {
        const plugin = serve();
        const first = server();
        const second = server();
        hook(plugin, 'buildStart', first.client);
        hook(plugin, 'buildEnd', first.client);
        await transform(plugin, second.ssr, '/A.azeroth');
        expect([state.made, state.released]).toEqual([2, 1]);
        hook(plugin, 'buildEnd', second.client);
        expect(state.released).toBe(2);
    });
});
