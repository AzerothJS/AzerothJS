// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { isJsxSelfClosingElement, isVariableStatement, NodeFlags, ScriptKind, type SourceFile } from 'typescript7/ast';

import { PARSE_CACHE_BUDGET, PARSE_CACHE_ENTRY_COST, PARSE_CACHE_TEXT_LIMIT, parseSource } from '../src/ts-parser.ts';

const initializer = (file: SourceFile): unknown =>
{
    const statement = file.statements[0];
    return statement !== undefined && isVariableStatement(statement) ? statement.declarationList.declarations[0]?.initializer : undefined;
};

describe('parseSource on the TypeScript 7 server', () =>
{
    it('reads markup only in TSX', () =>
    {
        const tsx = parseSource('const e = <div/>;', ScriptKind.TSX);
        const ts = parseSource('const e = <div/>;', ScriptKind.TS);
        expect(isJsxSelfClosingElement(initializer(tsx) as never)).toBe(true);
        expect(initializer(ts) === undefined || !isJsxSelfClosingElement(initializer(ts) as never)).toBe(true);
        expect(ts.flags & NodeFlags.ThisNodeOrAnySubNodesHasError).not.toBe(0);
    });

    it('returns one tree per kind and text', () =>
    {
        const ts = parseSource('let same = 1;', ScriptKind.TS);
        expect(parseSource('let same = 1;', ScriptKind.TS)).toBe(ts);
        expect(parseSource('let same = 1;', ScriptKind.TSX)).not.toBe(ts);
    });

    it('keeps the most recently used trees within its budget and drops the least recently used first', () =>
    {
        // Every text costs the same, so the budget holds exactly this many.
        const text = (i: number): string => `f${ String(i).padStart(6, '0') }`;
        const fits = Math.floor(PARSE_CACHE_BUDGET / (`${ ScriptKind.TS }:${ text(0) }`.length + PARSE_CACHE_ENTRY_COST));
        const trees = Array.from({ length: fits }, (_, i) => parseSource(text(i), ScriptKind.TS));
        // All of them are still cached, and touching the oldest makes it the newest.
        expect(parseSource(text(0), ScriptKind.TS)).toBe(trees[0]);
        parseSource(text(fits), ScriptKind.TS);
        expect(parseSource(text(0), ScriptKind.TS)).toBe(trees[0]);
        expect(parseSource(text(2), ScriptKind.TS)).toBe(trees[2]);
        expect(parseSource(text(1), ScriptKind.TS)).not.toBe(trees[1]);
    });

    it('does not keep a text longer than PARSE_CACHE_TEXT_LIMIT', () =>
    {
        const fits = `let a = '${ 'x'.repeat(PARSE_CACHE_TEXT_LIMIT - 11) }';`;
        const long = `let b = '${ 'x'.repeat(PARSE_CACHE_TEXT_LIMIT) }';`;
        expect(fits).toHaveLength(PARSE_CACHE_TEXT_LIMIT);
        expect(parseSource(fits, ScriptKind.TS)).toBe(parseSource(fits, ScriptKind.TS));
        expect(parseSource(long, ScriptKind.TS)).not.toBe(parseSource(long, ScriptKind.TS));
    });

    it('keeps a tree readable after the server released its copy', () =>
    {
        const text = 'const tree = { a: [1, 2], b: `x${ y }` };';
        const file = parseSource(text, ScriptKind.TS);
        let nodes = 0;
        file.forEachChild(function visit(node): void
        {
            nodes++;
            expect(node.parent).toBeDefined();
            node.forEachChild(visit);
        });
        expect(nodes).toBeGreaterThan(10);
        expect(file.statements[0]?.getText(file)).toBe(text);
    });

    it('reads text after a leading byte-order mark at the positions TypeScript 6 gave', () =>
    {
        const file = parseSource(`${ String.fromCharCode(0xFEFF) }let bom = 1;`, ScriptKind.TS);
        const statement = file.statements[0];
        const name = statement !== undefined && isVariableStatement(statement) ? statement.declarationList.declarations[0]?.name : undefined;
        expect(name?.getStart(file)).toBe(5);
        expect(name?.getText(file)).toBe('bom');
        expect(statement?.getStart(file)).toBe(1);
    });

    it('parses text holding lone surrogates at the positions TypeScript 6 gave', () =>
    {
        const lone = String.fromCharCode(0xD800);
        const file = parseSource(`let s = "a${ lone }b"; let t = 1;`, ScriptKind.TS);
        expect(file.statements.map((statement) => [statement.pos, statement.end])).toEqual([[0, 14], [14, 25]]);
    });

    it('parses past a lone surrogate in code, as TypeScript 6 did', () =>
    {
        // TypeScript reads U+FFFD in code as a binary file and stops; the stand-in reads as one invalid character.
        const file = parseSource(`x${ String.fromCharCode(0xD800) } = 1; let t = 1;`, ScriptKind.TS);
        expect(file.statements).toHaveLength(3);
    });
});
