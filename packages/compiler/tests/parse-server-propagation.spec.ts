// @vitest-environment node
/**
 * A TypeScript server failure reaches the caller of every compiler entry point, whatever catches lie on the way. The
 * mocked servers answer for real; a clean run counts the requests an entry makes (parses, error-position requests and
 * the type-check server's requests other than a release), then each request in turn fails once
 * while every other one is answered, and each run must end in ParseServerError. Failing only once matters: a catch
 * that swallowed the failure would otherwise meet it again later, outside any catch, and hide the defect.
 */
import { describe, it, expect, vi, onTestFinished } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ScriptKind } from 'typescript7/ast';

const state = vi.hoisted(() => ({ counting: false, requests: 0, checks: 0, failAt: 0, transpiles: 0, servers: [] as { close(): void }[] }));

vi.mock('typescript7/sync', async (importOriginal) =>
{
    const real = await importOriginal<typeof import('typescript7/sync')>();
    return {
        ...real,
        // Every member of the real API, but parses and type-check requests are counted and can fail.
        API: class
        {
            constructor(options: ConstructorParameters<typeof real.API>[0])
            {
                const api = new real.API(options);
                state.servers.push(api);
                if (options !== undefined && 'fs' in options && options.fs !== undefined)
                {
                    // The type-check server: every request its snapshots and programs send goes through this one call.
                    // A release is left out: a checker that cannot release has nothing left to release.
                    const client = (api as unknown as { client: { apiRequest(method: string, params: unknown): unknown } }).client;
                    const send = client.apiRequest.bind(client);
                    client.apiRequest = (method: string, params: unknown): unknown =>
                    {
                        if (state.counting && method !== 'release')
                        {
                            state.checks++;
                            if (++state.requests === state.failAt)
                            {
                                throw new Error('server gone');
                            }
                        }
                        return send(method, params);
                    };
                }
                const parse = (member: 'createSourceFile' | 'transpileModule') => (...args: unknown[]): unknown =>
                {
                    if (member === 'transpileModule')
                    {
                        state.transpiles++;
                    }
                    if (state.counting && ++state.requests === state.failAt)
                    {
                        throw new Error('server gone');
                    }
                    return (api[member] as (...a: unknown[]) => unknown)(...args);
                };
                const intercepted = new Map<PropertyKey, unknown>([['createSourceFile', parse('createSourceFile')], ['transpileModule', parse('transpileModule')]]);
                return new Proxy(api, { get: (target, key) => (intercepted.has(key) ? intercepted.get(key) : Reflect.get(target, key)) });
            }
        }
    };
});

// Each slash after `}` or a comparison makes the walker ask the parser: at statement level, in a markup hole, in a
// hole nested in markup held by a declaration, and in an attribute. The import makes the Vite transform parse the
// compiled JavaScript for unused imports.
const COMPONENT = `import { mark } from './mark';
export component Child(props: { s: string; n: number })
{
    function local() { mark(); }
    /x/.test(props.s);
    const badge = props.n > 1 ? <b>{ props.n > /y/.test(props.s) ? 'many' : 'one' }</b> : null;
    <section>
        <p>{ props.n > /x/.test(props.s) ? 'a' : 'b' }</p>
        <i title={ props.n > /t/.test(props.s) ? 'x' : 'y' }>{ badge }</i>
    </section>
}`;

const PARENT = `import { Child } from './child.azeroth';
export component Parent
{
    <Child s={42} n={1} />
}`;

// A declaration named like an operator with a malformed tail: its slice is asked for its parse-error positions.
const MALFORMED = `export component Tail()
{
    state count = 0;
    effect { state as + 1; }
    <p>{ count }</p>
}`;

const readFile = (file: string): string | undefined => (file.replace(/\\/g, '/').endsWith('/proj/child.azeroth') ? COMPONENT : undefined);

type Entry = (load: typeof fresh) => Promise<unknown>;

/** Fresh compiler modules, and a first parse so the server has started before the requests are counted. */
async function fresh(): Promise<{ ParseServerError: typeof import('../src/ts-parser.ts').ParseServerError }>
{
    // The modules about to be dropped would keep their servers until the process ends.
    for (const server of state.servers.splice(0))
    {
        server.close();
    }
    vi.resetModules();
    state.counting = false;
    const parser = await import('../src/ts-parser.ts');
    parser.parseSource('let warm = 1;', ScriptKind.TS);
    return parser;
}

/** A project folder holding the component, removed when the test ends. */
function project(): string
{
    const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'az-parse-server-')));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(path.join(dir, 'src'));
    writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
        compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', noEmit: true },
        include: ['src']
    }));
    writeFileSync(path.join(dir, 'src', 'Child.azeroth'), COMPONENT);
    return dir;
}

