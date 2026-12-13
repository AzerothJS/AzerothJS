// @vitest-environment node
//
// Node starts over the trivia matrix: every character TypeScript 6 reads as trivia, and near misses, before tokens in
// many contexts. trivia-starts.json holds TypeScript 6's starts; the compiler's slices must find starts the same way.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { triviaTexts } from './fixtures/ts-parse/trivia-matrix.ts';
import { kindNamer } from './fixtures/ts-parse/serialize.ts';

const recorded = JSON.parse(readFileSync(new URL('./fixtures/ts-parse/trivia-starts.json', import.meta.url), 'utf8')) as { kinds: string[]; starts: string[] };
const kindName = kindNamer(ts.SyntaxKind);

/** Each node's kind and start, in preorder, without the source file and its end-of-file token. */
const startsOf = (text: string): string[] =>
{
    const file = ts.createSourceFile('/trivia.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const out: string[] = [];
    const visit = (node: ts.Node): void =>
    {
        const name = kindName(node.kind);
        if (name !== 'EndOfFile')
        {
            out.push(`${ name }:${ node.getStart(file) }`);
        }
        ts.forEachChild(node, visit);
    };
    ts.forEachChild(file, visit);
    return out;
};

const expected = (row: string): string[] => (row === '' ? [] : row.split(',').map((pair) =>
{
    const [kind, start] = pair.split(':');
    return `${ recorded.kinds[Number(kind)] }:${ start }`;
}));

describe('node starts over the trivia matrix', () =>
{
    const texts = triviaTexts();

    it('has one recorded row per text', () =>
    {
        expect(recorded.starts).toHaveLength(texts.length);
    });

    it('finds every node start TypeScript 6 found', () =>
    {
        const wrong = texts.flatMap(({ label, text }, i) =>
        {
            const got = startsOf(text);
            const want = expected(recorded.starts[i] as string);
            return JSON.stringify(got) === JSON.stringify(want) ? [] : [`${ label }: ${ JSON.stringify(text) } got ${ got.join(' ') } want ${ want.join(' ') }`];
        });
        expect(wrong.slice(0, 5), `${ wrong.length } of ${ texts.length } texts differ`).toEqual([]);
    });
});
