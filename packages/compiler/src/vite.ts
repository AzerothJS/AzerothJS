/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * The Vite plugin. Teaches Vite to load `.azeroth` files: generateModule() turns a component module into the unified
 * runtime output, then Vite strips any TS (via oxc), yielding a normal JS module. Runs with
 * `enforce: 'pre'` so it sees the raw source before Vite's other transforms.
 *
 * `vite` is a PEER dependency, imported only at transform time via a dynamic import - so importing
 * `@azerothjs/compiler` elsewhere (tooling, unit tests, an SSR build) never pulls Vite in.
 *
 * HMR: the plugin re-transforms a `.azeroth` file on every edit, so the updated module propagates
 * through Vite's graph like any other. Because AzerothJS has no VDOM, the app accepts the update at
 * its root and re-renders - a flash-free swap with no page reload. State resets, which is the honest
 * model for a framework with no component-instance tree.
 *
 * @see {@link azeroth} - the plugin factory
 */

import { readdirSync, readFileSync, type Dirent } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join, dirname } from 'node:path';

import type { Logger as ViteLogger, LogLevel as ViteLogLevel, Plugin } from 'vite';

import { lintSource } from './lint.ts';
import { buildLineStarts, locationFor } from './sourcemap.ts';
import { generateModule } from './codegen.ts';
import { diagnoseModule, diagnoseUnusedImports, escapeRegExp, type AzerothDiagnostic } from './diagnostics.ts';
import { createIncrementalChecker, type AzerothTypeChecker } from './typecheck-ts.ts';
import { CompileError } from './markup-parser.ts';
import { azerothViteLogger } from './vite-logger.ts';
import { rethrowParseServerError } from './ts-parser.ts';
import { printBanner } from '@azerothjs/logger';

/**
 * A small code frame for a finding: up to two lines of context either side, a numbered gutter,
 * and a caret under the offending column. Built from the source the cycle recorded, because the
 * host renders no frames for errors reported outside `transform`.
 */
function codeFrame(source: string, line: number, column: number): string
{
    const lines = source.split('\n');
    const from = Math.max(1, line - 2);
    const to = Math.min(lines.length, line + 2);
    const width = String(to).length;
    const out: string[] = [];
    for (let current = from; current <= to; current++)
    {
        out.push(`${ String(current).padStart(width) }: ${ lines[current - 1] ?? '' }`);
        if (current === line)
        {
            // `column` is 0-BASED (locationFor's convention, shared with the dev-server path,
            // where Vite's own frame puts the caret ON the offending token from the same value).
            out.push(`${ ' '.repeat(width + 2 + Math.max(0, column)) }^`);
        }
    }
    return out.join('\n');
}

/** The Rollup plugin context when Vite binds it; unit tests invoke hooks bare, so it may be absent. */
type MaybeCtx = {
    warn?: (message: string, position?: { line: number; column: number }) => void;
    error?: (
        message: string | { message: string; id?: string; loc?: { file?: string; line: number; column: number }; cause?: unknown },
        position?: { line: number; column: number }
    ) => void;
    environment?: { name?: string; getTopLevelConfig?: () => unknown };
} | undefined;

/** Fails a transform with an error at its place. A bound context's error() throws; unbound, the error itself is thrown. */
function refuse(context: MaybeCtx, error: unknown, lineStarts: number[]): never
{
    const loc = locationFor(error instanceof CompileError ? error.offset : 0, lineStarts);
    const message = error instanceof Error ? error.message : String(error);
    context?.error?.(message, { line: loc.line + 1, column: loc.column });
    throw error instanceof Error ? error : new Error(message);
}

/** Options for the AzerothJS Vite plugin. */
export interface AzerothPluginOptions
{
    /** File extension to handle. Default: `'.azeroth'`. */
    extension?: string;

