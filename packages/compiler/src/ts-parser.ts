/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * The compiler's TypeScript parser.
 *
 * Text is parsed by the TypeScript 7 native parser, which runs as a server process: one per thread, started by the
 * first parse. A parse releases the server's copy of the file at once and keeps the returned tree, a detached,
 * read-only local copy. Trees are cached by kind and text, so callers must not mutate nodes or keep per-parse state
 * keyed by a node.
 *
 * @internal Compiler support; not part of the package's public API.
 */

import { version } from 'typescript7';
import { API, type RetainedSourceFile } from 'typescript7/sync';
import { ScriptKind, type SourceFile } from 'typescript7/ast';

/** The cache's size: every kept tree costs its text length plus {@link PARSE_CACHE_ENTRY_COST}. */
export const PARSE_CACHE_BUDGET: number = 1 << 19;

/** The fixed cost of one cached tree, in characters of text. */
export const PARSE_CACHE_ENTRY_COST = 256;

/** A text longer than this is parsed but not cached. */
export const PARSE_CACHE_TEXT_LIMIT: number = 1 << 14;

/**
 * The TypeScript server could not parse. Not a fault in the text being compiled, so a catch that tolerates malformed
 * source must let it through with {@link rethrowParseServerError}.
 *
 * @internal
 */
export class ParseServerError extends Error
{
    public constructor(cause: unknown)
    {
        super(`AzerothJS could not parse with TypeScript ${ version }: ${ cause instanceof Error ? cause.message : String(cause) }`, { cause });
        this.name = 'ParseServerError';
    }
}

/**
 * Throws `error` again when it is a {@link ParseServerError}. The first statement of a catch that tolerates
 * malformed source.
 *
 * @internal
 */
export function rethrowParseServerError(error: unknown): void
{
    if (error instanceof ParseServerError)
    {
        throw error;
    }
}

let server: API | undefined;
// Why the server could not start. Another start would fail the same way after the same wait, so the process keeps it.
let startFailure: { cause: unknown } | undefined;
const cache = new Map<string, SourceFile>();
let cached = 0;

// Sent for a lone surrogate: the server parses it as TypeScript 6 parsed the surrogate, in one code unit.
const STAND_IN = String.fromCharCode(0xE000);

/** The text as the server can read it: JSON cannot carry a lone surrogate. */
function wellFormed(text: string): string
{
    if (text.isWellFormed())
    {
        return text;
    }
    let sent = '';
    for (let i = 0; i < text.length; i++)
    {
        const code = text.charCodeAt(i);
        if (code < 0xD800 || code > 0xDFFF)
        {
            sent += text[i];
        }
        else if (code <= 0xDBFF && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xDC00 && text.charCodeAt(i + 1) <= 0xDFFF)
        {
            sent += text.slice(i, i + 2);
            i++;
        }
        else
        {
            sent += STAND_IN;
        }
    }
    return sent;
}

function closeQuietly(api: API | undefined): void
{
    try
    {
        api?.close();
    }
    catch
    {
        // The server is already gone; the caller reports the failure that brought it here.
    }
}

function dropServer(): void
{
    const failed = server;
    server = undefined;
    closeQuietly(failed);
}

/** A server that answers a fixed first request: one that cannot has failed to start, whatever the caller's text. */
function startServer(): API
{
    let started: API | undefined;
    try
    {
        started = new API({});
        started.createSourceFile('/azeroth-start.ts', '', { scriptKind: ScriptKind.TS }).dispose();
        return started;
    }
    catch (cause)
    {
        closeQuietly(started);
        // A RangeError is the caller's stack running out, not the server: the next parse starts again.
        if (cause instanceof RangeError)
        {
            throw cause;
        }
        startFailure = { cause };
        throw new ParseServerError(cause);
    }
}

/**
 * Parses text as TypeScript or TSX.
 *
 * @param text - The source text
 * @param kind - `ScriptKind.TS` or `ScriptKind.TSX`
 * @returns The parsed file; error-tolerant, so malformed text yields a tree with error nodes
 * @throws {@link ParseServerError} when the server fails. A server that could not start fails every later parse
 * until the process restarts; a server that fails a request is replaced by the next parse.
 * @internal
 */
export function parseSource(text: string, kind: ScriptKind.TS | ScriptKind.TSX): SourceFile
{
    if (startFailure !== undefined)
    {
        throw new ParseServerError(startFailure.cause);
    }
    const key = `${ kind }:${ text }`;
    const hit = cache.get(key);
    if (hit !== undefined)
    {
        cache.delete(key);
        cache.set(key, hit);
        return hit;
    }
    // The server drops a leading byte-order mark from the text while keeping it in node positions. The stand-ins are
    // one code unit each, so every position in the tree stays the same. Prepared outside the request, so a caller's
    // error is not taken for a server failure.
    const sent = wellFormed(text.charCodeAt(0) === 0xFEFF ? ` ${ text.slice(1) }` : text);
    server ??= startServer();
    let lease: RetainedSourceFile;
    try
    {
        lease = server.createSourceFile(kind === ScriptKind.TSX ? '/azeroth-slice.tsx' : '/azeroth-slice.ts', sent, { scriptKind: kind });
    }
    catch (cause)
    {
        // The request may have died halfway, so this server is not asked again.
        dropServer();
        if (cause instanceof RangeError)
        {
            throw cause;
        }
        throw new ParseServerError(cause);
    }
    const file = lease.sourceFile;
    try
    {
        lease.dispose();
    }
    catch
    {
        // The tree is complete; only the server is gone, and the next parse starts a new one.
        dropServer();
    }
    if (text.length <= PARSE_CACHE_TEXT_LIMIT)
    {
        cache.set(key, file);
        cached += key.length + PARSE_CACHE_ENTRY_COST;
        for (const [oldest] of cache)
        {
            if (cached <= PARSE_CACHE_BUDGET)
            {
                break;
            }
            cache.delete(oldest);
            cached -= oldest.length + PARSE_CACHE_ENTRY_COST;
        }
    }
    return file;
}
