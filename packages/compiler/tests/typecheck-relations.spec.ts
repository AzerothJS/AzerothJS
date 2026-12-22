// @vitest-environment node
//
// How relate() codes TypeScript 7's bare member-level failures: one parse of the projection at most, a second check only
// where a satisfies expression's own check and one outside it would be read differently, and the answers it falls back to.
import { describe, it, expect, vi } from 'vitest';
import type { NativeCheckResult, RawDiagnostic } from '../src/native-check.ts';
import { relate } from '../src/typecheck-relations.ts';

const state = vi.hoisted(() => ({ parses: 0 }));

vi.mock('../src/ts-parser.ts', async (importOriginal) =>
{
    const real = await importOriginal<typeof import('../src/ts-parser.ts')>();
    return {
        ...real,
        parseSource: (...args: Parameters<typeof real.parseSource>): ReturnType<typeof real.parseSource> =>
        {
            state.parses++;
            return real.parseSource(...args);
        }
    };
});

const ENFORCED: ReadonlySet<number> = new Set([1360, 2345, 2739, 2741]);

/** A diagnostic of a code over the n-th place a text stands in the module. */
function failure(code: string, over: string, number: number, n = 0): RawDiagnostic
{
    let start = -1;
    for (let i = 0; i <= n; i++)
    {
        start = code.indexOf(over, start + 1);
    }
    return { code: number, start, length: over.length, messageText: `${ number } at ${ over } ${ n }`, related: [] };
}

/** What relate() answers, the texts it asked a second check for, and the parses it made. */
function coded(code: string, semantic: RawDiagnostic[], second: Partial<NativeCheckResult> = {}, syntactic: RawDiagnostic[] = []): { codes: number[]; texts: string[]; parses: number }
{
    const texts: string[] = [];
    state.parses = 0;
    const answers = relate({ syntactic, semantic }, code, ENFORCED, (text) =>
    {
        texts.push(text);
        return { syntactic: [], semantic: [], ...second };
    });
    return { codes: answers.map((each) => each.code), texts, parses: state.parses };
}

describe('the relation of a member-level failure', () =>
{
    it('costs one parse of the projection, at the first such failure', () =>
    {
        const code = 'take({}); take([]); const x: number = "";';
        expect(coded(code, [failure(code, 'x', 2322)])).toEqual({ codes: [2322], texts: [], parses: 0 });
        expect(coded(code, [failure(code, '{}', 2740), failure(code, '[]', 2741), failure(code, 'x', 2322)])).toEqual({ codes: [2345, 2345, 2322], texts: [], parses: 1 });
    });

    it('is found at any depth of an operator chain', () =>
    {
        const code = `take({}).a + ${ Array.from({ length: 6000 }, (_, i) => `'line ${ i }'`).join(' + ') };`;
        expect(coded(code, [failure(code, '{}', 2740)]).codes).toEqual([2345]);
    });

    it('at a using initializer is the disposal check\'s, unless the value was meant to be called', () =>
    {
        const code = '{ using open: Lock = Lock; }';
        const found = failure(code, 'Lock', 2741, 1);
        expect(coded(code, [found]).codes).toEqual([2850]);
        expect(coded(code, [{ ...found, related: [2728] }]).codes).toEqual([2850]);
        expect(coded(code, [{ ...found, related: [6212] }]).codes).toEqual([2741]);
        expect(coded(code, [{ ...found, related: [2728, 6213] }]).codes).toEqual([2741]);
    });
});

