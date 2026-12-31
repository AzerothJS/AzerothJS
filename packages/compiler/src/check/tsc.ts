/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// azeroth-tsc: a combined `.ts` + `.azeroth` type-checker, the vue-tsc
// equivalent for this framework. `tsc` itself cannot parse `.azeroth` markup, so
// this driver checks ONE TypeScript 7 program that holds the project's real
// `.ts` files AND its `.azeroth` files (each as the TS module the projection
// makes of it), both matched by the project's own tsconfig. Because both live in
// the same program:
//   - a `.ts` file importing `'./x.component.azeroth'` resolves the component's
//     REAL default/named/type exports (no `declare module '*.azeroth'` shim);
//   - `.azeroth` <-> `.azeroth` and `.azeroth` <-> `.ts` imports resolve both ways;
//   - `.azeroth` internals are still checked.
// Diagnostics map back to original `.ts`/`.azeroth` positions and print in the
// familiar `tsc` format. It does not emit `.js` (the Vite plugin / compiler does
// that) - like `tsc --noEmit`, it is a gate that REPLACES `tsc && azeroth-tsc`.

import path from 'node:path';
import { unwatchFile, watch as fsWatch, watchFile, type BigIntStats, type FSWatcher, type Stats } from 'node:fs';

import { localName, normalizeSlashes } from '../native-check.ts';
import { ProjectCheck } from './project-check.ts';
import { SOURCE, stateOf } from './project-files.ts';
import { DiagnosticSeverity, type Finding } from './types.ts';

/** Options controlling a single check run. */
export interface TscOptions
{
    /**
     * The directory to check, the only one `.azeroth` files are read from. By default the process's, and with it the
     * folder of `project`.
     */
    cwd?: string;

    /** The tsconfig to check under, or its folder, from the process's directory; otherwise the nearest one is used. */
    project?: string;

    /** Re-check on every change instead of running once. */
    watch?: boolean;

    /** Arguments the command does not take; {@link runTsc} checks nothing and fails where there are any. */
    unknown?: string[];

    /** Sink for formatted output (default: stdout). */
    write?: (text: string) => void;
}

/** A running watch session. */
export interface TscWatcher
{
    /** Runs one full check pass now (re-reading files from disk). */
    recheck: () => TscResult;

    /** Stops watching and releases what the session holds. */
    close: () => void;
}

/** Outcome of a check run. */
export interface TscResult
{
    /** Number of files checked (`.azeroth` + `.ts`). */
    fileCount: number;

    /** Number of error-severity diagnostics found. */
    errorCount: number;
}

/** Parses the argv subset this CLI understands into {@link TscOptions}. */
export function parseArgs(argv: string[]): TscOptions
{
    const options: TscOptions = {};
    for (let i = 0; i < argv.length; i++)
    {
        const arg = argv[i];
        if (arg === undefined)
        {
            continue;
        }
        if (arg === '--project' || arg === '-p')
        {
            options.project = argv[++i] ?? '';
        }
        else if (arg.startsWith('--project='))
        {
            options.project = arg.slice('--project='.length);
        }
        else if (arg === '--watch' || arg === '-w')
        {
            options.watch = true;
        }
        else if (arg.startsWith('-') || options.cwd !== undefined)
        {
            (options.unknown ??= []).push(arg);
        }
        else
        {
            options.cwd = arg;
        }
    }
    return options;
}

const toStdout = (text: string): void =>
{
    process.stdout.write(text);
};

const checkedDirectory = ({ cwd = '' }: TscOptions): string => localName(path.resolve(cwd));

const projectOf = (directory: string, { cwd, project }: TscOptions): ProjectCheck => new ProjectCheck(directory, project, cwd === undefined);

/**
 * Type-checks the project in `cwd`, the `.ts` and `.azeroth` files its tsconfig
 * takes in, printing `tsc`-style diagnostics. Returns the file/error counts; the
 * caller decides the process exit code. The first check in a process starts a
 * TypeScript server, which serves every later one and ends with the process.
 *
 * @example
 * ```ts
 * const { errorCount } = runTsc({ cwd: 'app' });
 * process.exit(errorCount > 0 ? 1 : 0);
 * ```
 */