    /**
     * Run the type-checking layer (real TypeScript Program) and FAIL the build on any type error - a
     * non-function event handler (`onClick={count}`), a wrong-typed component prop, or a missing
     * required prop, including across `.azeroth` file boundaries. **Default: `true`.**
     *
     * The check reports failures inside markup attributes; `azeroth check` reports every other type error. It
     * is designed never to report a false error. Known false errors remain: a createRef box of a supertype, a
     * Dynamic whose component is of a type parameter or chosen from two of which one takes more values for the
     * same prop, types a project declares globally, which the check does not see, and, on Windows, two files
     * whose names differ only in case, in a folder set to be case-sensitive, read as one file. Markup children are a documented false negative (see the compiler
     * README).
     *
     * A production build checks ONCE at the end of each build cycle, over exactly the files that cycle
     * compiled, in one shared Program, so the whole check costs one Program construction per cycle, whether
     * the components live under the Vite root or in linked workspace packages. The dev server checks each file
     * as it is transformed, on one program that rereads only what changed. Set it to `false` to skip type
     * checking entirely.
     */
    typeCheck?: boolean;

    /**
     * Spaces per nesting level for markup TAGS, warned about at build time. `0` disables the
     * rule. **Default: `4`.**
     *
     * The rule reads the original source, so it reports the author's own columns. It judges
     * only tags that OPEN a line, and never looks inside an expression hole - what is in there
     * is TypeScript.
     */
    markupIndent?: number;

    /**
     * Emit components for SSR/hydration as well as the client. **Default: `true`.**
     *
     * Set `false` for a client-only app: each compiled component drops its
     * `isStringMode()/isHydrating()` h()-tree branch and emits just the template-clone
     * path - roughly half the compiled output per component, and the SSR runtime
     * machinery tree-shakes out of the bundle. Do not disable this if anything in the
     * app calls `renderToString`/`hydrate`.
     */
    ssr?: boolean;

    /**
     * Forward browser logs to the dev terminal. **Default: `'errors'`** -
     * console.warn/console.error plus uncaught errors and unhandled rejections
     * (with source-mapped stacks). `'all'` adds console.log/console.info; `false`
     * turns the channel off. Rides vite's own `server.forwardConsole` transport
     * (which otherwise defaults on only under an AI agent); the plugin's logger
     * restyles the lines into a rate-limited `client` lane. A user-configured
     * `server.forwardConsole` wins. Dev server only.
     */
    clientLogs?: 'all' | 'errors' | false;
}

let cachedVersion: string | undefined | null = null;

/** @internal The compiler's own version, for the banner; a broken read just omits it. */
function compilerVersion(): string | undefined
{
    if (cachedVersion === null)
    {
        try
        {
            cachedVersion = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string }).version;
        }
        catch
        {
            cachedVersion = undefined;
        }
    }
    return cachedVersion;
}

/**
 * @internal Banner URL entries from the dev server's BOUND address: `Local` always,
 * one `Network` per non-internal IPv4 when the bind is unspecified - the same
 * addresses vite's suppressed identity block would have shown.
 */
function boundUrls(address: unknown): Array<readonly [string, string]>
{
    if (typeof address !== 'object' || address === null || typeof (address as { port?: unknown }).port !== 'number')
    {
        return [];
    }
    const { port, address: bound } = address as { port: number; address?: string };
    const entries: Array<readonly [string, string]> = [];
    if (bound === undefined || bound === '0.0.0.0' || bound === '::')
    {
        entries.push(['Local', `http://localhost:${ port }`]);
        for (const nets of Object.values(networkInterfaces()))
        {
            for (const net of nets ?? [])
            {
                if (net.family === 'IPv4' && !net.internal)
                {
                    entries.push(['Network', `http://${ net.address }:${ port }`]);
                }
            }
        }
    }
    else
    {
        const host = bound === '::1' || bound === '127.0.0.1' ? 'localhost' : bound;
        entries.push(['Local', `http://${ host }:${ port }`]);
    }
    return entries;
}

