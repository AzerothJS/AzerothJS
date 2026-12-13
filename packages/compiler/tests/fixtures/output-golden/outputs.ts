// The output golden: what each compiler entry point gives for one corpus entry, as a digest per leg. Shared by
// output-golden.spec.ts and record.mjs, so the committed digests and the checked ones come from the same code.
import { createHash } from 'node:crypto';

interface Segment
{
    sourceStart: number;
    sourceEnd: number;
    generatedStart: number;
    generatedEnd: number;
    kind: string;
}

export interface GoldenApi
{
    generateModule: (source: string, file: string, options?: { ssr?: boolean; dev?: boolean }) => { code: string; map: unknown };
    generateVirtualCode: (source: string) => { code: string; mapping: { segmentAt(offset: number): Segment | null } };
    diagnoseModule: (source: string) => unknown;
    diagnoseUnusedImports: (source: string, compiledJs: string) => unknown;
    lintSource: (source: string) => unknown;
}

/** A replayed call of one entry point with its own arguments. */
export interface Replay
{
    fn: keyof GoldenApi;
    args: unknown[];
}

/** The corpus as stored: a base by index, one edit of a base `[base, at, removed, inserted]`, or a replay. */
export interface StoredCorpus
{
    bases: string[];
    entries: (number | [number, number, number, string] | Replay)[];
}

export const LEGS = ['lint', 'diag', 'gen', 'genClient', 'genDev', 'genClientDev', 'unused', 'virt'] as const;
const ABSENT = '--------';

export function expandCorpus(stored: StoredCorpus): (string | Replay)[]
{
    return stored.entries.map((entry) =>
    {
        if (typeof entry === 'number')
        {
            return stored.bases[entry] as string;
        }
        if (Array.isArray(entry))
        {
            const [base, at, removed, inserted] = entry;
            const text = stored.bases[base] as string;
            return text.slice(0, at) + inserted + text.slice(at + removed);
        }
        return entry;
    });
}

/** An entry's id: the digest of its source, or of a replay's call `{ fn, args }`. */
export function entryId(entry: string | Replay): string
{
    return createHash('sha256').update(typeof entry === 'string' ? entry : JSON.stringify(entry)).digest('hex').slice(0, 12);
}

const digest = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 8);

/** The failure of a call, as an output; a server failure is not an output and is thrown on. */
function failure(error: unknown): string
{
    const e = error as { name?: string; constructor?: { name?: string }; message?: unknown; offset?: unknown } | undefined;
    if (e?.name === 'ParseServerError')
    {
        throw error;
    }
    return `throw ${ e?.constructor?.name ?? typeof error } ${ JSON.stringify(String(e?.message ?? error)) }${ typeof e?.offset === 'number' ? ` @${ e.offset }` : '' }`;
}

function attempt<T>(run: () => T): { ok: true; value: T } | { ok: false; text: string }
{
    try
    {
        return { ok: true, value: run() };
    }
    catch (error)
    {
        return { ok: false, text: failure(error) };
    }
}

const compiled = (result: { ok: true; value: { code: string; map: unknown } } | { ok: false; text: string }): string =>
    (result.ok ? `${ result.value.code }\n//# map ${ JSON.stringify(result.value.map) }` : result.text);

function segmentsOf(mapping: { segmentAt(offset: number): Segment | null }, length: number): unknown[]
{
    const list: unknown[] = [];
    let last: Segment | null = null;
    for (let g = 0; g <= length;)
    {
        const segment = mapping.segmentAt(g);
        if (segment !== null && segment !== last)
        {
            list.push([segment.sourceStart, segment.sourceEnd, segment.generatedStart, segment.generatedEnd, segment.kind]);
            last = segment;
            g = Math.max(g + 1, segment.generatedEnd);
        }
        else
        {
            g++;
        }
    }
    return list;
}

/** One digest per leg, concatenated in LEGS order; a replay fills the first slot. */
export function goldenRow(api: GoldenApi, entry: string | Replay): string
{
    if (typeof entry !== 'string')
    {
        const call = api[entry.fn] as (...args: unknown[]) => unknown;
        const r = attempt(() => call(...entry.args.map((a) => (a === null ? undefined : a))));
        const text = r.ok ? (entry.fn === 'generateVirtualCode' ? (r.value as { code: string }).code : JSON.stringify(r.value)) : r.text;
        return digest(text) + ABSENT.repeat(LEGS.length - 1);
    }
    const source = entry;
    const lint = attempt(() => JSON.stringify(api.lintSource(source)));
    const diag = attempt(() => JSON.stringify(api.diagnoseModule(source)));
    const gen = attempt(() => api.generateModule(source, 'corpus.azeroth'));
    const genClient = attempt(() => api.generateModule(source, 'corpus.azeroth', { ssr: false }));
    const genDev = attempt(() => api.generateModule(source, 'corpus.azeroth', { dev: true }));
    const genClientDev = attempt(() => api.generateModule(source, 'corpus.azeroth', { ssr: false, dev: true }));
    const unused = gen.ok ? attempt(() => JSON.stringify(api.diagnoseUnusedImports(source, gen.value.code))) : null;
    const virt = attempt(() =>
    {
        const v = api.generateVirtualCode(source);
        return `${ v.code }\n//# segments ${ JSON.stringify(segmentsOf(v.mapping, v.code.length)) }`;
    });
    const text = (r: { ok: true; value: string } | { ok: false; text: string }): string => (r.ok ? r.value : r.text);
    return [
        digest(text(lint)), digest(text(diag)), digest(compiled(gen)), digest(compiled(genClient)), digest(compiled(genDev)),
        digest(compiled(genClientDev)), unused === null ? ABSENT : digest(text(unused)), digest(text(virt))
    ].join('');
}

/** What differs between two rows of an entry: its legs, or a replay's call. */
export function differingLegs(entry: string | Replay, a: string, b: string): string[]
{
    if (typeof entry !== 'string')
    {
        return a === b ? [] : [`replay ${ entry.fn }`];
    }
    return LEGS.filter((_leg, i) => a.slice(i * 8, i * 8 + 8) !== b.slice(i * 8, i * 8 + 8));
}