export function runTsc(options: TscOptions = {}): TscResult
{
    const { unknown = [], write = toStdout } = options;
    for (const arg of unknown)
    {
        write(`error TS5023: Unknown compiler option '${ arg }'.\n`);
    }
    if (unknown.length > 0)
    {
        return { fileCount: 0, errorCount: unknown.length };
    }
    const cwd = checkedDirectory(options);
    const project = projectOf(cwd, options);
    try
    {
        return checkPass(project, cwd, write);
    }
    finally
    {
        project.dispose();
    }
}

/** Runs one pass and prints what it finds. The warning about components left out is printed unless it was already. */
function checkPass(project: ProjectCheck, cwd: string, write: (text: string) => void, warned?: { warning: string | undefined }): TscResult
{
    const { findings, files, leftOut } = project.pass();
    for (const finding of findings)
    {
        write(`${ formatFinding(cwd, finding) }\n`);
    }
    if (leftOut !== undefined && leftOut !== warned?.warning)
    {
        write(`${ leftOut }\n`);
    }
    if (warned !== undefined)
    {
        warned.warning = leftOut;
    }
    const errorCount = findings.filter(({ severity }) => severity === DiagnosticSeverity.Error).length;
    const components = files.filter((file) => file.endsWith('.azeroth')).length;
    const counts = `${ files.length } file(s) (${ components } .azeroth, ${ files.length - components } .ts)`;
    write(errorCount === 0 ? `Checked ${ counts }; no type errors.\n` : `\nFound ${ errorCount } error(s) across ${ counts }.\n`);
    return { fileCount: files.length, errorCount };
}

/** Whether a file or folder is another one than it was, or was written to, made or removed. */
function isChanged(before: Stats | undefined, now: Stats | undefined): boolean
{
    return before?.ino !== now?.ino || before?.mtimeMs !== now?.mtimeMs || before?.size !== now?.size;
}

/** How often the state of a file outside the checked directory is asked for, in milliseconds. */
const INTERVAL = 1000;

/**
 * Runs an initial check, then re-checks whenever a source, a tsconfig or a folder
 * of the project changes, or what the project reads outside the checked directory.
 * Each pass reads everything anew, so it finds what a run started now would find;
 * TypeScript's server keeps what has not changed between them. Returns a handle:
 * `recheck()` forces a pass (used by tests and the file watcher); `close()` stops
 * watching. The returned watcher keeps the process alive via the underlying fs
 * watcher.
 *
 * @example
 * ```ts
 * const w = watchTsc({ cwd: 'app' }); // checks now, then on every change
 * // ... later: w.close();
 * ```
 */