const ENTRIES: [string, string, Entry][] = [
    ['generateModule', 'native', async () => (await import('../src/codegen.ts')).generateModule(COMPONENT)],
    ['generateVirtualCode', 'native', async () => (await import('../src/project.ts')).generateVirtualCode(COMPONENT)],
    ['diagnoseModule', 'native', async () => (await import('../src/diagnostics.ts')).diagnoseModule(COMPONENT)],
    ['diagnoseModule on a malformed operator declaration', 'native', async () => (await import('../src/diagnostics.ts')).diagnoseModule(MALFORMED)],
    ['lintSource', 'native', async () => (await import('../src/lint.ts')).lintSource(COMPONENT)],
    ['the Vite transform', 'native', async () =>
    {
        const { azeroth } = await import('../src/vite.ts');
        const transform = azeroth({ typeCheck: false }).transform as unknown as (this: unknown, code: string, id: string) => Promise<unknown>;
        const ctx = { warn: (): void => undefined, error: (message: unknown): never => { throw new Error(String(message)); } };
        return transform.call(ctx, COMPONENT, '/Child.azeroth');
    }],
    ['the dependency scan', 'native', async () =>
    {
        const { azerothDepScanPlugin } = await import('../src/vite.ts');
        return azerothDepScanPlugin('.azeroth', false).load.handler(path.join(project(), 'src', 'Child.azeroth'));
    }],
    ['typeCheckModuleTS', 'native', async () =>
        (await import('../src/typecheck-ts.ts')).typeCheckModuleTS(PARENT, { fileName: '/proj/parent.azeroth', readFile })],
    ['the incremental checker', 'native', async () =>
    {
        const checker = (await import('../src/typecheck-ts.ts')).createIncrementalChecker({ readFile });
        checker.prime(['/proj/parent.azeroth', '/proj/child.azeroth']);
        checker.check('/proj/parent.azeroth', PARENT);
        // After an edit and after a disk notice, so the snapshot updates fail too.
        checker.check('/proj/parent.azeroth', PARENT.replace('n={1}', 'n={2}'));
        checker.invalidate('/proj/child.azeroth');
        return checker.check('/proj/parent.azeroth', PARENT);
    }],
    ['the Vite dev transform with the type check', 'native', async () =>
    {
        const { azeroth } = await import('../src/vite.ts');
        const plugin = azeroth();
        (plugin.configResolved as (resolved: { command: string }) => void)({ command: 'serve' });
        const transform = plugin.transform as unknown as (this: unknown, code: string, id: string) => Promise<unknown>;
        const ctx = { warn: (): void => undefined, error: (message: unknown): never => { throw new Error(String(message)); } };
        return transform.call(ctx, PARENT.replace('s={42}', "s='x'"), '/proj/parent.azeroth');
    }],
    ['the Vite build cycle end', 'native', async () =>
    {
        const { azeroth } = await import('../src/vite.ts');
        const plugin = azeroth();
        // As Rollup does, the context raises an Error carrying what it is given, the cause included.
        const raise = (raised: { message: string; cause?: unknown }): never =>
        {
            throw new Error(raised.message, { cause: raised.cause });
        };
        const ctx = { warn: (): void => undefined, error: raise };
        (plugin.buildStart as () => void).call(ctx);
        const transform = plugin.transform as unknown as (this: unknown, code: string, id: string) => Promise<unknown>;
        await transform.call(ctx, PARENT.replace('s={42}', "s='x'"), '/proj/parent.azeroth');
        try
        {
            return (plugin.buildEnd as (error?: Error) => void).call(ctx);
        }
        catch (error)
        {
            // The build error names the module; the server failure is its cause.
            throw (error as Error).cause ?? error;
        }
    }],
    ...['classic', 'native'].map((engine): [string, string, Entry] =>
        [`azeroth-tsc on the ${ engine } engine`, engine, async () =>
            (await import('../src/check/tsc.ts')).runTsc({ cwd: project(), write: () => undefined })])
];

describe('a parse-server failure', () =>
{
    it.each(ENTRIES)('reaches the caller of %s from every request it makes', async (_name, engine, run) =>
    {
        vi.stubEnv('AZEROTH_NATIVE_TS', engine === 'classic' ? '0' : '1');
        await fresh();
        state.counting = true;
        state.requests = 0;
        state.checks = 0;
        state.failAt = 0;
        await run(fresh);
        const requests = state.requests;
        expect(requests, 'the entry never asked the parser').toBeGreaterThan(0);
        // Every type-check entry must have asked the type-check server, or its sweep tests nothing of it.
        expect(state.checks > 0, 'whether the entry asked the type-check server').toBe(/typeCheck|checker|type check|cycle end/.test(_name));
        const escaped: string[] = [];
        for (let k = 1; k <= requests; k++)
        {
            const { ParseServerError } = await fresh();
            state.counting = true;
            state.requests = 0;
            state.failAt = k;
            try
            {
                await run(fresh);
                escaped.push(`request ${ k } of ${ requests }: returned normally`);
            }
            catch (error)
            {
                if (!(error instanceof ParseServerError))
                {
                    escaped.push(`request ${ k } of ${ requests }: threw ${ (error as Error).name }: ${ (error as Error).message }`);
                }
            }
        }
        expect(escaped).toEqual([]);
    }, 120_000);

    it('asks for error positions on the malformed operator declaration', async () =>
    {
        vi.stubEnv('AZEROTH_NATIVE_TS', '1');
        await fresh();
        state.transpiles = 0;
        (await import('../src/diagnostics.ts')).diagnoseModule(MALFORMED);
        expect(state.transpiles).toBeGreaterThan(0);
    });

    it('reaches the caller of azeroth-tsc\'s native backend when a projection fails inside its server', async () =>
    {
        vi.stubEnv('AZEROTH_NATIVE_TS', '1');
        const { ParseServerError } = await fresh();
        const { createNativeLsBackend } = await import('../src/check/native-project.ts');
        const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'az-parse-server-')));
        onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
        const root = dir.replace(/\\/g, '/');
        const main = `${ root }/main.azeroth.ts`;
        const backend = createNativeLsBackend({
            currentDirectory: root,
            configFileName: undefined,
            baseOptions: {},
            rootNames: () => [main],
            version: () => 1,
            virtualContent: (name) =>
            {
                if (name === main)
                {
                    return "import Child from './child.azeroth';\nexport const child = Child;\n";
                }
                if (name.endsWith('/child.azeroth.ts'))
                {
                    throw new ParseServerError(new Error('server gone'));
                }
                return undefined;
            }
        });
        expect(backend).not.toBeNull();
        expect(() => backend?.diagnosticsFor(main)).toThrow(ParseServerError);
        backend?.close();
    });
});
