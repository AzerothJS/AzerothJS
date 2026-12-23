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

import { version } from 'typescript';
import { API, DiagnosticCategory, type APIOptions, type RetainedSourceFile } from 'typescript/sync';
import {
    isJSDocNodeKind,
    isNoSubstitutionTemplateLiteral,
    isNumericLiteral,
    isStringLiteral,
    NodeFlags,
    ScriptKind,
    SyntaxKind,
    type NoSubstitutionTemplateLiteral,
    type Node,
    type NumericLiteral,
    type SourceFile,
    type StringLiteral
} from 'typescript/ast';

/** The cache's size: every kept tree costs its text length plus {@link PARSE_CACHE_ENTRY_COST}. */
export const PARSE_CACHE_BUDGET: number = 1 << 19;

/** The fixed cost of one cached tree, in characters of text. */
export const PARSE_CACHE_ENTRY_COST = 256;

/** A text longer than this is parsed but not cached. */
export const PARSE_CACHE_TEXT_LIMIT: number = 1 << 14;

/**
 * A TypeScript server could not parse or type-check. Not a fault in the text being compiled, so a catch that tolerates
 * malformed source must let it through with {@link rethrowParseServerError}.
 *
 * @internal
 */
export class ParseServerError extends Error
{
    public constructor(cause: unknown, task = 'parse')
    {
        super(`AzerothJS could not ${ task } with TypeScript ${ version }: ${ cause instanceof Error ? cause.message : String(cause) }`, { cause });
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

/**
 * A TypeScript server for one task in this thread, started by the first request that needs it.
 *
 * @internal
 */
export interface ServerSlot
{
    /** What the server does, as a failure message says it: `parse` or `type-check`. */
    readonly task: string;
    /** The options each new server starts with. */
    readonly options: APIOptions;
    /** The server answering requests, if one has started. */
    api: API | undefined;
    /** Why the server could not start. Another start would fail the same way after the same wait, so the slot keeps it. */
    startFailure: { cause: unknown } | undefined;
}

const parser: ServerSlot = { task: 'parse', options: {}, api: undefined, startFailure: undefined };
const cache = new Map<string, SourceFile>();
let cached = 0;
// The caller's text of every tree: a tree's own text holds the stand-ins sent to the server.
const callerText = new WeakMap<SourceFile, string>();

// The character sent for each lone surrogate of a tree's text, when it had any.
const standIns = new WeakMap<SourceFile, string>();
// The decimal text of each numeric literal sent in another spelling, by the literal's end.
const decimals = new WeakMap<SourceFile, Map<number, string>>();

// The server's tree encoder fails on a numeric literal whose decimal text is longer than the text up to its end, as
// in `(6e4)` ('60000' against 4 characters). Decimal texts are at most 24 characters, so only a literal in the first
// few can, and only one whose decimal text outgrows its spelling: one with an exponent (`6e4`, `1.e6`, `1e-6`, `1_e5`),
// a leading point, a radix prefix, or 16 to 20 digits that round up (`9999999999999999` reads '10000000000000000').
const NUMERAL_WINDOW = 32;

/** Whether text may hold a numeral the server's encoder cannot carry near the start of a parse. @internal */
export const NUMERAL_RISK: RegExp = /\d_*\.?_*[eE]|\.\d|0[xXoObB]|\d{16}/;

// The server strips a byte-order mark from the start of each piece of a value it returns, so a string literal's value
// that starts with U+FEFF, or has one right after a lone surrogate, comes back without it. Pieces of a literal's
// spelling that write U+FEFF; an escaped backslash is matched first so its `\\` is never read as one.
const BOM_PIECES = /\\\\|\\u\{(0*)[fF][eE][fF][fF]\}|\\u[fF][eE][fF][fF]|\ufeff/g;

/** Whether text[i] is a surrogate that is not half of a pair. @internal */
export function isLoneSurrogate(text: string, i: number): boolean
{
    const code = text.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF)
    {
        const next = text.charCodeAt(i + 1);
        return !(next >= 0xDC00 && next <= 0xDFFF);
    }
    if (code >= 0xDC00 && code <= 0xDFFF)
    {
        const previous = text.charCodeAt(i - 1);
        return !(previous >= 0xD800 && previous <= 0xDBFF);
    }
    return false;
}

/**
 * The character to send for a lone surrogate: a private-use character, which the server parses as TypeScript 6 parsed
 * the surrogate, in one code unit. U+E000 unless the text holds it raw or as a \u escape, so a literal's value holds
 * it only where a surrogate was.
 */
function standInFor(text: string): string
{
    const escaped = new Set<number>();
    for (const [, short, long] of text.matchAll(/\\u(?:([0-9a-fA-F]{4})|\{([0-9a-fA-F]+)\})/g))
    {
        escaped.add(Number.parseInt(short ?? long ?? '', 16));
    }
    for (let code = 0xE000; code <= 0xF8FF; code++)
    {
        if (!escaped.has(code) && !text.includes(String.fromCharCode(code)))
        {
            return String.fromCharCode(code);
        }
    }
    throw new Error('AzerothJS cannot parse text that holds a lone surrogate and every private-use character.');
}

/** The text as the server can read it (JSON cannot carry a lone surrogate), and the stand-in it holds, if any. */
function wellFormed(text: string): { sent: string; standIn?: string }
{
    if (text.isWellFormed())
    {
        return { sent: text };
    }
    const standIn = standInFor(text);
    let sent = '';
    for (let i = 0; i < text.length; i++)
    {
        sent += isLoneSurrogate(text, i) ? standIn : text[i];
    }
    return { sent, standIn };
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

/** Closes a slot's server, which the slot's next request replaces. @internal */
export function dropServer(slot: ServerSlot): void
{
    const failed = slot.api;
    slot.api = undefined;
    closeQuietly(failed);
}

/** A server that answers a fixed first request: one that cannot has failed to start, whatever the caller's text. */
function startServer(slot: ServerSlot): API
{
    let started: API | undefined;
    try
    {
        started = new API(slot.options);
        started.createSourceFile('/azeroth-start.ts', '', { scriptKind: ScriptKind.TS }).dispose();
        return started;
    }
    catch (cause)
    {
        closeQuietly(started);
        // A RangeError is the caller's stack running out, not the server: the next request starts again.
        if (cause instanceof RangeError)
        {
            throw cause;
        }
        slot.startFailure = { cause };
        throw new ParseServerError(cause, slot.task);
    }
}

const fileName = (kind: ScriptKind.TS | ScriptKind.TSX): string => (kind === ScriptKind.TSX ? '/azeroth-slice.tsx' : '/azeroth-slice.ts');

/**
 * One request to a slot's server under the failure rule: a server that could not start fails every later request, and
 * a server that fails a request is dropped, so the next request starts a new one.
 *
 * @throws {@link ParseServerError} when the server fails; a RangeError, the caller's stack, passes through
 * @internal
 */
export function serverRequest<T>(slot: ServerSlot, send: (api: API) => T): T
{
    if (slot.startFailure !== undefined)
    {
        throw new ParseServerError(slot.startFailure.cause, slot.task);
    }
    const api = slot.api ??= startServer(slot);
    try
    {
        return send(api);
    }
    catch (cause)
    {
        // The request may have died halfway, so this server is not asked again.
        dropServer(slot);
        if (cause instanceof RangeError)
        {
            throw cause;
        }
        throw new ParseServerError(cause, slot.task);
    }
}

/** Releases the server's copy of a parsed file; the tree stays complete. */
function release(lease: RetainedSourceFile): void
{
    try
    {
        lease.dispose();
    }
    catch
    {
        // Only the server is gone, and the next parse starts a new one.
        dropServer(parser);
    }
}

/**
 * The same numeral with its exponent digits zeroed, or without an exponent every digit after its first character or
 * radix prefix: every other character stays, so the token keeps its edges and its errors (a first digit kept is never a
 * leading zero), and its decimal text is no longer than it.
 */
function respelling(spelling: string): string
{
    if (/^0[xXoObB]/.test(spelling))
    {
        return spelling.slice(0, 2) + spelling.slice(2).replace(/[0-9a-fA-F]/g, '0');
    }
    const exponent = spelling.search(/[eE]/);
    return exponent === -1
        ? spelling.slice(0, 1) + spelling.slice(1).replace(/[0-9]/g, '0')
        : spelling.slice(0, exponent + 1) + spelling.slice(exponent + 1).replace(/[0-9]/g, '0');
}

/**
 * The text to send, with each numeric literal the server's encoder cannot carry respelled, and the decimal texts of
 * those literals. A parse of the text after a run of line breaks, which no literal can fail, finds them; its walk goes
 * only into nodes that start in the window, as every ancestor of such a literal does, and into their JSDoc.
 */
function respellNumerals(sent: string, kind: ScriptKind.TS | ScriptKind.TSX): { sent: string; numerals?: Map<number, string> }
{
    if (!NUMERAL_RISK.test(sent.slice(0, NUMERAL_WINDOW)))
    {
        return { sent };
    }
    const pad = '\n'.repeat(NUMERAL_WINDOW);
    // After the padding a shebang would read as code; blanked, it stays out of the probe as it stays out of the parse.
    const shebang = sent.startsWith('#!') ? /^#!.*/.exec(sent)?.[0].length ?? 0 : 0;
    const probe: RetainedSourceFile = serverRequest(parser, (api) => api.createSourceFile(fileName(kind), pad + ' '.repeat(shebang) + sent.slice(shebang), { scriptKind: kind }));
    const found: [start: number, end: number, decimal: string][] = [];
    try
    {
        const pending: Node[] = [probe.sourceFile];
        const inWindow = (node: Node): void =>
        {
            if (node.pos < pad.length + NUMERAL_WINDOW)
            {
                pending.push(node);
            }
        };
        for (let node = pending.pop(); node !== undefined; node = pending.pop())
        {
            if (isNumericLiteral(node) && node.end - pad.length < node.text.length)
            {
                found.push([nodeStart(node, probe.sourceFile) - pad.length, node.end - pad.length, node.text]);
            }
            node.jsDoc?.forEach(inWindow);
            node.forEachChild(inWindow);
        }
    }
    finally
    {
        release(probe);
    }
    if (found.length === 0)
    {
        return { sent };
    }
    let respelled = sent;
    const numerals = new Map<number, string>();
    for (const [start, end, decimal] of found)
    {
        respelled = respelled.slice(0, start) + respelling(respelled.slice(start, end)) + respelled.slice(end);
        numerals.set(end, decimal);
    }
    return { sent: respelled, numerals };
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
    // Cached trees included: the process cannot parse any more.
    if (parser.startFailure !== undefined)
    {
        throw new ParseServerError(parser.startFailure.cause);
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
    const prepared = wellFormed(text.charCodeAt(0) === 0xFEFF ? ` ${ text.slice(1) }` : text);
    const { sent, numerals } = respellNumerals(prepared.sent, kind);
    const lease: RetainedSourceFile = serverRequest(parser, (api) => api.createSourceFile(fileName(kind), sent, { scriptKind: kind }));
    const file = lease.sourceFile;
    callerText.set(file, text);
    if (prepared.standIn !== undefined)
    {
        standIns.set(file, prepared.standIn);
    }
    if (numerals !== undefined)
    {
        decimals.set(file, numerals);
    }
    release(lease);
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

/** Whether the parser reported an error anywhere in the file. @internal */
export function hasParseError(file: SourceFile): boolean
{
    return (file.flags & NodeFlags.ThisNodeOrAnySubNodesHasError) !== 0;
}

/** A syntax error: its range in the file, and what TypeScript says of it. @internal */
export interface ParseError
{
    start: number;
    end: number;
    text: string;
}

/**
 * The syntax errors the parser reported in the file, in the order of their places.
 *
 * @throws {@link ParseServerError} when the server fails
 * @internal
 */
export function parseErrors(file: SourceFile): ParseError[]
{
    if (!callerText.has(file))
    {
        throw new TypeError('parseErrors takes a file that parseSource returned');
    }
    if (!hasParseError(file))
    {
        return [];
    }
    const { diagnostics } = serverRequest(parser, (api) => api.transpileModule(file.text, { fileName: file.fileName, reportDiagnostics: true }));
    return (diagnostics ?? [])
        .filter((each) => each.category === DiagnosticCategory.Error && each.fileName === file.fileName && each.pos >= 0)
        .map(({ pos, end, text }) => ({ start: pos, end, text }))
        .sort((a, b) => a.start - b.start);
}

/** Where the parser reported errors in the file, ascending. @throws {@link ParseServerError} when the server fails @internal */
export function parseErrorPositions(file: SourceFile): number[]
{
    return [...new Set(parseErrors(file).map(({ start }) => start))];
}

/** The text a tree was parsed from, as the caller gave it (the tree's own text holds the server's stand-ins). @internal */
export function sourceTextOf(file: SourceFile): string
{
    return callerText.get(file) as string;
}

/**
 * A literal's value (a string's, or a number's decimal text), as TypeScript 6 read it from the caller's text: the
 * server's value holds the stand-in for each lone surrogate, misses a U+FEFF at the start of a piece, and is the
 * respelling's for a numeral the server could not carry.
 *
 * @internal
 */
export function literalText(node: StringLiteral | NoSubstitutionTemplateLiteral | NumericLiteral, file: SourceFile = node.getSourceFile()): string
{
    const text = sourceTextOf(file);
    const start = nodeStart(node, file);
    if (isNumericLiteral(node))
    {
        // TypeScript 7 gives a legacy octal literal its exact integer, up to 64 bits; TypeScript 6 gave the number's text.
        const spelling = text.slice(start, node.end);
        return decimals.get(file)?.get(node.end) ?? (/^0[0-7]+$/.test(spelling) ? String(Number.parseInt(spelling, 8)) : node.text);
    }
    const spelling = text.slice(start, node.end);
    if ([...spelling.matchAll(BOM_PIECES)].some(([piece]) => piece !== '\\\\'))
    {
        return withByteOrderMarks(spelling);
    }
    const standIn = standIns.get(file);
    if (standIn === undefined || !node.text.includes(standIn))
    {
        return node.text;
    }
    // A stand-in reaches the value only from the literal's own text, one for one and in order.
    const surrogates: string[] = [];
    for (let i = start; i < node.end; i++)
    {
        if (isLoneSurrogate(text, i))
        {
            surrogates.push(text[i] as string);
        }
    }
    let next = 0;
    return node.text.replaceAll(standIn, () => surrogates[next++] as string);
}

/** The value of a string literal's spelling, read from a parse in which each U+FEFF it writes is a private-use marker. */
function withByteOrderMarks(spelling: string): string
{
    const marker = standInFor(spelling);
    const hex = marker.charCodeAt(0).toString(16);
    const marked = spelling.replace(BOM_PIECES, (piece: string, zeros: string | undefined) =>
    {
        if (piece === '\\\\')
        {
            return piece;
        }
        if (piece === '\ufeff')
        {
            return marker;
        }
        return zeros === undefined ? `\\u${ hex }` : `\\u{${ zeros }${ hex }}`;
    });
    const file = parseSource(`x = ${ marked }`, ScriptKind.TS);
    let literal: StringLiteral | NoSubstitutionTemplateLiteral | undefined;
    const visit = (node: Node): void =>
    {
        if (literal !== undefined)
        {
            return;
        }
        if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node))
        {
            literal = node;
            return;
        }
        node.forEachChild(visit);
    };
    file.forEachChild(visit);
    return literalText(literal as StringLiteral | NoSubstitutionTemplateLiteral, file).replaceAll(marker, '\ufeff');
}

// TypeScript 6's trivia rules for node starts and texts. TypeScript 7.1's JavaScript tables swap U+1680 (a space) and
// U+1685 (a letter), and its getStart also differs on conflict markers; delete these and use the node methods once a
// TypeScript 7 release passes the node-start spec with them.

/** Whether a character is whitespace or a line break to TypeScript 6 (its isWhiteSpaceLike). @internal */
export function isTriviaSpace(ch: number): boolean
{
    return ch === 0x20 || ch === 0x09 || ch === 0x0B || ch === 0x0C || ch === 0x0A || ch === 0x0D
        || ch === 0xA0 || ch === 0x85 || ch === 0x1680 || (ch >= 0x2000 && ch <= 0x200B)
        || ch === 0x2028 || ch === 0x2029 || ch === 0x202F || ch === 0x205F || ch === 0x3000 || ch === 0xFEFF;
}

function isTriviaLineBreak(ch: number): boolean
{
    return ch === 0x0A || ch === 0x0D || ch === 0x2028 || ch === 0x2029;
}

/** `<<<<<<< `, `|||||||`, `=======` or `>>>>>>> ` at the start of a line. */
function isConflictMarker(text: string, pos: number): boolean
{
    if ((pos !== 0 && !isTriviaLineBreak(text.charCodeAt(pos - 1))) || pos + 7 >= text.length)
    {
        return false;
    }
    const ch = text.charCodeAt(pos);
    for (let i = 1; i < 7; i++)
    {
        if (text.charCodeAt(pos + i) !== ch)
        {
            return false;
        }
    }
    return ch === 0x3D || text.charCodeAt(pos + 7) === 0x20;
}

function skipConflictMarker(text: string, pos: number): number
{
    const ch = text.charCodeAt(pos);
    if (ch === 0x3C || ch === 0x3E)
    {
        while (pos < text.length && !isTriviaLineBreak(text.charCodeAt(pos)))
        {
            pos++;
        }
        return pos;
    }
    while (pos < text.length)
    {
        const current = text.charCodeAt(pos);
        if ((current === 0x3D || current === 0x3E) && current !== ch && isConflictMarker(text, pos))
        {
            break;
        }
        pos++;
    }
    return pos;
}

/** TypeScript 6's skipTrivia, never stopping after a line break. */
function skipTrivia(text: string, pos: number, stopAtComments: boolean): number
{
    for (;;)
    {
        const ch = text.charCodeAt(pos);
        switch (ch)
        {
            case 0x0D:
            case 0x0A:
                pos += ch === 0x0D && text.charCodeAt(pos + 1) === 0x0A ? 2 : 1;
                continue;
            case 0x09:
            case 0x0B:
            case 0x0C:
            case 0x20:
                pos++;
                continue;
            case 0x2F:
                if (stopAtComments)
                {
                    break;
                }
                if (text.charCodeAt(pos + 1) === 0x2F)
                {
                    pos += 2;
                    while (pos < text.length && !isTriviaLineBreak(text.charCodeAt(pos)))
                    {
                        pos++;
                    }
                    continue;
                }
                if (text.charCodeAt(pos + 1) === 0x2A)
                {
                    pos += 2;
                    while (pos < text.length)
                    {
                        if (text.charCodeAt(pos) === 0x2A && text.charCodeAt(pos + 1) === 0x2F)
                        {
                            pos += 2;
                            break;
                        }
                        pos++;
                    }
                    continue;
                }
                break;
            case 0x3C:
            case 0x7C:
            case 0x3D:
            case 0x3E:
                if (isConflictMarker(text, pos))
                {
                    pos = skipConflictMarker(text, pos);
                    continue;
                }
                break;
            case 0x23:
                if (pos === 0 && text.charCodeAt(1) === 0x21)
                {
                    pos = (/^#!.*/.exec(text) as RegExpExecArray)[0].length;
                    continue;
                }
                break;
            default:
                if (ch > 0x7F && isTriviaSpace(ch))
                {
                    pos++;
                    continue;
                }
                break;
        }
        return pos;
    }
}

/** Where a node's first token starts, as TypeScript 6's getStart computes it for a TS tree. @internal */
export function nodeStart(node: Node, file: SourceFile = node.getSourceFile()): number
{
    // A missing node has no width; skipping trivia would land on the next token.
    if (node.pos === node.end && node.pos >= 0 && node.kind !== SyntaxKind.EndOfFile)
    {
        return node.pos;
    }
    return skipTrivia(file.text, node.pos, isJSDocNodeKind(node.kind));
}

/** A node's text without its leading trivia, from the caller's text. @internal */
export function nodeText(node: Node, file: SourceFile = node.getSourceFile()): string
{
    return sourceTextOf(file).slice(nodeStart(node, file), node.end);
}