/** Recursively collects files ending in `ext` under `dir`, skipping dependency/output/hidden folders. */
function collectFiles(dir: string, ext: string, out: string[] = []): string[]
{
    let entries: Dirent[];
    try
    {
        entries = readdirSync(dir, { withFileTypes: true });
    }
    catch
    {
        return out;
    }
    for (const entry of entries)
    {
        if (entry.isDirectory())
        {
            if (entry.name !== 'node_modules' && entry.name !== 'dist' && entry.name !== 'build' && !entry.name.startsWith('.'))
            {
                collectFiles(join(dir, entry.name), ext, out);
            }
        }
        else if (entry.name.endsWith(ext))
        {
            out.push(join(dir, entry.name));
        }
    }
    return out;
}

/**
 * The dependency-scanner's view of `.azeroth` files. Vite's optimizer only crawls modules it
 * can read (JS extensions, html-likes, and `optimizeDeps.extensions` entries), and its scan
 * runs OUTSIDE the normal plugin pipeline - only plugins passed through
 * `optimizeDeps.rolldownOptions.plugins` participate. Without this shim the app's entry
 * `.azeroth` module is externalized at scan, ZERO dependencies are pre-bundled, and every dep
 * is discovered at runtime instead - where a mid-session re-optimization can invalidate an
 * in-flight dynamic import (`await import('@azerothjs/devtools')` dying on first load after a
 * fresh install was exactly this).
 *
 * The handler runs {@link generateModule} - the one lowering - with the SAME options the
 * transform hook passes (scan only exists for dev serves, so `dev` is true by construction),
 * so the scanner sees exactly the imports the served module will have, the injected
 * `azerothjs/internal` included. Output is handed to rolldown as TS (its oxc pass strips
 * types; the `.astro` scanner does the same). A file that fails to read or compile degrades
 * to an empty module: its deps stay runtime-discovered as before, and the transform hook
 * reports the real error with full diagnostics when Vite serves it.
 *
 * Both parameters are required: the extension's one default lives on
 * {@link AzerothPluginOptions.extension}, and restating it here would be a second copy.
 *
 * @internal Exported for unit tests.
 */
export function azerothDepScanPlugin(extension: string, ssr: boolean):
{ name: string; load: { filter: { id: RegExp }; handler(id: string): { code: string; moduleType: string } } }
{
    return {
        name: 'azerothjs:dep-scan',
        load: {
            filter: { id: new RegExp(`${ escapeRegExp(extension) }$`) },
            handler(id: string): { code: string; moduleType: string }
            {
                try
                {
                    const source = readFileSync(id, 'utf-8');
                    return { code: generateModule(source, id.replace(/\\/g, '/'), { ssr, dev: true }).code, moduleType: 'ts' };
                }
                catch (error)
                {
                    rethrowParseServerError(error);
                    return { code: '', moduleType: 'js' };
                }
            }
        }
    };
}

/**
 * Creates the Vite plugin that compiles `.azeroth` files. Add it to a Vite config and `.azeroth`
 * imports work like any other module; by default the build also type-checks each file and fails on a
 * type error (see {@link AzerothPluginOptions.typeCheck}). Runs `enforce: 'pre'` so it transforms the
 * raw source before Vite's other plugins.
 *
 * @param options - Plugin options; all optional. See {@link AzerothPluginOptions}.
 * @returns The Vite plugin object.
 * @example
 * // vite.config.ts
 * import { azeroth } from '@azerothjs/compiler';
 * export default { plugins: [azeroth()] };
 */
