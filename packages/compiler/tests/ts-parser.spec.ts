// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { isJsxSelfClosingElement, isNumericLiteral, isVariableStatement, NodeFlags, ScriptKind, type Node, type NumericLiteral, type SourceFile, type StringLiteral } from 'typescript7/ast';

import {
    hasParseError,
    isTriviaSpace,
    literalText,
    nodeStart,
    nodeText,
    PARSE_CACHE_BUDGET,
    PARSE_CACHE_ENTRY_COST,
    PARSE_CACHE_TEXT_LIMIT,
    parseErrorPositions,
    parseSource,
    sourceTextOf
} from '../src/ts-parser.ts';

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

describe('parse errors on the TypeScript 7 server', () =>
{
    const parse = (text: string): SourceFile => parseSource(text, ScriptKind.TS);

    it('tells a tree with a parse error from one without', () =>
    {
        expect(hasParseError(parse('let a = ;'))).toBe(true);
        expect(hasParseError(parse('let c = 1;'))).toBe(false);
    });

    it('finds the error starts TypeScript 6 reported', () =>
    {
        expect(parseErrorPositions(parse('let a = ;'))).toEqual([8]);
        expect(parseErrorPositions(parse('f(;\nlet b = 1;'))).toEqual([2]);
        expect(parseErrorPositions(parse('let x = (1 +;'))).toEqual([12]);
        expect(parseErrorPositions(parse('let c = 1;'))).toEqual([]);
    });

    it('takes only a file that parseSource returned', () =>
    {
        const statement = parse('let a = ;').statements[0] as unknown as SourceFile;
        expect(() => parseErrorPositions(statement)).toThrow(TypeError);
    });

    it('finds the errors at a lone surrogate where TypeScript 6 found them', () =>
    {
        const lone = String.fromCharCode(0xD800);
        expect(parseErrorPositions(parse(`x${ lone } = 1;`))).toEqual([1, 3]);
        expect(parseErrorPositions(parse(`let s = 1 + ${ lone };`))).toEqual([12]);
    });
});

describe('node starts and texts', () =>
{
    const parse = (text: string): SourceFile => parseSource(text, ScriptKind.TS);
    const typeOf = (file: SourceFile): Node | undefined =>
    {
        const statement = file.statements[0];
        return statement !== undefined && isVariableStatement(statement) ? statement.declarationList.declarations[0]?.type : undefined;
    };

    it('reads U+1685 as a letter and U+1680 as a space, as TypeScript 6 did', () =>
    {
        const letter = initializer(parse(`let x = ${ String.fromCharCode(0x1685) }abc;`)) as Node;
        expect(nodeStart(letter)).toBe(8);
        expect(nodeText(letter)).toBe(`${ String.fromCharCode(0x1685) }abc`);
        const spaced = initializer(parse(`let y =${ String.fromCharCode(0x1680) }z;`)) as Node;
        expect(nodeStart(spaced)).toBe(8);
        expect(nodeText(spaced)).toBe('z');
    });

    it('starts a missing node where it is, without skipping to the next token', () =>
    {
        const missing = initializer(parse('let a = ;')) as Node;
        expect(nodeStart(missing)).toBe(7);
        expect(nodeText(missing)).toBe('');
    });

    it('starts a JSDoc type at a comment before it, as TypeScript 6 did', () =>
    {
        const file = parse('let x: /*c*/ ?number;');
        expect(nodeText(typeOf(file) as Node, file)).toBe('/*c*/ ?number');
        expect(nodeText(initializer(parse('let y = /*c*/ 1;')) as Node)).toBe('1');
    });

    it('takes a text from the caller\'s text, not the stand-ins the server read', () =>
    {
        const lone = String.fromCharCode(0xD800);
        const text = `let s = 'a${ lone }b';`;
        const file = parse(text);
        expect(sourceTextOf(file)).toBe(text);
        expect(file.text).toBe(`let s = 'a${ String.fromCharCode(0xE000) }b';`);
        expect(nodeText(initializer(file) as Node, file)).toBe(`'a${ lone }b'`);
    });
});

