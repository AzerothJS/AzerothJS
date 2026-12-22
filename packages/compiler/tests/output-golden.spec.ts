// @vitest-environment node
//
// The compiler's output over a fixed corpus: every leg of every entry (lint, diagnostics, the four generateModule
// modes, unused imports, the projection) must keep the digest recorded in fixtures/output-golden/golden.json, which
// holds the output from before the compiler read its code slices with TypeScript 7, and the new row where a later change
// meant to move one. relabels.json lists the reviewed entries whose output the TypeScript 7 change moved, each with its
// divergence class, the reason and both rows.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { generateModule } from '../src/codegen.ts';
import { generateVirtualCode } from '../src/project.ts';
import { diagnoseModule, diagnoseUnusedImports } from '../src/diagnostics.ts';
import { lintSource } from '../src/lint.ts';
import { NUMERAL_RISK } from '../src/ts-parser.ts';
import { differingLegs, entryId, expandCorpus, goldenRow, type GoldenApi, type StoredCorpus } from './fixtures/output-golden/outputs.ts';

interface Relabel
{
    id: string;
    divergence: string;
    reason: string;
    before: string;
    after: string;
}

// Divergences accepted only on malformed or JSDoc-only input; holes, heritage names, the Ogham characters, lone
// surrogates and a byte-order mark must keep their output.
const RELABELABLE: ReadonlySet<string> = new Set(['D3', 'D8', 'D9', 'D10', 'D11', 'D12', 'D13', 'D14', 'D15']);

// An entry holding one of these keeps its output whatever else it holds: U+1680, U+1685, U+FEFF raw or escaped, a lone
// surrogate, or (anywhere in it, by the facade's own check) a numeral the server's encoder might not carry.
const KEPT_CHARACTERS = /[\u1680\u1685\ufeff]|\\u\{?0*[fF][eE][fF][fF]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const neverRelabeled = (text: string): boolean => KEPT_CHARACTERS.test(text) || NUMERAL_RISK.test(text);

const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/output-golden/${ name }`, import.meta.url), 'utf8'));
const corpus = expandCorpus(fixture('corpus.json') as StoredCorpus);
const golden = fixture('golden.json') as string[];
const relabels = new Map((fixture('relabels.json') as Relabel[]).map((r) => [r.id, r]));
const api = { generateModule, generateVirtualCode, diagnoseModule, diagnoseUnusedImports, lintSource } as unknown as GoldenApi;

describe('the compiler output golden', () =>
{
    it('has one recorded row per corpus entry', () =>
    {
        expect(golden).toHaveLength(corpus.length);
    });

    it('relabels only corpus entries of a reviewed divergence class, each with a reason and a changed row', () =>
    {
        const byId = new Map(corpus.map((entry) => [entryId(entry), entry]));
        for (const relabel of relabels.values())
        {
            const entry = byId.get(relabel.id);
            expect(typeof entry, relabel.id).toBe('string');
            expect(RELABELABLE.has(relabel.divergence), `${ relabel.id } ${ relabel.divergence }`).toBe(true);
            expect(neverRelabeled(entry as string), `${ relabel.id } holds a character whose output must not change`).toBe(false);
            if (relabel.divergence === 'D9')
            {
                expect(/[\u2028\u2029]/.test(entry as string), `${ relabel.id } holds no line separator`).toBe(true);
            }
            expect(relabel.reason, relabel.id).not.toBe('');
            expect(relabel.after, relabel.id).not.toBe(relabel.before);
        }
    });

    it('refuses a relabel for an entry with a character or numeral whose output must not change', () =>
    {
        const ch = (code: number): string => String.fromCharCode(code);
        for (const text of [ch(0x1680), ch(0x1685), ch(0xFEFF), ch(0xD800), ch(0xDFFF), "'\\uFEFF'", "'\\u{0feff}'", '{ 6e4 }', '= .5;', '(0xFF)', '= 1.e6',
            '9999999999999999 > n;', 'typeof.5e20', 'x; 1e9 > 1;', '1_e5', '= 0.5;'])
        {
            expect(neverRelabeled(text), JSON.stringify(text)).toBe(true);
        }
        for (const text of ["'\\UFEFF'", '{ 600 }', '= 1_000;', ch(0xD83D) + ch(0xDE00), ch(0x2028)])
        {
            expect(neverRelabeled(text), JSON.stringify(text)).toBe(false);
        }
    });

    it('gives every corpus entry its recorded output on every leg, or its reviewed relabel', { timeout: 300_000 }, () =>
    {
        const differing = corpus.flatMap((entry, i) =>
        {
            const id = entryId(entry);
            const row = goldenRow(api, entry);
            const relabel = relabels.get(id);
            if (relabel !== undefined)
            {
                return relabel.before === golden[i] && relabel.after === row ? [] : [`#${ i } ${ id } (relabeled ${ relabel.divergence }): ${ differingLegs(entry, row, relabel.after).join(', ') }`];
            }
            return row === golden[i] ? [] : [`#${ i } ${ id }: ${ differingLegs(entry, row, golden[i] as string).join(', ') }`];
        });
        expect(differing.slice(0, 10), `${ differing.length } of ${ corpus.length } entries differ`).toEqual([]);
    });
});
