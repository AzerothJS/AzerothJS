// @vitest-environment node
//
// Node starts over the trivia matrix: every character TypeScript 6 reads as trivia, and near misses, before tokens in
// many contexts. trivia-starts.json holds TypeScript 6's starts; nodeStart over TypeScript 7 trees must find them all.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { ScriptKind, SyntaxKind, type Node, type SourceFile } from 'typescript7/ast';
import { nodeStart, parseSource } from '../src/ts-parser.ts';
import { triviaTexts } from './fixtures/ts-parse/trivia-matrix.ts';
import { kindNamer } from './fixtures/ts-parse/serialize.ts';

const recorded = JSON.parse(readFileSync(new URL('./fixtures/ts-parse/trivia-starts.json', import.meta.url), 'utf8')) as { kinds: string[]; starts: string[] };
const kindName = kindNamer(SyntaxKind);

/** Each node of the file in preorder, without the source file and its end-of-file token. */
const nodesOf = (file: SourceFile): Node[] =>
{
    const out: Node[] = [];
    const visit = (node: Node): void =>
    {
        if (node.kind !== SyntaxKind.EndOfFile)
        {
            out.push(node);
        }
        node.forEachChild(visit);
    };
    file.forEachChild(visit);
    return out;
};

const startsOf = (text: string, start: (node: Node, file: SourceFile) => number): string[] =>
{
    const file = parseSource(text, ScriptKind.TS);
    return nodesOf(file).map((node) => `${ kindName(node.kind) }:${ start(node, file) }`);
};

const expected = (row: string): string[] => (row === '' ? [] : row.split(',').map((pair) =>
{
    const [kind, start] = pair.split(':');
    return `${ recorded.kinds[Number(kind)] }:${ start }`;
}));

const differing = (start: (node: Node, file: SourceFile) => number): { label: string; text: string; got: string[]; want: string[] }[] =>
    triviaTexts().flatMap(({ label, text }, i) =>
    {
        const got = startsOf(text, start);
        const want = expected(recorded.starts[i] as string);
        return JSON.stringify(got) === JSON.stringify(want) ? [] : [{ label, text, got, want }];
    });

describe('node starts over the trivia matrix', () =>
{
    const texts = triviaTexts();

    it('has one recorded row per text', () =>
    {
        expect(recorded.starts).toHaveLength(texts.length);
    });

    it('finds every node start TypeScript 6 found', () =>
    {
        const wrong = differing(nodeStart).map(({ label, text, got, want }) => `${ label }: ${ JSON.stringify(text) } got ${ got.join(' ') } want ${ want.join(' ') }`);
        expect(wrong.slice(0, 5), `${ wrong.length } of ${ texts.length } texts differ`).toEqual([]);
    });

    // When this fails, TypeScript 7 finds TypeScript 6's starts itself: delete nodeStart, nodeText and isTriviaSpace
    // and use the node methods.
    it('still needs nodeStart: the node methods differ on U+1680, U+1685 and conflict markers', () =>
    {
        const own = differing((node, file) => node.getStart(file));
        expect(own.length).toBeGreaterThan(0);
        const unexplained = own.filter(({ text }) => !/[\u1680\u1685]|^(<{7}|={7}|>{7}|\|{7})/m.test(text));
        expect(unexplained.map(({ label }) => label)).toEqual([]);
    });
});