describe('a member-level failure on a satisfies expression', () =>
{
    it('needs no second check where the check outside is enforced as well', () =>
    {
        for (const [code, over, number] of [
            ['take({} satisfies Six);', 'satisfies', 2740],
            ['take(Big satisfies Six);', 'Big', 2740],
            ['const v = {} satisfies Two;', 'satisfies', 2741]
        ] as const)
        {
            expect(coded(code, [failure(code, over, number)]), code).toEqual({ codes: [1360], texts: [], parses: 1 });
        }
    });

    it('is asked once for a module, each its own where the second check repeats it', () =>
    {
        const code = 'f = {} satisfies Six; g = [] satisfies Six;';
        const text = 'f = (0, {} satisfies Six) satisfies unknown ; g = (0, [] satisfies Six) satisfies unknown ;';
        const [first, other] = [failure(code, 'satisfies', 2740), failure(code, 'satisfies', 4104, 1)];
        // In the second text the keyword of the second expression is the third one.
        const repeated = { ...other, start: failure(text, 'satisfies', 4104, 2).start };
        expect(coded(code, [first, other], { semantic: [repeated] })).toEqual({ codes: [2740, 1360], texts: [text], parses: 1 });
    });

    it('is told from another failure at the same place', () =>
    {
        const code = 'f = {} satisfies Six;';
        const text = 'f = (0, {} satisfies Six) satisfies unknown ;';
        const first = failure(code, 'satisfies', 2740);
        const repeated = { ...first, start: failure(text, 'satisfies', 2740).start };
        expect(coded(code, [first, { ...first, code: 4104, messageText: 'another' }], { semantic: [repeated] })).toEqual({ codes: [1360, 4104], texts: [text], parses: 1 });
        expect(coded(code, [first], { semantic: [{ ...repeated, code: 1360 }] }).codes).toEqual([2740]);
        expect(coded(code, [first], { semantic: [{ ...repeated, messageText: 'another' }] }).codes).toEqual([2740]);
        expect(coded(code, [first], { semantic: [first] }).codes).toEqual([2740]);
    });

    it('is asked about at the value as at the keyword', () =>
    {
        const code = 'f = ((Big) satisfies Six);';
        const text = 'f = ((0, (Big) satisfies Six) satisfies unknown );';
        const found = failure(code, 'Big', 2740);
        expect(coded(code, [found], { semantic: [failure(text, 'Big', 2740)] })).toEqual({ codes: [1360], texts: [text], parses: 1 });
        expect(coded(code, [found])).toEqual({ codes: [2740], texts: [text], parses: 1 });
    });

    it('is asked about around the outermost of a chain, and around each of two in one another', () =>
    {
        const chain = 'f = ((Big satisfies object) satisfies {}) satisfies Six;';
        const text = 'f = (0, ((Big satisfies object) satisfies {}) satisfies Six) satisfies unknown ;';
        for (const [over, n] of [['Big', 0], ['satisfies', 0], ['satisfies', 1], ['satisfies', 2]] as const)
        {
            expect(coded(chain, [failure(chain, over, 2740, n)], { semantic: [failure(text, over, 2740, n)] }), `${ over } ${ n }`).toEqual({ codes: [1360], texts: [text], parses: 1 });
        }
        const nested = 'f = [{} satisfies Six] satisfies Rows;';
        const apart = 'f = (0, [(0, {} satisfies Six) satisfies unknown ] satisfies Rows) satisfies unknown ;';
        const [inner, outer] = [failure(nested, 'satisfies', 2740), failure(nested, 'satisfies', 2740, 1)];
        expect(coded(nested, [inner, outer], { semantic: [{ ...outer, start: failure(apart, 'satisfies', 2740, 2).start }] })).toEqual({ codes: [2740, 1360], texts: [apart], parses: 1 });
    });

    it('is the expression\'s own where the expression starts a statement, which no check stands outside', () =>
    {
        for (const code of ['const draft = load()\ndraft satisfies Six\n', 'if (ok) row satisfies Six;', 'row satisfies Six ? on() : off();', 'row satisfies object satisfies Six;'])
        {
            expect(coded(code, [failure(code, 'satisfies', 2740)]), code).toEqual({ codes: [1360], texts: [], parses: 1 });
        }
        // Parentheses around it start the statement instead.
        const code = '(row satisfies Six);';
        expect(coded(code, [failure(code, 'satisfies', 2740)]).texts).toEqual(['((0, row satisfies Six) satisfies unknown );']);
    });

    it('is the expression\'s own where the second text has a syntax error the module has not', () =>
    {
        const code = 'f = {} satisfies Six;';
        const found = failure(code, 'satisfies', 2740);
        expect(coded(code, [found], { syntactic: [found] }).codes).toEqual([1360]);
        expect(coded(code, [found], { syntactic: [found] }, [found]).codes).toEqual([2740]);
        expect(coded(code, [found], { syntactic: [found, found] }, [found]).codes).toEqual([1360]);
    });
});