export function azeroth(options: AzerothPluginOptions = {}): Plugin
{
    const extension = options.extension ?? '.azeroth';
    const typeCheck = options.typeCheck ?? true;
    const markupIndent = options.markupIndent ?? 4;
    const clientLogs = options.clientLogs ?? 'errors';
    // Each DEV SERVER's incremental type-checker: it checks every `.azeroth` file against one program, so HMR re-checks
    // are incremental, and it is released when that server closes. A server is its top-level config, which its
    // environments share and a restart makes anew; a restarted server's buildStart can run before the old one closes.
    const devCheckers = new WeakMap<object, AzerothTypeChecker>();
    // Servers that closed: Vite still runs transforms for a closed server's SSR environment, and those check nothing.
    const closedServers = new WeakSet<object>();
    // A hook called without a server (a bare call) stands for one server of its own.
    const bareServer = {};
    const serverOf = (ctx: MaybeCtx): object => (ctx?.environment?.getTopLevelConfig?.() as object | undefined) ?? bareServer;

    // BUILD-mode cycles: buildStart assigns a FRESH map and a fresh checker per cycle, buildEnd
    // consumes its own cycle's record. Keyed by environment name because concurrent cycles (the
    // opt-in sharedPlugins with parallel environments) are only distinguishable that way, while
    // sequential same-name cycles (library formats, output arrays, watch rebuilds) are separated
    // by the per-cycle ASSIGNMENT itself. Two CONCURRENT same-name cycles are unsupported.
    interface CheckCycle { pending: Map<string, string>; checker: AzerothTypeChecker }
    const cycles = new Map<string, CheckCycle>();
    const cycleName = (ctx: MaybeCtx): string => ctx?.environment?.name ?? 'client';
    let root = process.cwd();
    let dev = false;

    return {
        name: 'azerothjs',
        enforce: 'pre',

        // Client-only build (`ssr: false`): substitute the reactivity package's internal
        // render-mode module with its constant-mode client stub. The stub's getters return
        // literals, so the minifier folds every `if (isStringMode() || isHydrating())`
        // branch across the runtime and the SSR/hydration machinery those branches
        // reference drops out of the bundle. Matched by the RELATIVE specifier its
        // sibling modules use, scoped to the reactivity package's files.
        ...(options.ssr === false
            ? {
                resolveId(source: string, importer: string | undefined): string | null
                {
                    if (
                        (source === './render-mode.js' || source === './render-mode.ts') &&
                        importer !== undefined &&
                        /[\\/]reactivity[\\/](dist|src)[\\/]/.test(importer)
                    )
                    {
                        const clientName = source.replace('render-mode', 'render-mode-client');
                        return join(dirname(importer), clientName);
                    }
                    return null;
                }
            }
            : {}),

        // Register the extension with Vite's resolver so component imports may
        // omit it (e.g. `import Modal from './modal.component'`). Explicit
        // `.azeroth` specifiers keep working - this is purely additive. We must
        // preserve Vite's default list (setting `resolve.extensions` otherwise
        // replaces it and breaks `.ts`/`.js` resolution) and any user entries.
        config(
            config: {
                resolve?: { extensions?: string[] };
                logLevel?: ViteLogLevel;
                customLogger?: ViteLogger;
                server?: { forwardConsole?: unknown };
                optimizeDeps?: { extensions?: string[]; rolldownOptions?: { plugins?: unknown } };
            },
            env: { command?: string }
        )
        {
            // Vite's default extension list, minus `.jsx`/`.tsx`: an AzerothJS
            // project is `.ts` + `.azeroth`, so those are intentionally excluded.
            const defaults = ['.mjs', '.js', '.mts', '.ts', '.json'];
            const resolve = (config.resolve ??= {});
            const current = resolve.extensions ?? defaults;
            resolve.extensions = current.includes(extension)
                ? current
                : [...current, extension];

            if (env.command === 'serve')
            {
                // Dev serves speak with the framework's voice: vite's identity block is
                // dropped (the azeroth banner carries version + URLs), HMR notices are
                // restyled, diagnostics pass through untouched. A user-configured logger
                // always wins, and builds keep vite's own reporter.
                if (config.customLogger === undefined)
                {
                    config.customLogger = azerothViteLogger(config.logLevel);
                }

                // Browser logs reach the dev terminal through vite's own forwarding
                // (which source-maps error stacks and defaults ON only under an AI
                // agent); `clientLogs` turns it on for everyone and the injected
                // logger above restyles the lines into the `client` lane. A
                // user-configured `server.forwardConsole` wins.
                const server = (config.server ??= {});
                if (server.forwardConsole === undefined)
                {
                    server.forwardConsole = clientLogs === false
                        ? false
                        : {
                            unhandledErrors: true,
                            logLevels: clientLogs === 'all' ? ['error', 'warn', 'log', 'info'] : ['error', 'warn']
                        };
                }

                // Dependency scanner: without these, `.azeroth` modules fail vite's
                // isScannable gate, the entry is externalized at scan, and NOTHING is
                // pre-bundled (see azerothDepScanPlugin). Both merges are additive over
                // user config; `plugins` is nested rather than spread because vite
                // accepts promises and nested arrays there and flattens them itself.
                const optimizeDeps = (config.optimizeDeps ??= {});
                const scanExtensions = optimizeDeps.extensions ?? [];
                if (!scanExtensions.includes(extension))
                {
                    optimizeDeps.extensions = [...scanExtensions, extension];
                }
                const rolldownOptions = (optimizeDeps.rolldownOptions ??= {});
                const scanShim = azerothDepScanPlugin(extension, options.ssr !== false);
                rolldownOptions.plugins = rolldownOptions.plugins === undefined
                    ? [scanShim]
                    : [rolldownOptions.plugins, scanShim];
            }
        },

        // Capture the resolved project root so buildStart can locate every `.azeroth` file, and
        // whether this is the dev server (keyword declarations then carry their identifiers as
        // devtools debug names; a production build's output is unchanged).
        configResolved(resolved: { root?: string; command?: string })
        {
            if (resolved.root)
            {
                root = resolved.root;
            }
            dev = resolved.command === 'serve';
        },

        // The framework's face on the dev server: one banner when the server is up,
        // carrying what the COMPILER knows (component count, whether the type-check
        // gate guards this session). Vite's own block keeps the URLs; this one keeps
        // the identity. printBanner self-gates: TTY only, never in production.
        async configureServer(server: {
            config?: object;
            httpServer?: { once(event: string, fn: () => void): void; address?: () => unknown } | null;
            watcher?: { on(event: string, fn: (path: string) => void): void };
        })
        {
            // By definition vite is running here; the import cost is paid once at startup.
            const viteVersion = (await import('vite') as { version?: string }).version;
            // The incremental checker caches dependency snapshots for its lifetime; without
            // these notices, a plain `.ts` file edited mid-session stays pinned at its first
            // snapshot and every later `.azeroth` check resolves imports against the STALE
            // copy (phantom "unknown" prop-type errors until a server restart).
            if (typeCheck && server.watcher !== undefined)
            {
                const notice = (path: string): void => devCheckers.get(server.config ?? bareServer)?.invalidate(path);
                server.watcher.on('change', notice);
                server.watcher.on('add', notice);
                server.watcher.on('unlink', notice);
            }

            const startedAt = performance.now();
            const httpServer = server.httpServer;
            httpServer?.once('listening', () =>
            {
                const components = collectFiles(root, extension).length;
                printBanner({
                    version: compilerVersion(),
                    subtitle: 'dev',
                    entries:
                    [
                        // Vite's identity block is suppressed by the injected logger, so
                        // the banner carries the URLs it would have printed. Addresses
                        // come from the BOUND socket - `resolvedUrls` is not assigned
                        // until listen() resolves, after this event.
                        ...boundUrls(httpServer.address?.()),
                        ['Components', String(components)],
                        ['Type check', typeCheck ? 'on' : 'off'],
                        ...(viteVersion === undefined ? [] : [['Vite', `v${ viteVersion }`] as const])
                    ],
                    readyMs: performance.now() - startedAt
                });
            });
        },

        // DEV SERVER: build the type-checker once and PRIME it with the whole project's `.azeroth`
        // files, so the shared Program exists before the first inline check. BUILD: no walk and no
        // up-front prime - a fresh per-cycle record captures exactly what transform compiles, and
        // buildEnd constructs the one Program over that set.
        buildStart()
        {
            if (typeCheck && dev)
            {
                // DEV SERVER only: the server's long-lived incremental checker, primed up front with every
                // `.azeroth` file, checking inline at transform for immediate feedback. Each environment of the
                // server starts it again, SSR's maybe only at its first request, after the server closed.
                const server = serverOf(this as MaybeCtx);
                if (!closedServers.has(server))
                {
                    let checker = devCheckers.get(server);
                    if (checker === undefined)
                    {
                        checker = createIncrementalChecker();
                        devCheckers.set(server, checker);
                    }
                    checker.prime(collectFiles(root, extension));
                }
            }
            if (typeCheck && !dev)
            {
                // BUILD: no walk, no up-front prime. The cycle records exactly what transform
                // compiles, and buildEnd primes THAT set once - so the whole build constructs one
                // Program over precisely the compiled files, wherever they live on disk.
                cycles.set(cycleName(this), { pending: new Map(), checker: createIncrementalChecker() });
            }
        },

        // BUILD-mode type check: prime the cycle's recorded set once, check every file, report
        // ALL findings together. In a dev server buildEnd arrives only at session close, so the dev
        // path checks inline at transform instead, and here only releases the dev checker.
        buildEnd(err?: Error)
        {
            if (!typeCheck)
            {
                return;
            }
            if (dev)
            {
                // The dev server is closing: its checker goes, and a transform it still runs checks nothing.
                const server = serverOf(this as MaybeCtx);
                closedServers.add(server);
                devCheckers.get(server)?.dispose();
                devCheckers.delete(server);
                return;
            }
            const cycle = cycles.get(cycleName(this));
            cycles.delete(cycleName(this));
            if (cycle === undefined)
            {
                // No buildStart fired for this environment - anomalous in every measured mode, so
                // it is named unconditionally rather than gated on a flag that is false here.
                (this as MaybeCtx)?.warn?.('azeroth/typecheck-no-cycle: buildEnd fired without a matching buildStart (or after its cycle was already consumed); the type check was skipped for this cycle');
                return;
            }

            const findings: { file: string; source: string; code: string; message: string; line: number; column: number }[] = [];
            // Checks that threw, each with the module it was checking (one program spans every recorded module, so
            // the cause may be another). Every module is still checked, and the throws fail the build with the findings.
            const failures: { file: string; error: unknown }[] = [];
            try
            {
                cycle.checker.prime([...cycle.pending.keys()]);
                for (const [file, source] of cycle.pending)
                {
                    let results;
                    try
                    {
                        results = cycle.checker.check(file, source);
                    }
                    catch (error)
                    {
                        failures.push({ file, error });
                        continue;
                    }
                    for (const finding of results)
                    {
                        const loc = locationFor(finding.start, buildLineStarts(source));
                        findings.push({ file, source, code: finding.code, message: finding.message, line: loc.line + 1, column: loc.column });
                    }
                }
            }
            finally
            {
                // The cycle's program is done with once every module is checked.
                cycle.checker.dispose();
            }
            // While the build is already failing, a module the compile refused is reported by the compile, and its check
            // refusing the same text adds nothing.
            const reported = err === undefined ? failures : failures.filter(({ error }) => !(error instanceof Error && error.name === 'CompileError'));
            if (findings.length === 0 && reported.length === 0)
            {
                return;
            }

            // Every finding rendered uniformly into ONE message: its location, its code and
            // message, and its own frame from the recorded source. The hook can only throw once,
            // so one error carrying N findings is the shape that loses nothing; the structural
            // `frame` field is deliberately NOT passed (the host renders it once, misattributed
            // to the last finding) and positions are NOT left to `loc` alone (the host renders
            // no frames from it).
            const body = [
                ...findings.map((f) => `${ f.file }:${ f.line }:${ f.column } ${ f.code }: ${ f.message }\n${ codeFrame(f.source, f.line, f.column) }`),
                ...reported.map((f) => `${ f.file } azeroth/type-check-failed: the type check threw while checking this module (it reads every module of the build, so the cause may be another): ${ f.error instanceof Error ? `${ f.error.name }: ${ f.error.message }` : String(f.error) }`)
            ].join('\n\n');
            const counted = (n: number, noun: string): string => (n === 0 ? '' : `${ n } ${ noun }${ n === 1 ? '' : 's' }`);
            const heading = [counted(findings.length, 'type error'), counted(reported.length, 'failed check')].filter((part) => part !== '').join(', ');
            const listed = findings.length + reported.length === 1 ? body : `${ heading }:\n\n${ body }`;
            if (err !== undefined)
            {
                // The build is already failing for a compile or lint reason the host will report
                // with its own location; throwing here would make WHICH error surfaces
                // nondeterministic. The findings are surfaced best-effort as one warning and
                // return as build-failing errors on the next build, once compilation succeeds.
                (this as MaybeCtx)?.warn?.(`azeroth/type-check (deferred while the build is failing): ${ listed }`);
                return;
            }
            const message = reported.length === 0 ? listed : `${ listed }\n\nSet typeCheck: false in the azeroth() options to build without the type check.`;
            const cause = reported[0]?.error;
            const [first] = findings;
            const id = first?.file ?? reported[0]?.file;
            (this as MaybeCtx)?.error?.({
                message,
                ...(id === undefined ? {} : { id }),
                ...(first === undefined ? {} : { loc: { file: first.file, line: first.line, column: first.column } }),
                ...(cause === undefined ? {} : { cause })
            });
            // Optional-chained on a cast context (hooks may run bare - see MaybeCtx): without the
            // rethrow, a bare invocation would discard every finding silently.
            throw cause === undefined ? new Error(message) : new Error(message, { cause });
        },

        async transform(code: string, id: string)
        {
            // Strip any `?query` suffix Vite appends to module ids.
            const filename = id.split('?')[0] ?? id;
            if (!filename.endsWith(extension))
            {
                return null;
            }

            // A byte-order mark is not part of the source.
            if (code.charCodeAt(0) === 0xFEFF)
            {
                code = code.slice(1);
            }

            // Lint before compiling: the rules catch mistakes the type
            // system can't (onClick={save()}, duplicate attributes), and a
            // build is where they reliably reach every contributor.
            const lineStarts = buildLineStarts(code);
            for (const finding of lintSource(code, { markupIndent }))
            {
                const loc = locationFor(finding.start, lineStarts);
                // Optional call: vite always binds the plugin context, but
                // unit tests invoke transform bare.
                (this as MaybeCtx)?.warn?.(`${ finding.code }: ${ finding.message }`, { line: loc.line + 1, column: loc.column });
            }

            // Error-severity semantic diagnostics FIRST, before the type check: the projection
            // surfaces these same shapes as mapped TS syntax hiccups, and the named azeroth
            // finding is the actionable one, so it must win on the dev surface. One call,
            // reused below for the warning pass; generateModule's own gate then finds nothing.
            // Guarded like azeroth-tsc's call: an analyzer throw on a hostile mid-edit
            // source falls through to generateModule's caught path, which reports it WITH a
            // location instead of letting it escape the transform raw.
            let moduleFindings: ReturnType<typeof diagnoseModule>;
            try
            {
                moduleFindings = diagnoseModule(code);
            }
            catch (error)
            {
                rethrowParseServerError(error);
                moduleFindings = [];
            }
            for (const finding of moduleFindings)
            {
                if (finding.severity !== 'error')
                {
                    continue;
                }
                const loc = locationFor(finding.start, lineStarts);
                (this as MaybeCtx)?.error?.(`${ finding.code }: ${ finding.message }`, { line: loc.line + 1, column: loc.column });
                throw new Error(`${ finding.code }: ${ finding.message }`);
            }

            // 0) Optional type-check (real TypeScript Program). ON by default (see options).
            //    DEV SERVER: checked inline right here, so the error lands on the transform that
            //    touched the file. BUILD: the file is RECORDED and the whole cycle is checked once
            //    at buildEnd - after this environment's modules are compiled and before its bundle
            //    is written, so a type error prevents THAT environment's output. (The check does
            //    not run before codegen in a build; what it guarantees is that no failing
            //    environment writes its bundle.)
            if (typeCheck)
            {
                if (dev)
                {
                    // Pass the filename so relative imports of other `.azeroth` files resolve from
                    // disk and cross-file component prop types are checked. The server's incremental
                    // checker serves its session; a closed server's transform reaches nobody.
                    const server = serverOf(this as MaybeCtx);
                    let checker = devCheckers.get(server);
                    if (checker === undefined && !closedServers.has(server))
                    {
                        checker = createIncrementalChecker();
                        devCheckers.set(server, checker);
                    }
                    let findings: AzerothDiagnostic[] = [];
                    try
                    {
                        findings = checker?.check(filename, code) ?? [];
                    }
                    catch (error)
                    {
                        if (!(error instanceof CompileError))
                        {
                            throw error;
                        }
                        // The module does not parse.
                        refuse(this as MaybeCtx, error, lineStarts);
                    }
                    for (const finding of findings)
                    {
                        const loc = locationFor(finding.start, lineStarts);
                        (this as MaybeCtx)?.error?.(`${ finding.code }: ${ finding.message }`, { line: loc.line + 1, column: loc.column });
                        throw new Error(`${ finding.code }: ${ finding.message }`);
                    }
                }
                else if (id === filename)
                {
                    // EVERY transformed BARE id is recorded, virtual modules included - the
                    // checker reads the handed source through its override, so a non-disk id
                    // checks exactly like a file. QUERY VARIANTS (`?raw`, `?url`, ...) are NOT
                    // recorded: their `code` is Vite's re-presentation of the module (the
                    // rawified string export, say), not the component source, and recording one
                    // under the stripped key would EVICT the real source - a broken component
                    // imported both ways would then ship unchecked, order-dependently. A file
                    // imported ONLY via a query variant is not checked, exactly as before this
                    // seam: the variant's content is component-less, so the old inline check
                    // early-returned on it too.
                    let cycle = cycles.get(cycleName(this));
                    if (cycle === undefined)
                    {
                        cycle = { pending: new Map(), checker: createIncrementalChecker() };
                        cycles.set(cycleName(this), cycle);
                    }
                    cycle.pending.set(filename, code);
                }
            }

            // 1) Compile. generateModule is the SINGLE enforcement gate: it throws a
            //    located CompileError for any error-severity diagnostic, malformed/unclosed
            //    markup, or an illegal write (e.g. assigning a `derived`). The plugin and
            //    standalone callers therefore reject identical input - no silent emit on
            //    either path. The output is one mode-dispatched artifact (clone in the DOM,
            //    serialize in SSR string mode, adopt during hydration).
            let compiled: ReturnType<typeof generateModule>;
            try
            {
                compiled = generateModule(code, filename, { ssr: options.ssr !== false, dev });
            }
            catch (err)
            {
                rethrowParseServerError(err);
                refuse(this as MaybeCtx, err, lineStarts);
            }

            // 2) Warning-severity diagnostics. The pre-pass above already threw on any
            //    error-severity finding; surface the warnings non-blocking.
            // Unused-import detection needs the COMPILED JS (markup lowered to calls) + the source, so
            // it runs here rather than inside diagnoseModule (which would recurse into the compiler).
            for (const finding of [...moduleFindings, ...diagnoseUnusedImports(code, compiled.code)])
            {
                if (finding.severity !== 'warning')
                {
                    continue;
                }
                const loc = locationFor(finding.start, lineStarts);
                (this as MaybeCtx)?.warn?.(`${ finding.code }: ${ finding.message }`, { line: loc.line + 1, column: loc.column });
            }

            // 3) TS -> JS (the compiled module may still contain types). Vite
            //    transforms via oxc; passing our map as `inMap` chains it, so
            //    the final map points all the way back to the original
            //    `.azeroth` source. `lang: 'ts'` is explicit since `.azeroth`
            //    doesn't imply TS.
            const { transformWithOxc } = await import('vite');
            return transformWithOxc(
                compiled.code,
                filename,
                { lang: 'ts' },
                compiled.map ?? undefined
            );
        }
    };
}
