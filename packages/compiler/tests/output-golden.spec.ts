// @vitest-environment node
//
// The compiler's output over a fixed corpus: every leg of every entry (lint, diagnostics, the four generateModule
// modes, unused imports, the projection) must keep the digest recorded in fixtures/output-golden/golden.json. A
// change that moves any digest is either a regression or a reviewed difference, recorded by re-running record.mjs.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { generateModule } from '../src/codegen.ts';
import { generateVirtualCode } from '../src/project.ts';
import { diagnoseModule, diagnoseUnusedImports } from '../src/diagnostics.ts';
import { lintSource } from '../src/lint.ts';
import { differingLegs, entryId, expandCorpus, goldenRow, type GoldenApi, type StoredCorpus } from './fixtures/output-golden/outputs.ts';

const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/output-golden/${ name }`, import.meta.url), 'utf8'));
const corpus = expandCorpus(fixture('corpus.json') as StoredCorpus);
const golden = fixture('golden.json') as string[];
const api = { generateModule, generateVirtualCode, diagnoseModule, diagnoseUnusedImports, lintSource } as unknown as GoldenApi;

describe('the compiler output golden', () =>
{
    it('has one recorded row per corpus entry', () =>
    {
        expect(golden).toHaveLength(corpus.length);
    });

    it('gives every corpus entry its recorded output on every leg', { timeout: 300_000 }, () =>
    {
        const differing = corpus.flatMap((entry, i) =>
        {
            const row = goldenRow(api, entry);
            return row === golden[i] ? [] : [`#${ i } ${ entryId(entry) }: ${ differingLegs(entry, row, golden[i] as string).join(', ') }`];
        });
        expect(differing.slice(0, 10), `${ differing.length } of ${ corpus.length } entries differ`).toEqual([]);
    });
});
