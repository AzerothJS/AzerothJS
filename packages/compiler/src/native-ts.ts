/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * azeroth-tsc's loader for the TypeScript 7.0 native API (`typescript/unstable/sync`), until azeroth-tsc moves to
 * TypeScript 7.1 like the rest of the compiler. It loads the API if it is installed (under the repository's `tsc7`
 * alias or a project's `typescript` 7.0), and adapts native diagnostics to the classic field names azeroth-tsc reads.
 *
 * When the API is not installed, loadNativeTs returns null and azeroth-tsc checks with the project's classic
 * `typescript`; azeroth-tsc starts the API itself and falls back the same way when it fails to start. Set
 * AZEROTH_NATIVE_TS=0 to force the classic path.
 */

import { createRequire } from 'node:module';

/** Virtual-filesystem callbacks delegated to the native server. Returning undefined falls back to the real filesystem. */
export interface NativeFileSystem
{
    fileExists?: (fileName: string) => boolean | undefined;
    readFile?: (fileName: string) => string | null | undefined;
    realpath?: (path: string) => string | undefined;
}

/** A diagnostic as the native server reports it: flat text, absolute positions. */
export interface NativeDiagnostic
{
    readonly fileName?: string | undefined;
    readonly pos: number;
    readonly end: number;
    readonly code: number;
    /** Same numeric values as the classic DiagnosticCategory (Warning 0, Error 1, Suggestion 2, Message 3). */
    readonly category: number;
    readonly text: string;
}

/** The per-file diagnostic surface of a native program. */
export interface NativeProgram
{
    getSyntacticDiagnostics(file?: string): readonly NativeDiagnostic[];
    getSemanticDiagnostics(file?: string): readonly NativeDiagnostic[];
}

/** One configured project inside a snapshot. */
export interface NativeProject
{
    readonly configFileName: string;
    readonly program: NativeProgram;
}

/** An immutable view of the projects at one point in time; dispose when done. */
export interface NativeSnapshot
{
    getProjects(): readonly NativeProject[];
    getProject(configFileName: string): NativeProject | undefined;
    dispose(): void;
}

/** Snapshot-update request: which tsconfigs to (keep) open, and whether every file is read again. */
export interface NativeUpdateParams
{
    openProjects?: string[];
    fileChanges?: { invalidateAll: true };
}

/** The synchronous native API client (one spawned server per instance). */
export interface NativeApi
{
    updateSnapshot(params?: NativeUpdateParams): NativeSnapshot;
    close(): void;
}

interface NativeModule
{
    API: new (options: { fs?: NativeFileSystem }) => NativeApi;
}

/**
 * A native diagnostic re-shaped to the classic field names (`start`/`length`/`messageText`)
 * so it can flow through the same mapping code as a classic `ts.Diagnostic`. `file` carries
 * just enough for position formatting; it is undefined when the diagnostic has no file or the
 * file's contents are not known.
 */
export interface AdaptedDiagnostic
{
    file: { fileName: string; getLineAndCharacterOfPosition(position: number): { line: number; character: number } } | undefined;
    start: number;
    length: number;
    code: number;
    category: number;
    messageText: string;
}

// The module is loaded once per process and the result (including failure) is sticky: if the
// native API is absent or broken we do not retry per call - callers land on the classic path
// for the life of the process.
let cached: NativeModule | null | undefined;

/**
 * Loads the native TypeScript API, or returns null when it is not installed. Resolution order:
 * the monorepo's `tsc7` alias first, then plain `typescript` (a consumer on TypeScript 7.0 has
 * the API under the real package name; on 6 and 7.1 the specifier does not exist and resolution
 * moves on). Loading is synchronous - the compile pipeline is synchronous.
 */
export function loadNativeTs(): NativeModule | null
{
    if (cached !== undefined)
    {
        return cached;
    }
    if (process.env.AZEROTH_NATIVE_TS === '0')
    {
        cached = null;
        return cached;
    }
    const require = createRequire(import.meta.url);
    for (const specifier of ['tsc7/unstable/sync', 'typescript/unstable/sync'])
    {
        try
        {
            const mod = require(specifier) as NativeModule;
            if (typeof mod.API === 'function')
            {
                cached = mod;
                return cached;
            }
        }
        catch
        {
            // Not installed under this name - try the next one.
        }
    }
    cached = null;
    return cached;
}

/**
 * Re-shapes native diagnostics to the classic field names. `contentOf` supplies file contents
 * for the line and character lookup shims; a diagnostic of a file it does not know gets none.
 */
export function adaptDiagnostics(
    diagnostics: readonly NativeDiagnostic[],
    contentOf: (fileName: string) => string | undefined
): AdaptedDiagnostic[]
{
    const shims = new Map<string, AdaptedDiagnostic['file']>();

    const shimFor = (fileName: string | undefined): AdaptedDiagnostic['file'] =>
    {
        if (fileName === undefined)
        {
            return undefined;
        }
        const known = shims.get(fileName);
        if (known !== undefined)
        {
            return known;
        }
        const content = contentOf(fileName);
        const shim = content === undefined ? undefined : lineShim(fileName, content);
        shims.set(fileName, shim);
        return shim;
    };

    return diagnostics.map((diagnostic) => ({
        file: shimFor(diagnostic.fileName),
        start: diagnostic.pos,
        length: diagnostic.end - diagnostic.pos,
        code: diagnostic.code,
        category: diagnostic.category,
        messageText: diagnostic.text
    }));
}

/** A minimal SourceFile stand-in: file name plus offset -> line/character over known content. */
function lineShim(fileName: string, content: string): NonNullable<AdaptedDiagnostic['file']>
{
    // Line starts are computed lazily once; diagnostics per file are few.
    let starts: number[] | null = null;
    const lineStarts = (): number[] =>
    {
        if (starts !== null)
        {
            return starts;
        }
        starts = [0];
        for (let i = 0; i < content.length; i++)
        {
            if (content.charCodeAt(i) === 10)
            {
                starts.push(i + 1);
            }
        }
        return starts;
    };

    return {
        fileName,
        getLineAndCharacterOfPosition: (position: number) =>
        {
            const all = lineStarts();
            let low = 0;
            let high = all.length - 1;
            while (low < high)
            {
                const mid = (low + high + 1) >> 1;
                if ((all[mid] ?? 0) <= position)
                {
                    low = mid;
                }
                else
                {
                    high = mid - 1;
                }
            }
            return { line: low, character: position - (all[low] ?? 0) };
        }
    };
}