export function watchTsc(options: TscOptions = {}): TscWatcher
{
    const { write = toStdout } = options;
    const cwd = checkedDirectory(options);
    const project = projectOf(cwd, options);
    const warned: { warning: string | undefined } = { warning: undefined };
    // What a pass read outside the checked directory, which its watcher does not see. It is asked for its state: a watcher
    // of a folder keeps Windows from moving those above it, and packages are replaced while this runs.
    const outside = new Set<string>();
    // The state each file was in when it was first followed, until that is compared once.
    const first = new Map<string, Stats | undefined>();
    let settle: ReturnType<typeof setTimeout> | undefined;
    let watcher: FSWatcher | undefined;
    let debounce: ReturnType<typeof setTimeout> | undefined;

    const schedule = (): void =>
    {
        clearTimeout(debounce);
        debounce = setTimeout(recheck, 120);
    };

    const close = (): void =>
    {
        clearTimeout(debounce);
        clearTimeout(settle);
        first.clear();
        watcher?.close();
        watcher = undefined;
        unwatchFile(cwd, follow);
        for (const file of outside)
        {
            unwatchFile(file, changed);
        }
        outside.clear();
        project.dispose();
    };

    // A file that is not there is reported once as if it had changed.
    const changed = (now: Stats, before: Stats): void =>
    {
        if (now.nlink > 0 || before.nlink > 0)
        {
            schedule();
        }
    };

    const watchDirectory = (): FSWatcher | undefined =>
    {
        try
        {
            return fsWatch(cwd, { recursive: true }, (event, name) =>
            {
                // Windows names the directory itself once it is removed, and goes on without end.
                const removed = name !== null && path.isAbsolute(name);
                if (removed)
                {
                    watcher?.close();
                    watcher = undefined;
                }
                // Every change of a source starts one. A change comes without a name when there are more than the platform can note.
                if (removed || name === null || SOURCE.test(name) || project.concerns(name, event === 'rename'))
                {
                    schedule();
                }
            }).on('error', (error) =>
            {
                close();
                write(`[azeroth-tsc] watching ended: ${ error.message }\n`);
            });
        }
        catch
        {
            return undefined;
        }
    };

    // A directory that is removed or moved away, and made again, is another one, and a watcher stays with the first. One that
    // comes back is told of as if it had never been away.
    const follow = (now: BigIntStats, before: BigIntStats): void =>
    {
        const isAnother = now.ino !== before.ino || now.birthtimeNs !== before.birthtimeNs;
        if (now.nlink > 0n ? isAnother || watcher === undefined : watcher !== undefined)
        {
            watcher?.close();
            watcher = watchDirectory();
            schedule();
        }
    };

    const recheck = (): TscResult =>
    {
        const began = Date.now();
        write('\n[azeroth-tsc] checking...\n');
        let result: TscResult = { fileCount: 0, errorCount: 0 };
        try
        {
            result = checkPass(project, cwd, write, warned);
        }
        catch (error)
        {
            // A server that fails or a file that cannot be read must not kill the
            // watch loop; report it and keep watching.
            write(`[azeroth-tsc] check failed: ${ error instanceof Error ? error.message : String(error) }\n`);
        }
        if (watcher !== undefined)
        {
            followOutside(began);
        }
        return result;
    };

    const followOutside = (began: number): void =>
    {
        const read = new Set(project.outside());
        for (const file of outside.difference(read))
        {
            unwatchFile(file, changed);
            outside.delete(file);
            first.delete(file);
        }
        for (const file of read.difference(outside))
        {
            const state = stateOf(file);
            watchFile(file, { interval: INTERVAL }, changed);
            outside.add(file);
            first.set(file, state);
            // Changed while the pass ran, perhaps after it was read. The clock counts whole milliseconds, a file's state parts too.
            if (Math.trunc(state?.mtimeMs ?? 0) > began)
            {
                schedule();
            }
        }
        if (first.size > 0)
        {
            clearTimeout(settle);
            settle = setTimeout(compareFirst, INTERVAL);
        }
    };

    // Node takes the state that a change is told against on another thread, some time after it is asked to follow a file. A
    // change that comes before that is never told of, so what was followed is looked at once more.
    const compareFirst = (): void =>
    {
        if ([...first].some(([file, state]) => isChanged(state, stateOf(file))))
        {
            schedule();
        }
        first.clear();
    };

    // Before the first pass, so an edit made while it runs is seen. A directory that is not there yet is waited for.
    watcher = watchDirectory();
    const follows = watcher !== undefined || stateOf(cwd) === undefined;
    if (follows)
    {
        watchFile(cwd, { bigint: true, interval: INTERVAL }, follow);
    }
    recheck();
    // Recursive watch isn't supported on every platform; there this was a one-shot check.
    write(follows
        ? `[azeroth-tsc] watching ${ cwd } for changes (Ctrl+C to exit)\n`
        : '[azeroth-tsc] file watching unavailable on this platform; ran a single check\n');

    return { recheck, close };
}

/** Formats one finding in `tsc`'s `file(line,col): error TSxxxx: msg` shape. */
function formatFinding(cwd: string, { file, range, severity, code, message }: Finding): string
{
    const place = range === undefined ? '' : `(${ range.start.line + 1 },${ range.start.character + 1 })`;
    const where = file === undefined ? '' : `${ normalizeSlashes(path.relative(cwd, file)) }${ place }: `;
    return `${ where }${ severity === DiagnosticSeverity.Error ? 'error' : 'warning' }${ typeof code === 'number' ? ` TS${ code }` : '' }: ${ message }`;
}