describe('literalText', () =>
{
    const lone = (code: number): string => String.fromCharCode(code);
    const value = (text: string): string =>
    {
        const file = parseSource(text, ScriptKind.TS);
        return literalText(initializer(file) as StringLiteral, file);
    };

    it('gives each lone surrogate of the literal back in order, after escapes and past surrogates in a comment before it', () =>
    {
        expect(value(`let s = /* ${ lone(0xDBFF) } */ 'a${ lone(0xD800) }\\x41${ lone(0xDC00) }\\u0042';`)).toBe(`a${ lone(0xD800) }A${ lone(0xDC00) }B`);
        expect(value(`let t = \`${ lone(0xDFFF) }${ lone(0xDFFF) }\`;`)).toBe(`${ lone(0xDFFF) }${ lone(0xDFFF) }`);
    });

    it('keeps a private-use character the text holds, raw or escaped, apart from the stand-ins', () =>
    {
        expect(value(`let s = '${ lone(0xE000) }${ lone(0xD800) }\\uE000\\u{E001}${ lone(0xE002) }';`))
            .toBe(`${ lone(0xE000) }${ lone(0xD800) }${ lone(0xE000) }${ lone(0xE001) }${ lone(0xE002) }`);
    });

    it('gives the server value of a literal in a text without lone surrogates', () =>
    {
        expect(value(`let s = '${ lone(0xE000) }\\x41';`)).toBe(`${ lone(0xE000) }A`);
    });
});

describe('numerals whose decimal text is longer than the text before their end', () =>
{
    const numeral = (file: SourceFile): NumericLiteral =>
    {
        let found: NumericLiteral | undefined;
        file.forEachChild(function visit(node): void
        {
            if (found === undefined && isNumericLiteral(node))
            {
                found = node;
            }
            node.forEachChild(visit);
        });
        return found as NumericLiteral;
    };

    // The server's encoder fails on these where the literal ends before its decimal text would (6e4 is '60000').
    it.each(['6e4', '12e5', '1e5', '1e20', '1e21', '1.e-6', '6.e4', '1.E12', '9999999999999999', '99999999999999999999', '.5', '.123456789012345678', '0xFFFFFFFFFF', '0b111111111111', '1e1_0', '5e-7'])('parses %s at every offset and reads its decimal text', (spelling) =>
    {
        const decimal = String(Number(spelling.replaceAll('_', '')));
        for (let offset = 0; offset <= 24; offset++)
        {
            for (const text of [`${ ' '.repeat(offset) }(${ spelling });`, `${ ' '.repeat(offset) }${ spelling };`])
            {
                const file = parseSource(text, ScriptKind.TS);
                expect(literalText(numeral(file), file), JSON.stringify(text)).toBe(decimal);
                expect(hasParseError(file), JSON.stringify(text)).toBe(false);
            }
        }
    });

    // Each text against itself after 32 line breaks, where no numeral is at risk: the same tree, errors and flag.
    it.each(['typeof.5e20;', 'x in.5e20;', '( 1e9e );', '(1e20n);', '(0_04e6);', '(6e4.toFixed(1));', '(1.e6 + .5);', '0x1F;', '(12e5);', '(120.5e19);', '9999999999999999 > 1e5;', '99999999999999999999 > 0x1F;',
        '1_e5;', '(1._e5);', '1_.e5;', '9_e5 > x;', '/** @type {1_e20} */ let x = 1;'])('keeps the tree, the errors and the flag of %j', (text) =>
    {
        const shape = (source: string, shift: number): string[] =>
        {
            const file = parseSource(source, ScriptKind.TS);
            const out = [`dirty ${ hasParseError(file) }`, `errors ${ parseErrorPositions(file).map((at) => at - shift).join(',') }`];
            file.forEachChild(function visit(node): void
            {
                out.push(`${ node.kind }:${ nodeStart(node, file) - shift }:${ node.end - shift }`);
                node.forEachChild(visit);
            });
            return out;
        };
        expect(shape(text, 0)).toEqual(shape(`${ '\n'.repeat(32) }${ text }`, 32));
    });

    it('reads a legacy octal literal as TypeScript 6 did, past 2 to the 53rd', () =>
    {
        const cases: [text: string, decimal: string][] = [['(0777);', '511'], ['(0777777777777777777);', '18014398509481984'], ['(07777777777777777777777);', '73786976294838210000']];
        for (const [text, decimal] of cases)
        {
            const file = parseSource(text, ScriptKind.TS);
            expect(literalText(numeral(file), file), text).toBe(decimal);
        }
    });

    it('parses a numeral at risk in JSDoc and after a shebang that opens a template', () =>
    {
        expect(hasParseError(parseSource('/** @type {1e20} */ let x = 1;', ScriptKind.TS))).toBe(false);
        // The shebang line opens a template if read as code, which would hide the numeral from the probe.
        const file = parseSource('#!\`\n(1e20);', ScriptKind.TS);
        expect(literalText(numeral(file), file)).toBe('100000000000000000000');
    });

    it('keeps the tree a respelled numeral sits in, with a member access after it', () =>
    {
        const file = parseSource('(6e4.toFixed(1), .5.toFixed(1));', ScriptKind.TS);
        expect(hasParseError(file)).toBe(false);
        expect(sourceTextOf(file)).toBe('(6e4.toFixed(1), .5.toFixed(1));');
        expect(nodeText(file.statements[0] as Node, file)).toBe('(6e4.toFixed(1), .5.toFixed(1));');
    });
});

