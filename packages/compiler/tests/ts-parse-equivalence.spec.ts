// @vitest-environment node
/**
 * The compiler's TypeScript 7 parser, scanner, region facts and code walker against what the compiler did with
 * TypeScript 6.
 *
 * parse-corpus.json and scan-corpus.json hold expected values from TypeScript 6; fixtures/ts-parse/record.mjs
 * re-records them and checks them against another TypeScript 7 install with --check. walker-golden.json and
 * facts-golden.json were recorded once from the TypeScript 6 compiler before the switch. An expectation with a
 * divergence id holds the TypeScript 7 result; each fixture's `divergences` says what changed. A parse entry ends with
 * its parse-error starts, which parseErrorPositions must give.
 */
import { afterAll, describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { NodeFlags, ScriptKind, SyntaxKind } from 'typescript7/ast';
import { API, DiagnosticCategory } from 'typescript7/sync';

import { regionFacts, scanToken } from '../src/code-walker.ts';
import { hasParseError, parseErrorPositions, parseSource } from '../src/ts-parser.ts';
import { kindNamer, serializeTree, treeHash } from './fixtures/ts-parse/serialize.ts';

const fixture = <T>(name: string): T => JSON.parse(readFileSync(new URL(`./fixtures/ts-parse/${ name }`, import.meta.url), 'utf8')) as T;
const kindName = kindNamer(SyntaxKind);

/** At most a few failures in full, so a broad regression stays readable. */
const report = (failures: string[]): string => `${ failures.length } failing\n\n${ failures.slice(0, 3).join('\n\n') }`;

/** TypeScript 6's parse-error starts, or where a divergence moves them, TypeScript 7's beside them. */
type ErrorStarts = number[] | { seven: number[]; six: number[] | null };

interface ParseCorpus
{
    divergences: Record<string, string>;
    bases: [text: string, tsx: 0 | 1, origin: string, error: 0 | 1, tree: string, ...rest: unknown[]][];
    edits: [base: number, prefix: number, inserted: string, suffix: number, origin: string, error: 0 | 1, tree: string, ...rest: unknown[]][];
}

interface ScanCorpus
{
    kinds: string[];
    texts: [text: string, steps: [start: number, regex: 0 | 1, kind: number, end: number, ...divergence: unknown[]][], origin: string][];
}

interface FactsGolden
{
    entries: [region: string, offset: number, facts: [at: number, regex: 0 | 1][], ...divergence: unknown[]][];
}

describe('the TypeScript 7 parser against the TypeScript 6 baseline', () =>
{
    const corpus = fixture<ParseCorpus>('parse-corpus.json');
    const inputs = [
        ...corpus.bases.map((row) => ({ text: row[0], tsx: row[1], origin: row[2], error: row[3], tree: row[4], divergence: row[5], starts: row.at(-1) as ErrorStarts })),
        ...corpus.edits.map((row) =>
        {
            const [text, tsx] = corpus.bases[row[0]] ?? ['', 0];
            return { text: text.slice(0, row[1]) + row[2] + text.slice(text.length - row[3]), tsx, origin: row[4], error: row[5], tree: row[6], divergence: row[7], starts: row.at(-1) as ErrorStarts };
        })
    ];
    // A second server, asked directly: the facade answers a tree without errors without asking.
    const direct = new API({});
    afterAll(() => direct.close());

    it.each([
        ['recorded', 189],
        ['recorded-broken', 1256],
        ['recorded-paths', 55],
        ['targeted', 53],
        ['variant', 565]
    ])('parses the %s inputs to the expected trees and error flags', (origin, count) =>
    {
        const group = inputs.filter((input) => input.origin === origin);
        const failures: string[] = [];
        for (const { text, tsx, error, tree } of group)
        {
            const file = parseSource(text, tsx === 1 ? ScriptKind.TSX : ScriptKind.TS);
            const serialized = serializeTree(file, kindName, NodeFlags);
            const actualError = (file.flags & NodeFlags.ThisNodeOrAnySubNodesHasError) === 0 ? 0 : 1;
            if (actualError !== error || treeHash(serialized) !== tree)
            {
                failures.push(`${ JSON.stringify(text.slice(0, 200)) } (${ tsx === 1 ? 'tsx' : 'ts' }): error flag ${ actualError }, expected ${ error }\n${ serialized.split('\n').slice(0, 40).join('\n') }`);
            }
        }
        expect(group).toHaveLength(count);
        expect(failures.length, report(failures)).toBe(0);
    });

    it('reports the parse-error starts TypeScript 6 reported, unless a divergence moves them', () =>
    {
        const failures: string[] = [];
        let moved = 0;
        for (const { text, tsx, divergence, starts } of inputs)
        {
            const expected = Array.isArray(starts) ? starts : starts.seven;
            if (!Array.isArray(starts))
            {
                moved++;
                if (!['D3', 'D9', 'RE'].includes(divergence as string))
                {
                    failures.push(`${ JSON.stringify(text.slice(0, 80)) }: moved starts under ${ String(divergence) }`);
                }
            }
            const actual = parseErrorPositions(parseSource(text, tsx === 1 ? ScriptKind.TSX : ScriptKind.TS));
            if (JSON.stringify(actual) !== JSON.stringify(expected))
            {
                failures.push(`${ JSON.stringify(text.slice(0, 200)) }: ${ JSON.stringify(actual) }, expected ${ JSON.stringify(expected) }`);
            }
        }
        expect(inputs).toHaveLength(2118);
        expect(moved).toBe(14);
        expect(failures.length, report(failures)).toBe(0);
    });

    it('flags a parse error exactly when a direct diagnostics request reports one', () =>
    {
        const failures: string[] = [];
        let flagged = 0;
        for (const { text, tsx } of inputs)
        {
            const file = parseSource(text, tsx === 1 ? ScriptKind.TSX : ScriptKind.TS);
            const { diagnostics } = direct.transpileModule(file.text, { fileName: file.fileName, reportDiagnostics: true });
            const reported = (diagnostics ?? []).some((d) => d.category === DiagnosticCategory.Error && d.fileName === file.fileName);
            flagged += reported ? 1 : 0;
            if (hasParseError(file) !== reported)
            {
                failures.push(`${ JSON.stringify(text.slice(0, 200)) }: flag ${ hasParseError(file) }, the request ${ reported ? 'reports' : 'does not report' } an error`);
            }
        }
        expect(flagged).toBeGreaterThan(1000);
        expect(failures.length, report(failures)).toBe(0);
    });
});

describe('scanToken against the TypeScript 6 baseline', () =>
{
    const corpus = fixture<ScanCorpus>('scan-corpus.json');

    it('scans every recorded walker step and every targeted token to the expected kind and end', () =>
    {
        const failures: string[] = [];
        let steps = 0;
        for (const [text, list] of corpus.texts)
        {
            for (const [start, regex, kind, end] of list)
            {
                steps++;
                const { token, next } = scanToken(text, start, regex === 1);
                if (kindName(token) !== corpus.kinds[kind] || next !== end)
                {
                    failures.push(`${ JSON.stringify(text.slice(start, start + 24)) } at ${ start }${ regex === 1 ? ' as a regex' : '' }: ${ kindName(token) } to ${ next }, expected ${ corpus.kinds[kind] } to ${ end }`);
                }
            }
        }
        expect(steps).toBe(5423);
        expect(failures.length, report(failures)).toBe(0);
    });

    it('ends every token past its start, at every position of every text and around unusual characters', () =>
    {
        const odd = [0x85, 0xA0, 0x1680, 0x1685, 0x180E, 0x2000, 0x200B, 0x200C, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF, 0xD800, 0xDC00, 0x1F600, 0x10400];
        const characters = [...Array.from({ length: 128 }, (_, code) => code), ...odd].map((code) => String.fromCodePoint(code));
        const matrix = characters.flatMap((character) => ['', ' ', 'a', '1', ')', '\n', '#'].map((next) => character + next));
        const stalls: string[] = [];
        for (const text of [...corpus.texts.map(([text]) => text), ...matrix])
        {
            for (let start = 0; start < text.length; start++)
            {
                for (const regex of [false, true])
                {
                    if (scanToken(text, start, regex).next <= start)
                    {
                        stalls.push(`${ JSON.stringify(text.slice(start, start + 12)) } at ${ start }${ regex ? ' as a regex' : '' }`);
                    }
                }
            }
        }
        expect(stalls.length, report(stalls)).toBe(0);
    });
});

describe('regionFacts against the TypeScript 6 baseline', () =>
{
    it('reads the expected regex, markup and operator facts from every region, at offset 0 and past it', () =>
    {
        const golden = fixture<FactsGolden>('facts-golden.json');
        const failures: string[] = [];
        for (const [region, offset, expected] of golden.entries)
        {
            const actual = [...regionFacts(region, offset)].sort((a, b) => a[0] - b[0]).map(([at, value]) => [at, value ? 1 : 0]);
            if (JSON.stringify(actual) !== JSON.stringify(expected))
            {
                failures.push(`${ JSON.stringify(region) } at ${ offset }: ${ JSON.stringify(actual) }, expected ${ JSON.stringify(expected) }`);
            }
        }
        expect(golden.entries).toHaveLength(56);
        expect(failures.length, report(failures)).toBe(0);
    });

    it('reads a region with a lone surrogate in code as its ASCII twin', () =>
    {
        const region = (unit: string): string => `x${ unit }; if (a) {}\n/[}]/.test("}")`;
        const twin = [...regionFacts(region('q'), 0)];
        expect(twin).not.toEqual([]);
        expect([...regionFacts(region(String.fromCharCode(0xD800)), 0)]).toEqual(twin);
    });
});

describe('the code walker against the TypeScript 6 baseline', () =>
{
    it('walks every recorded and targeted text to the expected steps in both modes', () =>
    {
        // In its own process: a walker that stops advancing loops forever, and only the timeout ends it.
        const run = spawnSync(process.execPath, [fileURLToPath(new URL('./fixtures/ts-parse/walk.mjs', import.meta.url))], { encoding: 'utf8', timeout: 120_000 });
        expect(run.error?.message, 'the walker did not finish').toBeUndefined();
        expect(run.status, run.stderr).toBe(0);
        const result = JSON.parse(run.stdout) as { recorded: number; targeted: number; failures: string[] };
        expect([result.recorded, result.targeted]).toEqual([227, 87]);
        expect(result.failures.length, report(result.failures)).toBe(0);
    }, 150_000);
});
