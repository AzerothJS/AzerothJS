// @vitest-environment node
//
// What the type check reports over a fixed corpus: every finding's code, start, end and message must equal
// fixtures/typecheck-golden/golden.json, recorded from the TypeScript 6 engine every consumer ran before the check
// moved to TypeScript 7. The corpus holds the calls the specs make, the tracked components with a planted error
// each, crafted cases for every difference class the move was measured on, and canaries.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { goldenRow, type Finding, type StoredEntry } from './fixtures/typecheck-golden/findings.ts';

type Check = typeof import('../src/typecheck-ts.ts').typeCheckModuleTS;

const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/typecheck-golden/${ name }`, import.meta.url), 'utf8'));
const corpus = fixture('corpus.json') as StoredEntry[];
const golden = fixture('golden.json') as { typescript: string; rows: Record<string, Finding[]> };
const root = fileURLToPath(new URL('../../../', import.meta.url));
const runnable = corpus.filter((entry) => entry.platform === undefined || entry.platform === process.platform);

let check: Check;

beforeAll(async () =>
{
    // The TypeScript 6 engine, as every consumer ran it; the repository's own TypeScript 7.0 path is off.
    vi.stubEnv('AZEROTH_NATIVE_TS', '0');
    vi.resetModules();
    ({ typeCheckModuleTS: check } = await import('../src/typecheck-ts.ts'));
    const { loadNativeTs } = await import('../src/native-ts.ts');
    expect(loadNativeTs()).toBeNull();
});

afterAll(() =>
{
    vi.unstubAllEnvs();
});

describe('the type-check golden', () =>
{
    it('was recorded on TypeScript 6, with one row per corpus entry, in order', () =>
    {
        expect(golden.typescript).toMatch(/^6\./);
        expect(Object.keys(golden.rows)).toEqual(corpus.map((entry) => entry.id));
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

    it.each(runnable.map((entry) => [entry.id, entry] as const))('%s', (id, entry) =>
    {
        expect(goldenRow(check, entry, root)).toEqual(golden.rows[id]);
    });
});