describe('a string value that starts with U+FEFF', () =>
{
    const FEFF = String.fromCharCode(0xFEFF);
    const value = (spelling: string): string =>
    {
        const file = parseSource(`let s = ${ spelling };`, ScriptKind.TS);
        return literalText(initializer(file) as StringLiteral, file);
    };

    it.each([
        [`'${ FEFF }a'`, `${ FEFF }a`],
        ["'\\uFEFFa'", `${ FEFF }a`],
        ["'\\u{feff}a'", `${ FEFF }a`],
        ["'\\u{000FEFF}a'", `${ FEFF }a`],
        [`'${ FEFF }${ FEFF }'`, `${ FEFF }${ FEFF }`],
        ["`\\ufeff`", FEFF],
        ["'\\uD800\\uFEFFx'", `${ String.fromCharCode(0xD800) }${ FEFF }x`],
        [`'${ String.fromCharCode(0xD800) }${ FEFF }x'`, `${ String.fromCharCode(0xD800) }${ FEFF }x`],
        [`'\\${ FEFF }a'`, `${ FEFF }a`],
        [`'${ String.fromCharCode(0xE000) }\\uFEFF'`, `${ String.fromCharCode(0xE000) }${ FEFF }`],
        // \U is an identity escape: the letter U.
        ["'a\\UFEFF'", 'aUFEFF'],
        ["'\\U{FEFF}x'", 'U{FEFF}x']
    ])('reads %j as TypeScript 6 did', (spelling, expected) =>
    {
        expect(value(spelling)).toBe(expected);
    });

    it('reads an escaped backslash before uFEFF as the six characters it writes', () =>
    {
        expect(value("'\\\\uFEFF'")).toBe('\\uFEFF');
    });
});

describe('isTriviaSpace', () =>
{
    it('holds for exactly the 27 characters TypeScript 6 read as whitespace or a line break', () =>
    {
        const spaces = Array.from({ length: 12 }, (_, i) => 0x2000 + i);
        const expected = [0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x20, 0x85, 0xA0, 0x1680, ...spaces, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF];
        const found: number[] = [];
        for (let ch = 0; ch <= 0xFFFF; ch++)
        {
            if (isTriviaSpace(ch))
            {
                found.push(ch);
            }
        }
        expect(found).toEqual(expected);
    });
});
