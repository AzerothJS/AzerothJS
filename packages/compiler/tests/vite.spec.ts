// @vitest-environment node
//
// Coverage for the azeroth() Vite plugin's diagnostic severity routing: error-severity
// diagnostics FAIL the build (this.error), warning-severity diagnostics surface as warnings
// (this.warn) and let the build proceed, and non-.azeroth files pass through untouched. The
// transform is invoked directly with a mock plugin context (the real Rollup/Vite context's
// error() throws; warn() reports) - the error path short-circuits before any vite import.
import { describe, it, expect, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { azeroth } from '@azerothjs/compiler';
import { azerothDepScanPlugin } from '../src/vite.ts';

type TransformFn = (this: unknown, code: string, id: string) => Promise<unknown>;

function transformOf(): TransformFn
{
    return azeroth().transform as unknown as TransformFn;
}

describe('azeroth() plugin - diagnostic severity routing', () =>
{
    it('FAILS the build for an error-severity diagnostic (a handler that runs at setup)', async () =>
    {
        // typeCheck off isolates the semantic-diagnostic gate; with it on, the same handler is
        // caught one step earlier as a type error (covered in the type-check gate suite below).
        const transform = azeroth({ typeCheck: false }).transform as unknown as TransformFn;
        const ctx =
        {
            warn: vi.fn(),
            error: (message: unknown): never =>
            {
                throw new Error(typeof message === 'string' ? message : String(message));
            }
        };
        const source = 'component C { state n = 0; <button onClick={ n++ }>x</button> }';
        await expect(transform.call(ctx, source, '/X.azeroth')).rejects.toThrow(/runs at setup/);
        // An error is not also reported as a warning.
        expect(ctx.warn).not.toHaveBeenCalled();
    });

    it('fails the build on a misspelled option, with the type check off too, and passes the option spelled right', async () =>
    {
        const transform = azeroth({ typeCheck: false }).transform as unknown as TransformFn;
        const ctx =
        {
            warn: vi.fn(),
            error: (message: unknown): never =>
            {
                throw new Error(String(message));
            }
        };
        const source = 'component C { state q = 1; effect (q) with { skipInitail: true } { void q; } <p>{ q }</p> }';
        await expect(transform.call(ctx, source, '/X.azeroth')).rejects.toThrow(/^azeroth\/unknown-option: Unknown option 'skipInitail' for `effect \(\.\.\.\)`\./);
        await expect(transform.call(ctx, source.replace('skipInitail', 'skipInitial'), '/X.azeroth')).resolves.toBeTruthy();
        await expect(transform.call(ctx, 'component C { state q = { page: 1 }; state a = 1 with { q.page }; <p>{ a }</p> }', '/X.azeroth')).rejects.toThrow(/^azeroth\/syntax: Syntax error in the options of `state`\./);
    });

    it('reports a warning-severity diagnostic without failing the build', async () =>
    {
        const transform = transformOf();
        const warnings: string[] = [];
        const ctx =
        {
            warn: (message: string): void =>
            {
                warnings.push(message);
            },
            error: (message: unknown): never =>
            {
                throw new Error(String(message));
            }
        };
        const source = 'component C { derived d = 1 + 2; <p>{d}</p> }';
        await expect(transform.call(ctx, source, '/X.azeroth')).resolves.toBeTruthy();
        expect(warnings.some((w) => w.includes('azeroth/constant-derived'))).toBe(true);
    });

    it('passes non-.azeroth files through untouched', async () =>
    {
        const transform = transformOf();
        const ctx = { warn: vi.fn(), error: vi.fn() };
        const result = await transform.call(ctx, 'const x = 1;', '/x.ts');
        expect(result).toBeNull();
    });
});

describe('azeroth() plugin - markup indentation', () =>
{
    // The <p> sits at six spaces under a four-space root; the default step of four wants eight.
    const SOURCE = 'export default component Card()\n{\n    <div>\n      <p>text</p>\n    </div>\n}\n';

    interface Warned
    {
        message: string;
        position: { line: number; column: number } | undefined;
    }

    const indentWarnings = async (transform: TransformFn): Promise<Warned[]> =>
    {
        const warnings: Warned[] = [];
        const ctx =
        {
            warn: (message: string, position?: { line: number; column: number }): void =>
            {
                warnings.push({ message, position });
            },
            error: (message: unknown): never =>
            {
                throw new Error(String(message));
            }
        };
        await expect(transform.call(ctx, SOURCE, '/Card.azeroth')).resolves.toBeTruthy();
        return warnings.filter((w) => w.message.startsWith('azeroth/markup-indent'));
    };

    it('warns about an under-indented tag by default, at its line and column', async () =>
    {
        expect(await indentWarnings(transformOf())).toEqual([
            { message: 'azeroth/markup-indent: Expected an indent of 8 spaces, found 6.', position: { line: 4, column: 0 } }
        ]);
    });

    it('says nothing about indentation when markupIndent is 0', async () =>
    {
        const transform = azeroth({ markupIndent: 0 }).transform as unknown as TransformFn;
        expect(await indentWarnings(transform)).toEqual([]);
    });
});

describe('azeroth() plugin - type-check gate (on by default)', () =>
{
    // `onClick={count}` is a TYPE-ONLY error: count is a number, not a function. The syntactic
    // guard cannot catch it (a bare identifier read is not assignment/++/call), so only the real
    // type-check gate rejects it.
    const TYPE_UNSAFE = 'component C { state count = 0; <button onClick={ count }>x</button> }';
    const throwingCtx = (): { warn: ReturnType<typeof vi.fn>; error: (m: unknown) => never } => (
        {
            warn: vi.fn(),
            error: (message: unknown): never =>
            {
                // The real host accepts a string or an object carrying { message, id, loc };
                // either way it throws its own error built from the message text.
                const text = typeof message === 'object' && message !== null && 'message' in message
                    ? String((message).message)
                    : String(message);
                throw new Error(text);
            }
        });

    it('DEV SERVER: fails inline at the transform that touched the file', async () =>
    {
        const plugin = azeroth();
        (plugin.configResolved as (r: { command?: string }) => void)({ command: 'serve' });
        const transform = plugin.transform as unknown as TransformFn;
        await expect(transform.call(throwingCtx(), TYPE_UNSAFE, '/X.azeroth')).rejects.toThrow(/azeroth\/handler-type/);
    });

    it('BUILD: the transform records, and buildEnd fails the cycle with the located finding', async () =>
    {
        const plugin = azeroth();
        const ctx = throwingCtx();
        (plugin.buildStart as () => void).call(ctx);
        const transform = plugin.transform as unknown as TransformFn;
        // The type-unsafe module COMPILES here - the check is deferred to the cycle end.
        await expect(transform.call(ctx, TYPE_UNSAFE, '/X.azeroth')).resolves.toBeTruthy();
        // The cycle end reports the finding, located, with a code frame, and rethrows.
        expect(() => (plugin.buildEnd as (e?: Error) => void).call(ctx))
            .toThrow(/X\.azeroth:1:49 azeroth\/handler-type[\s\S]*\^/);
    });

    it('BUILD: two broken modules surface as ONE error carrying BOTH findings', async () =>
    {
        const plugin = azeroth();
        const ctx = throwingCtx();
        (plugin.buildStart as () => void).call(ctx);
        const transform = plugin.transform as unknown as TransformFn;
        await transform.call(ctx, TYPE_UNSAFE, '/A.azeroth');
        await transform.call(ctx, TYPE_UNSAFE, '/B.azeroth');
        expect(() => (plugin.buildEnd as (e?: Error) => void).call(ctx))
            .toThrow(/2 type errors:[\s\S]*A\.azeroth:1:49[\s\S]*B\.azeroth:1:49/);
    });

    it('BUILD: with the build already failing, findings become one warning and nothing throws', () =>
    {
        const plugin = azeroth();
        const warnings: string[] = [];
        const ctx = { warn: (m: string): void =>
        {
            warnings.push(m);
        }, error: throwingCtx().error };
        (plugin.buildStart as () => void).call(ctx);
        const transform = plugin.transform as unknown as TransformFn;
        void transform.call(ctx, TYPE_UNSAFE, '/X.azeroth');
        (plugin.buildEnd as (e?: Error) => void).call(ctx, new Error('some compile failure'));
        expect(warnings.join('\n')).toMatch(/azeroth\/type-check \(deferred[\s\S]*X\.azeroth:1:49/);
    });

    it('compiles the same type-unsafe handler when typeCheck is explicitly off, and the cycle end says nothing', async () =>
    {
        const plugin = azeroth({ typeCheck: false });
        const ctx = throwingCtx();
        (plugin.buildStart as () => void).call(ctx);
        const transform = plugin.transform as unknown as TransformFn;
        await expect(transform.call(ctx, TYPE_UNSAFE, '/X.azeroth')).resolves.toBeTruthy();
        ctx.warn.mockClear();
        expect(() => (plugin.buildEnd as (e?: Error) => void).call(ctx)).not.toThrow();
        expect(ctx.warn).not.toHaveBeenCalled();
    });

    it('compiles a well-typed handler, and the cycle end stays quiet', async () =>
    {
        const plugin = azeroth();
        const ctx = throwingCtx();
        (plugin.buildStart as () => void).call(ctx);
        const transform = plugin.transform as unknown as TransformFn;
        const source = 'component C { state count = 0; <button onClick={() => count++}>x</button> }';
        await expect(transform.call(ctx, source, '/X.azeroth')).resolves.toBeTruthy();
        expect(() => (plugin.buildEnd as (e?: Error) => void).call(ctx)).not.toThrow();
    });

    it('BUILD: a query-variant import cannot evict the real source from the checked set', async () =>
    {
        // The eviction hazard: Vite hands a `?raw` transform its RE-PRESENTATION of the
        // module (a component-less string export), not the component source. Recorded under the
        // stripped key it would replace the real source, and a broken component imported both
        // ways would ship unchecked - order-dependently. Both orders must still fail.
        const rawified = `export default ${ JSON.stringify(TYPE_UNSAFE) };`;
        for (const order of [['bare', 'raw'], ['raw', 'bare']] as const)
        {
            const plugin = azeroth();
            const ctx = throwingCtx();
            (plugin.buildStart as () => void).call(ctx);
            const transform = plugin.transform as unknown as TransformFn;
            for (const kind of order)
            {
                await transform.call(ctx, kind === 'bare' ? TYPE_UNSAFE : rawified, kind === 'bare' ? '/X.azeroth' : '/X.azeroth?raw');
            }
            expect(() => (plugin.buildEnd as (e?: Error) => void).call(ctx))
                .toThrow(/azeroth\/handler-type/);
        }
    });

    it('BUILD: the caret sits ON the offending token', async () =>
    {
        const plugin = azeroth();
        const ctx = throwingCtx();
        (plugin.buildStart as () => void).call(ctx);
        const transform = plugin.transform as unknown as TransformFn;
        await transform.call(ctx, TYPE_UNSAFE, '/X.azeroth');
        // The finding points at `count` - 0-based column 49 in TYPE_UNSAFE, so the caret line is
        // gutter width (1) + ': ' (2) + 49 spaces. An off-by-one in either direction fails this.
        expect(() => (plugin.buildEnd as (e?: Error) => void).call(ctx))
            .toThrow(new RegExp(`\\n${ ' '.repeat(1 + 2 + 49) }\\^`));
    });

    // Canaries: each fails only through the type check, and only when lib.dom or the installed azerothjs types are read.
    it.each([
        ['a KeyboardEvent handler on a click', 'component C { <button onClick={ (e: KeyboardEvent) => e.key }>x</button> }', /azeroth\/handler-type/],
        ['Show without when', "import { Show } from 'azerothjs';\ncomponent C { <Show>x</Show> }", /azeroth\/prop-missing/]
    ])('BUILD: %s fails the cycle with the type check on, and builds with it off', async (_name, source, code) =>
    {
        const id = fileURLToPath(new URL('../src/__canary__.azeroth', import.meta.url));
        for (const typeCheck of [true, false])
        {
            const plugin = azeroth({ typeCheck });
            const ctx = throwingCtx();
            (plugin.buildStart as () => void).call(ctx);
            await (plugin.transform as unknown as TransformFn).call(ctx, source, id);
            const end = (): void => (plugin.buildEnd as (e?: Error) => void).call(ctx);
            if (typeCheck)
            {
                expect(end).toThrow(code);
            }
            else
            {
                expect(end).not.toThrow();
            }
        }
    });

    it('BUILD: component-less modules are recorded quietly, virtual ids are genuinely checked', async () =>
    {
        const plugin = azeroth();
        const ctx = throwingCtx();
        (plugin.buildStart as () => void).call(ctx);
        const transform = plugin.transform as unknown as TransformFn;
        // Component-less: transformed, recorded, and check() early-returns it - no finding.
        await transform.call(ctx, 'export const shared = 1;', '/shared.azeroth');
        // Virtual id carrying a real component with a real error: MUST be checked and located.
        await transform.call(ctx, TYPE_UNSAFE, '\0virtual:gen.azeroth');
        let thrown: Error | undefined;
        try
        {
            (plugin.buildEnd as (e?: Error) => void).call(ctx);
        }
        catch (error)
        {
            thrown = error as Error;
        }
        // EXACTLY the virtual finding: a message that also carried a spurious shared.azeroth
        // finding (or the "2 type errors" aggregate) would prove the quiet half broken - a bare
        // inclusion regex would accept that shape, so the exclusion is the load-bearing assert.
        expect(thrown?.message).toMatch(/virtual:gen\.azeroth:1:49 azeroth\/handler-type/);
        expect(thrown?.message).not.toMatch(/shared\.azeroth|type errors:/);
    });
});

describe('azeroth() plugin - vite logger ownership', () =>
{
    type ConfigFn = (config: Record<string, unknown>, env: { command: string }) => void;
    const configOf = (): ConfigFn => azeroth().config as unknown as ConfigFn;

    it('injects the customLogger for dev serves only', () =>
    {
        const serve: Record<string, unknown> = {};
        configOf()(serve, { command: 'serve' });
        expect(serve.customLogger).toBeDefined();

        const build: Record<string, unknown> = {};
        configOf()(build, { command: 'build' });
        expect(build.customLogger).toBeUndefined();
    });

    it('never clobbers a user-configured logger', () =>
    {
        const mine = { info: vi.fn() };
        const config: Record<string, unknown> = { customLogger: mine };
        configOf()(config, { command: 'serve' });
        expect(config.customLogger).toBe(mine);
    });
});

describe('azeroth() plugin - clientLogs -> server.forwardConsole', () =>
{
    type ConfigFn = (config: Record<string, unknown>, env: { command: string }) => void;
    const configOf = (options?: Parameters<typeof azeroth>[0]): ConfigFn => azeroth(options).config as unknown as ConfigFn;

    it('turns vite forwarding on for dev serves with the errors default', () =>
    {
        const config: Record<string, unknown> = {};
        configOf()(config, { command: 'serve' });
        expect((config.server as { forwardConsole?: unknown }).forwardConsole).toEqual({
            unhandledErrors: true,
            logLevels: ['error', 'warn']
        });

        const build: Record<string, unknown> = {};
        configOf()(build, { command: 'build' });
        expect(build.server).toBeUndefined();
    });

    it("clientLogs: 'all' adds console.log/info; false disables even the agent default", () =>
    {
        const all: Record<string, unknown> = {};
        configOf({ clientLogs: 'all' })(all, { command: 'serve' });
        expect((all.server as { forwardConsole?: { logLevels?: string[] } }).forwardConsole?.logLevels).toEqual(['error', 'warn', 'log', 'info']);

        const off: Record<string, unknown> = {};
        configOf({ clientLogs: false })(off, { command: 'serve' });
        expect((off.server as { forwardConsole?: unknown }).forwardConsole).toBe(false);
    });

    it('a user-configured forwardConsole wins', () =>
    {
        const config: Record<string, unknown> = { server: { forwardConsole: { unhandledErrors: false, logLevels: ['error'] } } };
        configOf()(config, { command: 'serve' });
        expect((config.server as { forwardConsole?: { logLevels?: string[] } }).forwardConsole?.logLevels).toEqual(['error']);
    });
});

// Vite's dependency scanner only crawls modules it can read (JS extensions, html-likes,
// optimizeDeps.extensions entries) and runs OUTSIDE the plugin pipeline - only
// optimizeDeps.rolldownOptions.plugins participate. Without both wirings the `.azeroth`
// entry is externalized at scan, nothing is pre-bundled, and a runtime re-optimization
// can invalidate an in-flight dynamic import.
describe('azeroth() plugin - dependency scanner wiring', () =>
{
    interface OptimizeDeps { extensions?: string[]; rolldownOptions?: { plugins?: unknown } }
    type ConfigFn = (config: Record<string, unknown>, env: { command: string }) => void;
    const configOf = (options?: Parameters<typeof azeroth>[0]): ConfigFn => azeroth(options).config as unknown as ConfigFn;

    it('a dev serve gains the extension and the scan plugin; a build stays untouched', () =>
    {
        const serve: Record<string, unknown> = {};
        configOf()(serve, { command: 'serve' });
        const optimize = serve.optimizeDeps as OptimizeDeps;
        expect(optimize.extensions).toEqual(['.azeroth']);
        expect((optimize.rolldownOptions?.plugins as Array<{ name: string }>).map((p) => p.name)).toEqual(['azerothjs:dep-scan']);

        const build: Record<string, unknown> = {};
        configOf()(build, { command: 'build' });
        expect(build.optimizeDeps).toBeUndefined();
    });

    it('user extensions and plugins are preserved, never clobbered', () =>
    {
        const mine = { name: 'my-scan-shim' };
        const config: Record<string, unknown> = { optimizeDeps: { extensions: ['.marko'], rolldownOptions: { plugins: [mine] } } };
        configOf()(config, { command: 'serve' });
        const optimize = config.optimizeDeps as OptimizeDeps;
        expect(optimize.extensions).toEqual(['.marko', '.azeroth']);
        // Nested, not spread: vite flattens the array itself, and the user's value may
        // be a promise. The user's entry stays first so their shim wins on overlap.
        const plugins = optimize.rolldownOptions?.plugins as [unknown, { name: string }];
        expect(plugins[0]).toEqual([mine]);
        expect(plugins[1].name).toBe('azerothjs:dep-scan');
    });

    it('an already-registered extension is not duplicated, and a custom extension flows through', () =>
    {
        const config: Record<string, unknown> = { optimizeDeps: { extensions: ['.azeroth'] } };
        configOf()(config, { command: 'serve' });
        expect((config.optimizeDeps as OptimizeDeps).extensions).toEqual(['.azeroth']);

        const custom: Record<string, unknown> = {};
        configOf({ extension: '.az' })(custom, { command: 'serve' });
        const optimize = custom.optimizeDeps as OptimizeDeps;
        expect(optimize.extensions).toEqual(['.az']);
        const [shim] = optimize.rolldownOptions?.plugins as [{ load: { filter: { id: RegExp } } }];
        expect(shim.load.filter.id.test('C:/app/src/main.az')).toBe(true);
        expect(shim.load.filter.id.test('C:/app/src/main.azeroth')).toBe(false);
    });
});

describe('azerothDepScanPlugin', () =>
{
    const shim = azerothDepScanPlugin('.azeroth', true);

    it('matches .azeroth paths in both separator styles and nothing else', () =>
    {
        expect(shim.load.filter.id.test('/app/src/main.azeroth')).toBe(true);
        expect(shim.load.filter.id.test('C:\\app\\src\\main.azeroth')).toBe(true);
        expect(shim.load.filter.id.test('/app/src/main.ts')).toBe(false);
    });

    it('hands the scanner the lowered module as TS, injected runtime import included', () =>
    {
        const dir = mkdtempSync(join(tmpdir(), 'az-scan-'));
        try
        {
            const file = join(dir, 'Widget.azeroth');
            writeFileSync(file, 'import { helper } from "./lib.ts";\n\nexport default component Widget()\n{\n    <p>{ helper() }</p>\n}\n');
            const result = shim.load.handler(file);
            expect(result.moduleType).toBe('ts');
            expect(result.code).toContain("from 'azerothjs/internal'");
            expect(result.code).toContain('./lib.ts');
        }
        finally
        {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('a broken file and a missing file both degrade to an empty module instead of failing the scan', () =>
    {
        const dir = mkdtempSync(join(tmpdir(), 'az-scan-'));
        try
        {
            const broken = join(dir, 'Broken.azeroth');
            writeFileSync(broken, 'export default component Broken()\n{\n    <div>\n}\n');
            expect(shim.load.handler(broken)).toEqual({ code: '', moduleType: 'js' });
            expect(shim.load.handler(join(dir, 'Missing.azeroth'))).toEqual({ code: '', moduleType: 'js' });
        }
        finally
        {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('the wired shim compiles with the same options the transform will use - ssr:false included', () =>
    {
        // The scanner must see the imports of the module vite will SERVE, so the shim and the
        // transform hand generateModule the same options. The dep SPECIFIER set is provably
        // option-independent today; aligning the arguments keeps that true by construction
        // rather than by theorem when codegen evolves.
        const config: Record<string, unknown> = {};
        (azeroth({ ssr: false }).config as unknown as (c: Record<string, unknown>, e: { command: string }) => void)(config, { command: 'serve' });
        const optimize = config.optimizeDeps as { rolldownOptions?: { plugins?: unknown } };
        const [wired] = optimize.rolldownOptions?.plugins as [ReturnType<typeof azerothDepScanPlugin>];

        const dir = mkdtempSync(join(tmpdir(), 'az-scan-'));
        try
        {
            const file = join(dir, 'Widget.azeroth');
            writeFileSync(file, 'export default component Widget()\n{\n    state n = 0;\n    <p>{ n }</p>\n}\n');
            const result = wired.load.handler(file);
            expect(result.moduleType).toBe('ts');
            // Client-only emission (no SSR string-mode branches), same single runtime specifier.
            expect(result.code).toContain("from 'azerothjs/internal'");
            expect(result.code).not.toContain('isStringMode');
        }
        finally
        {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('azeroth() plugin - a byte-order mark is not part of the source', () =>
{
    // A finding on line 1 carries the position the transform computed, so a mark left in the text
    // moves it one column. The emitted code is a CONTROL either way: oxc drops the mark from the
    // module it emits.
    const SOURCE = 'component C { derived d = 1 + 2; <p>{ d }</p> }';

    interface Run
    {
        emitted: string;
        at: { line: number; column: number } | undefined;
    }

    const run = async (command: string, code: string): Promise<Run> =>
    {
        const plugin = azeroth({ typeCheck: false });
        (plugin.configResolved as (r: { command?: string }) => void)({ command });
        let at: { line: number; column: number } | undefined;
        const ctx =
        {
            warn: (message: string, position?: { line: number; column: number }): void =>
            {
                if (message.startsWith('azeroth/constant-derived'))
                {
                    at = position;
                }
            },
            error: (message: unknown): never =>
            {
                throw new Error(String(message));
            }
        };
        const result = await (plugin.transform as unknown as TransformFn).call(ctx, code, '/X.azeroth') as { code: string };
        return { emitted: result.code, at };
    };

    it('emits the same module and locates a line 1 finding at the same column, in dev and in build', async () =>
    {
        for (const command of ['serve', 'build'])
        {
            const plain = await run(command, SOURCE);
            const marked = await run(command, `\uFEFF${ SOURCE }`);
            expect(plain.at?.line).toBe(1);
            expect(marked.at).toEqual(plain.at);
            expect(marked.emitted).toBe(plain.emitted);
        }
    });
});

describe('a module that does not parse', () =>
{
    const raise = async (typeCheck: boolean, body: string): Promise<{ message: unknown; at: unknown }> =>
    {
        const plugin = azeroth({ typeCheck });
        (plugin.configResolved as (resolved: { command?: string }) => void)({ command: 'serve' });
        const raised: { message: unknown; at: unknown }[] = [];
        const context =
        {
            warn: (): void => undefined,
            error: (message: unknown, at?: unknown): never =>
            {
                raised.push({ message, at });
                throw new Error(String(message));
            }
        };
        const source = `export component App({ q }: { q: boolean })\n{\n    ${ body }\n}\n`;
        await expect((plugin.transform as unknown as TransformFn).call(context, source, '/X.azeroth')).rejects.toThrow();
        expect(raised).toHaveLength(1);
        return raised[0]!;
    };

    it.each([
        ['at the top', '<section><p>text</p>', 'Unclosed <section>: expected a closing </section>', 4],
        ['in a hole', '<div>{ q ? (<p>text</b>) : null }</div>', 'Mismatched closing tag: expected </p> but found </b>', 26],
        ['left open in a hole', '<ul>{ q && <li>text }</ul>', 'Unclosed <li>: expected a closing </li>', 15]
    ])('is reported at its place by the dev server, with the type check and without: %s', async (_where, body, message, column) =>
    {
        for (const typeCheck of [true, false])
        {
            expect(await raise(typeCheck, body), String(typeCheck)).toEqual({ message, at: { line: 3, column } });
        }
    });
});
