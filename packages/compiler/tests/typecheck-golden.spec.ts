// @vitest-environment node
//
// What the type check reports over a fixed corpus: every finding's code, start, end and message must equal
// fixtures/typecheck-golden/golden.json, the TypeScript 6 engine's answers every consumer ran before the check moved to
// TypeScript 7, unless relabels.json lists the entry with the TypeScript 7 row and the kind of its difference
// (relabels.ts). The corpus holds the calls the specs make, the tracked components with a planted error each, crafted
// cases for every difference class the move was measured on, and canaries.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseModule } from '../src/parser.ts';
import { typeCheckModuleTS } from '../src/typecheck-ts.ts';
import { goldenRow, type Finding, type StoredEntry } from './fixtures/typecheck-golden/findings.ts';
import { KINDS, type Relabel } from './fixtures/typecheck-golden/relabels.ts';

const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/typecheck-golden/${ name }`, import.meta.url), 'utf8'));
const corpus = fixture('corpus.json') as StoredEntry[];
const golden = fixture('golden.json') as { typescript: string; rows: Record<string, Finding[]> };
const relabels = fixture('relabels.json') as Relabel[];
const relabeled = new Map(relabels.map((relabel) => [relabel.id, relabel]));
const root = fileURLToPath(new URL('../../../', import.meta.url));
const runnable = corpus.filter((entry) => entry.platform === undefined || entry.platform === process.platform);

// The only entries whose check passes on one TypeScript and fails on the other, besides the kinds that say so.
const OUTCOMES = [
    'probe:resolve-d-azeroth',
    'relation:typing-template-empty-or-prop',
    'attribute:union-order-prop-dropped-failure',
    'attribute:union-order-handler-argument',
    'attribute:union-order-prop-other-failure',
    'attribute:branded-primitive-for-array',
    'attribute:object-typed-for-six',
    'attribute:array-in-array-for-set',
    'attribute:generic-call-nested-literal',
    'attribute:generic-call-nullable-union',
    'attribute:like-members-of-a-value',
    'attribute:export-default-in-body',
    'attribute:template-empty-and-prop',
    'attribute:alias-of-nullable-for-six',
    'attribute:subclass-without-members-for-six',
    'relation:case-label-alias-of-nullable-attribute',
    'relation:case-label-nullish-attribute',
    'attribute:computed-key-for-record-of-unions',
    'attribute:long-type-one-elided-member-apart',
    'attribute:conditional-spread-element-six-missing',
    'relation:readonly-as-mutable-argument-attribute',
    'attribute:object-typed-for-two',
    'attribute:class-for-typeof-other',
    'attribute:interface-without-members-for-six',
    'spec:55'
];

describe('the type-check golden', () =>
{
    it('holds one TypeScript 6 row for each entry, and each entry a component', () =>
    {
        expect(golden.typescript).toMatch(/^6\./);
        expect(Object.keys(golden.rows)).toEqual(corpus.map((entry) => entry.id));
        expect(new Set(corpus.map((entry) => entry.id)).size).toBe(corpus.length);
        const vacuous = runnable.filter((entry) => golden.rows[entry.id]!.length === 0 && !parseModule(entry.source).items.some((item) => item.kind === 'component'));
        expect(vacuous.map((entry) => entry.id)).toEqual([]);
    });

    it('runs from the repository root, where virtual ids resolve', () =>
    {
        expect(process.cwd().replace(/\\/g, '/').replace(/\/$/, '').toLowerCase()).toBe(root.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase());
    });

    it('keeps platform-only entries to the path spellings only one platform has', () =>
    {
        expect(corpus.filter((entry) => entry.platform !== undefined).map((entry) => entry.id)).toEqual(['probe:path-backslash', 'probe:path-lower-drive']);
    });

    it('holds canaries that report only when lib.dom and the installed azerothjs types are read', () =>
    {
        for (const id of ['canary:lib-dom-event', 'canary:azerothjs-for-key', 'canary:azerothjs-show-when'])
        {
            expect(golden.rows[id], id).toHaveLength(1);
        }
    });

    it('relabels an entry once, only as its kind says, and with a reason where the kind gives none or the outcome changes', () =>
    {
        expect(relabeled.size).toBe(relabels.length);
        const wrong = relabels.filter(({ id, kind, reason, row }) =>
        {
            const before = golden.rows[id];
            return before === undefined || JSON.stringify(before) === JSON.stringify(row) || !KINDS[kind](before, row)
                || ((['reviewed', 'place', 'enforced', 'compiler'].includes(kind) || (before.length === 0) !== (row.length === 0)) && !reason);
        });
        expect(wrong.map(({ id, kind }) => `${ id } ${ kind }`)).toEqual([]);
        expect(relabels.filter(({ kind }) => kind === 'outcome').map(({ id }) => id)).toEqual(OUTCOMES);
    });

    const A: Finding = ['azeroth/prop-type', 10, 14, "Component prop type mismatch: Type 'A' does not satisfy the expected type 'B'. Property 'b' is missing in type 'A' but required in type 'B'."];
    const tail: Finding = ['azeroth/prop-type', 10, 14, "Component prop type mismatch: Property 'b' is missing in type 'A' but required in type 'B'."];
    const unknown: Finding = ['azeroth/prop-type', 12, 13, "Component prop type mismatch: Object literal may only specify known properties, and 'z' does not exist in type 'B'."];
    const ref: Finding = ['azeroth/ref-type', 10, 14, "Element ref must be a callback or a createRef box: Type 'A' does not satisfy the expected type 'AzerothRef<\"p\", \"html\">'."];
    const overloaded: Finding = ['azeroth/prop-type', 10, 14, 'Component prop type mismatch: No overload matches this call. The last overload gave the following error.'];
    const syntax: Finding = ['azeroth/syntax', 10, 14, "Syntax error: ',' expected."];
    const moved = (finding: Finding, by: number): Finding => [finding[0], finding[1] + by, finding[2] + by, finding[3]];
    const longer = (finding: Finding): Finding => [finding[0], finding[1], finding[2] + 1, finding[3]];
    const saying = (message: string): Finding => ['azeroth/prop-type', 10, 14, `Component prop type mismatch: ${ message }`];

    it.each<[Relabel['kind'], [Finding[], Finding[]][], [Finding[], Finding[]][]]>([
        ['message', [[[A], [tail]]], [
            [[A], []],
            [[A], [moved(tail, 1)]],
            [[A], [longer(tail)]],
            [[tail], [A]],
            [[A], [saying("Property 'c' is missing in type 'A' but required in type 'B'.")]],
            // The last words cut inside one, the first sentence alone, and another run of spaces in a literal.
            [[A], [saying("roperty 'b' is missing in type 'A' but required in type 'B'.")]],
            [[A], [saying("Type 'A' does not satisfy the expected type 'B'.")]],
            [[saying('Type \'"a  b"\' is not assignable to type \'C\'.')], [saying('Type \'"a b"\' is not assignable to type \'C\'.')]]
        ]],
        ['reviewed', [[[A], [saying('other')]]], [[[A], []], [[A], [moved(A, 1)]], [[A], [longer(A)]], [[A], [ref]]]],
        ['place', [[[A], [moved(A, 1)]]], [[[A], [A]], [[A], []], [[], []], [[A], [moved(ref, 1)]]]],
        ['once', [[[A, tail], [tail]]], [[[A], []], [[A], [tail]], [[A, moved(A, 5)], [tail]], [[A, tail], [unknown]], [[A, tail], [saying('other')]]]],
        ['property', [[[ref], [unknown]]], [[[ref], []], [[A], [unknown]], [[ref], [moved(unknown, 9)]], [[ref], [tail]]]],
        ['enforced', [[[], [unknown]], [[A], [A, unknown]]], [
            [[A], [unknown]],
            [[], [A]],
            [[unknown], []],
            [[A], [tail]],
            [[A, moved(A, 40)], [A, unknown, moved(unknown, 9)]],
            [[], [['azeroth/handler-type', ...unknown.slice(1)] as Finding]]
        ]],
        ['syntax', [[[syntax], []], [[], [syntax]]], [[[A], []], [[syntax, A], [syntax]], [[syntax], [syntax, A]]]],
        ['overload', [[[overloaded], [moved(overloaded, 1)]], [[], [overloaded]]], [[[overloaded], []], [[A], [overloaded]]]],
        ['compiler', [[[A], [moved(ref, 1)]], [[], [A]], [[A], [A, unknown]]], [[[A], []], [[A, moved(A, 9)], [A]], [[], []]]]
    ])('admits and refuses planted %s pairs', (kind, admitted, refused) =>
    {
        expect(admitted.map(([before, after]) => KINDS[kind](before, after))).toEqual(admitted.map(() => true));
        expect(refused.map(([before, after]) => KINDS[kind](before, after))).toEqual(refused.map(() => false));
    });

    it.each(runnable.map((entry) => [entry.id, entry] as const))('%s', (id, entry) =>
    {
        expect(goldenRow(typeCheckModuleTS, entry, root)).toEqual(relabeled.get(id)?.row ?? golden.rows[id]);
    });
});
