// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NodeFlags, ScriptKind, type SourceFile } from 'typescript7/ast';

// Each server's first request is the facade's own start-up request; the callers' texts follow it.
const state = vi.hoisted(() => ({
    servers: [] as { closed: boolean; released: number; sent: string[]; transpiled: [string, unknown][] }[],
    failConstruct: 0,
    failTexts: [] as string[],
    rangeTexts: [] as string[],
    failRelease: 0,
    diagnostics: [] as { fileName?: string; pos: number; category: number }[],
    dirty: [] as string[],
    dirtyFlag: 0,
    walkFails: false
}));

vi.mock('typescript7/sync', () => ({
    DiagnosticCategory: { Warning: 0, Error: 1, Suggestion: 2, Message: 3 },
    API: class
    {
        closed = false;
        released = 0;
        sent: string[] = [];
        transpiled: [string, unknown][] = [];

        constructor()
        {
            if (state.failConstruct > 0)
            {
                state.failConstruct--;
                throw new Error('spawn failed');
            }
            state.servers.push(this);
        }

        createSourceFile(name: string, text: string): { sourceFile: { text: string }; dispose: () => void }
        {
            const failing = state.failTexts.indexOf(text);
            if (failing !== -1)
            {
                state.failTexts.splice(failing, 1);
                throw new Error('pipe closed');
            }
            const ranging = state.rangeTexts.indexOf(text);
            if (ranging !== -1)
            {
                state.rangeTexts.splice(ranging, 1);
                throw new RangeError('Maximum call stack size exceeded');
            }
            this.sent.push(text);
            // What the facade reads besides the text, kept out of a parse's equality with { text }.
            const sourceFile = Object.defineProperties({ text }, {
                fileName: { value: name },
                flags: { value: state.dirty.includes(text) ? state.dirtyFlag : 0 },
                forEachChild: { value: (): undefined =>
                {
                    if (state.walkFails && text.startsWith('\n'.repeat(32)))
                    {
                        throw new Error('walk failed');
                    }
                    return undefined;
                } }
            });
            return {
                sourceFile,
                dispose: (): void =>
                {
                    if (state.failRelease > 0)
                    {
                        state.failRelease--;
                        throw new Error('release failed');
                    }
                    this.released++;
                }
            };
        }

        transpileModule(text: string, options: unknown): { diagnostics: typeof state.diagnostics }
        {
            const failing = state.failTexts.indexOf(text);
            if (failing !== -1)
            {
                state.failTexts.splice(failing, 1);
                throw new Error('pipe closed');
            }
            const ranging = state.rangeTexts.indexOf(text);
            if (ranging !== -1)
            {
                state.rangeTexts.splice(ranging, 1);
                throw new RangeError('Maximum call stack size exceeded');
            }
            this.transpiled.push([text, options]);
            return { diagnostics: state.diagnostics };
        }

        close(): void
        {
            this.closed = true;
        }
    }
}));

const load = async (): Promise<typeof import('../src/ts-parser.ts')> =>
{
    vi.resetModules();
    return import('../src/ts-parser.ts');
};

const thrown = (run: () => unknown): unknown =>
{
    try
    {
        run();
    }
    catch (error)
    {
        return error;
    }
    return undefined;
};

beforeEach(() =>
{
    state.servers.length = 0;
    state.failConstruct = 0;
    state.failTexts = [];
    state.rangeTexts = [];
    state.failRelease = 0;
    state.diagnostics = [];
    state.dirty = [];
    state.dirtyFlag = NodeFlags.ThisNodeOrAnySubNodesHasError;
    state.walkFails = false;
});

// The numeral check's probe parse sends the text after this run of line breaks.
const PROBE = '\n'.repeat(32);
const parses = (sent: string[] | undefined): string[] => (sent ?? []).filter((text) => !text.startsWith(PROBE));

describe('the parse server', () =>
{
    it('starts on the first parse, answers a start-up request, and serves every later parse', async () =>
    {
        const { parseSource } = await load();
        expect(state.servers).toHaveLength(0);
        parseSource('a', ScriptKind.TS);
        parseSource('b', ScriptKind.TSX);
        parseSource('a', ScriptKind.TS);
        expect(state.servers).toHaveLength(1);
        expect(state.servers[0]?.sent).toEqual(['', 'a', 'b']);
    });

    it('releases its copy of each parsed file once, and a cached text does not reach it again', async () =>
    {
        const { parseSource } = await load();
        parseSource('a', ScriptKind.TS);
        parseSource('a', ScriptKind.TS);
        parseSource('b', ScriptKind.TS);
        expect(state.servers[0]?.released).toBe(3);
    });

    it('fails every later parse when the server could not start, with the same cause and without starting it again', async () =>
    {
        const { parseSource, ParseServerError } = await load();
        state.failConstruct = 1;
        const first = thrown(() => parseSource('a', ScriptKind.TS));
        expect(first).toBeInstanceOf(ParseServerError);
        expect((first as Error).message).toMatch(/^AzerothJS could not parse with TypeScript \S+: spawn failed$/);
        expect(((first as Error).cause as Error).message).toBe('spawn failed');
        const later = thrown(() => parseSource('b', ScriptKind.TS));
        const last = thrown(() => parseSource('c', ScriptKind.TS));
        // A new error each time, so a host can attach it to the file that needed the parse.
        expect(later).toBeInstanceOf(ParseServerError);
        expect(later).not.toBe(first);
        expect(last).not.toBe(later);
        expect((later as Error).message).toBe((first as Error).message);
        expect((later as Error).cause).toBe((first as Error).cause);
        expect((last as Error).cause).toBe((first as Error).cause);
        expect(state.servers).toHaveLength(0);
    });

    it('treats a server that fails its start-up request as one that could not start, and closes it', async () =>
    {
        const { parseSource, ParseServerError } = await load();
        state.failTexts = [''];
        expect(thrown(() => parseSource('a', ScriptKind.TS))).toBeInstanceOf(ParseServerError);
        expect(thrown(() => parseSource('b', ScriptKind.TS))).toBeInstanceOf(ParseServerError);
        expect(state.servers).toHaveLength(1);
        expect(state.servers[0]?.closed).toBe(true);
    });

    it('replaces a server that started but failed on the caller\'s text, so one bad text does not stop the process', async () =>
    {
        const { parseSource, ParseServerError } = await load();
        state.failTexts = ['bad'];
        const failure = thrown(() => parseSource('bad', ScriptKind.TS));
        expect(failure).toBeInstanceOf(ParseServerError);
        expect(((failure as Error).cause as Error).message).toBe('pipe closed');
        expect(state.servers[0]?.closed).toBe(true);
        expect(parseSource('good', ScriptKind.TS)).toEqual({ text: 'good' });
        expect(state.servers).toHaveLength(2);
    });

    it('keeps a replacement that cannot start as a start-up failure', async () =>
    {
        const { parseSource, ParseServerError } = await load();
        parseSource('a', ScriptKind.TS);
        state.failTexts = ['b'];
        expect(thrown(() => parseSource('b', ScriptKind.TS))).toBeInstanceOf(ParseServerError);
        state.failConstruct = 1;
        expect(thrown(() => parseSource('c', ScriptKind.TS))).toBeInstanceOf(ParseServerError);
        expect(thrown(() => parseSource('d', ScriptKind.TS))).toBeInstanceOf(ParseServerError);
        expect(state.servers).toHaveLength(1);
    });

    it('lets a RangeError from the caller\'s stack through unchanged and starts over on the next parse', async () =>
    {
        const { parseSource } = await load();
        parseSource('a', ScriptKind.TS);
        state.rangeTexts = ['deep'];
        const error = thrown(() => parseSource('deep', ScriptKind.TS));
        expect(error).toBeInstanceOf(RangeError);
        expect(state.servers[0]?.closed).toBe(true);
        expect(parseSource('deep', ScriptKind.TS)).toEqual({ text: 'deep' });
        expect(state.servers).toHaveLength(2);
    });

    it('lets a RangeError during start-up through without keeping it as a start-up failure', async () =>
    {
        const { parseSource } = await load();
        state.rangeTexts = [''];
        expect(thrown(() => parseSource('a', ScriptKind.TS))).toBeInstanceOf(RangeError);
        expect(parseSource('a', ScriptKind.TS)).toEqual({ text: 'a' });
        expect(state.servers).toHaveLength(2);
        expect(state.servers[0]?.closed).toBe(true);
    });

    it('keeps the tree when releasing it fails, and replaces the server', async () =>
    {
        const { parseSource } = await load();
        parseSource('a', ScriptKind.TS);
        state.failRelease = 1;
        expect(parseSource('b', ScriptKind.TS)).toEqual({ text: 'b' });
        expect(state.servers[0]?.closed).toBe(true);
        parseSource('c', ScriptKind.TS);
        expect(state.servers).toHaveLength(2);
        expect(state.servers[1]?.released).toBe(2);
    });

    it('sends U+E000 for a lone surrogate and a space for a leading byte-order mark, nowhere else', async () =>
    {
        const { parseSource } = await load();
        const high = String.fromCharCode(0xD800);
        const low = String.fromCharCode(0xDC00);
        const bom = String.fromCharCode(0xFEFF);
        const pair = String.fromCodePoint(0x1F600);
        const standIn = String.fromCharCode(0xE000);
        parseSource(`a${ high }b${ low }c${ pair }${ low }${ high }`, ScriptKind.TS);
        parseSource(`${ bom }let a = '${ bom }';`, ScriptKind.TS);
        expect(state.servers[0]?.sent).toEqual(['', `a${ standIn }b${ standIn }c${ pair }${ standIn }${ standIn }`, ` let a = '${ bom }';`]);
    });

    it('sends the first private-use character the text holds neither raw nor as a \\u escape', async () =>
    {
        const { parseSource } = await load();
        const ch = (...codes: number[]): string => String.fromCharCode(...codes);
        parseSource(`${ ch(0xE000) }${ ch(0xD800) }`, ScriptKind.TS);
        parseSource(`'\\uE000'${ ch(0xD800) }`, ScriptKind.TS);
        parseSource(`'\\u{0e000}'${ ch(0xD800) }`, ScriptKind.TS);
        parseSource(`${ ch(0xE000, 0xE001) }'\\ue002'${ ch(0xDC00) }`, ScriptKind.TS);
        expect(parses(state.servers[0]?.sent).slice(1)).toEqual([
            ch(0xE000, 0xE001),
            `'\\uE000'${ ch(0xE001) }`,
            `'\\u{0e000}'${ ch(0xE001) }`,
            `${ ch(0xE000, 0xE001) }'\\ue002'${ ch(0xE003) }`
        ]);
    });

    it('refuses a text with a lone surrogate that holds every private-use character, without a request', async () =>
    {
        const { parseSource, ParseServerError } = await load();
        const all = Array.from({ length: 0xF900 - 0xE000 }, (_, i) => String.fromCharCode(0xE000 + i)).join('');
        const error = thrown(() => parseSource(`${ all }${ String.fromCharCode(0xD800) }`, ScriptKind.TS));
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(ParseServerError);
        expect(state.servers).toHaveLength(0);
    });

    it('keeps every surrogate pair at the range boundaries and replaces each lone surrogate', async () =>
    {
        const { parseSource } = await load();
        const ch = (...codes: number[]): string => String.fromCharCode(...codes);
        parseSource(ch(0xD800, 0xDC00, 0xDBFF, 0xDFFF, 0xD801, 0xDC00, 0xD800, 0xDFFF, 0xDFFF, 0xDC00, 0xDC00, 0xDBFF), ScriptKind.TS);
        expect(state.servers[0]?.sent[1]).toBe(ch(0xD800, 0xDC00, 0xDBFF, 0xDFFF, 0xD801, 0xDC00, 0xD800, 0xDFFF, 0xE000, 0xE000, 0xE000, 0xE000));
    });

    it('takes a caller error in the text for what it is, not for a server failure', async () =>
    {
        const { parseSource, ParseServerError } = await load();
        parseSource('a', ScriptKind.TS);
        const error = thrown(() => parseSource(undefined as unknown as string, ScriptKind.TS));
        expect(error).toBeInstanceOf(TypeError);
        expect(error).not.toBeInstanceOf(ParseServerError);
        expect(state.servers).toHaveLength(1);
        expect(state.servers[0]?.closed).toBe(false);
    });

    it('lets only its own error through rethrowParseServerError', async () =>
    {
        const { ParseServerError, rethrowParseServerError } = await load();
        const own = new ParseServerError(new Error('gone'));
        expect(() => rethrowParseServerError(own)).toThrow(own);
        expect(() => rethrowParseServerError(new Error('other'))).not.toThrow();
        expect(() => rethrowParseServerError('text')).not.toThrow();
    });
});

describe('the numeral probe', () =>
{
    it('sends a text with a numeral at risk after 32 line breaks first, then the text itself', async () =>
    {
        const { parseSource } = await load();
        parseSource('1e5;', ScriptKind.TS);
        expect(state.servers[0]?.sent).toEqual(['', `${ PROBE }1e5;`, '1e5;']);
        expect(state.servers[0]?.released).toBe(3);
    });

    it('replaces a server that fails the probe, as for a parse', async () =>
    {
        const { parseSource, ParseServerError } = await load();
        state.failTexts = [`${ PROBE }1e5;`];
        expect(thrown(() => parseSource('1e5;', ScriptKind.TS))).toBeInstanceOf(ParseServerError);
        expect(state.servers[0]?.closed).toBe(true);
        expect(parseSource('1e5;', ScriptKind.TS)).toEqual({ text: '1e5;' });
        expect(state.servers).toHaveLength(2);
    });

    it('keeps parsing when releasing the probe fails, on a new server', async () =>
    {
        const { parseSource } = await load();
        parseSource('a', ScriptKind.TS);
        state.failRelease = 1;
        expect(parseSource('1e5;', ScriptKind.TS)).toEqual({ text: '1e5;' });
        expect(state.servers[0]?.closed).toBe(true);
        expect(state.servers).toHaveLength(2);
    });

    it('releases the probe when reading it fails', async () =>
    {
        const { parseSource } = await load();
        parseSource('a', ScriptKind.TS);
        state.walkFails = true;
        expect((thrown(() => parseSource('1e5;', ScriptKind.TS)) as Error).message).toBe('walk failed');
        expect(state.servers[0]?.released).toBe(3);
        expect(state.servers[0]?.closed).toBe(false);
    });
});

describe('the error-position request', () =>
{
    it('answers a tree without errors without a request', async () =>
    {
        const { parseErrorPositions, parseSource } = await load();
        const file = parseSource('let a = 1;', ScriptKind.TS);
        expect(parseErrorPositions(file)).toEqual([]);
        expect(state.servers[0]?.transpiled).toEqual([]);
    });

    it('asks for the diagnostics of the text the server parsed and keeps the sorted, distinct starts of its errors', async () =>
    {
        const { parseErrorPositions, parseSource } = await load();
        state.dirty = ['let a = ;'];
        const file = parseSource('let a = ;', ScriptKind.TS);
        state.diagnostics = [
            { fileName: '/azeroth-slice.ts', pos: 9, category: 1 },
            { fileName: '/azeroth-slice.ts', pos: 3, category: 1 },
            { fileName: '/azeroth-slice.ts', pos: 9, category: 1 },
            { fileName: '/azeroth-slice.ts', pos: 5, category: 0 },
            { fileName: '/azeroth-slice.ts', pos: 6, category: 2 },
            { pos: 1, category: 1 },
            { fileName: '/lib.d.ts', pos: 2, category: 1 },
            { fileName: '/azeroth-slice.ts', pos: -1, category: 1 }
        ];
        expect(parseErrorPositions(file)).toEqual([3, 9]);
        expect(state.servers).toHaveLength(1);
        expect(state.servers[0]?.transpiled).toEqual([['let a = ;', { fileName: '/azeroth-slice.ts', reportDiagnostics: true }]]);
    });

    it('replaces a server that fails the request, as for a parse', async () =>
    {
        const { parseErrorPositions, parseSource, ParseServerError } = await load();
        state.dirty = ['let a = ;'];
        const file = parseSource('let a = ;', ScriptKind.TS);
        state.failTexts = ['let a = ;'];
        const failure = thrown(() => parseErrorPositions(file));
        expect(failure).toBeInstanceOf(ParseServerError);
        expect(((failure as Error).cause as Error).message).toBe('pipe closed');
        expect(state.servers[0]?.closed).toBe(true);
        expect(parseSource('good', ScriptKind.TS)).toEqual({ text: 'good' });
        expect(state.servers).toHaveLength(2);
    });

    it('lets a RangeError from the request through unchanged and starts over on the next one', async () =>
    {
        const { parseErrorPositions, parseSource } = await load();
        state.dirty = ['let a = ;'];
        const file = parseSource('let a = ;', ScriptKind.TS);
        state.rangeTexts = ['let a = ;'];
        expect(thrown(() => parseErrorPositions(file))).toBeInstanceOf(RangeError);
        expect(state.servers[0]?.closed).toBe(true);
        expect(parseErrorPositions(file)).toEqual([]);
        expect(state.servers).toHaveLength(2);
    });

    it('fails after a start-up failure with the same cause, without starting the server again', async () =>
    {
        const { parseErrorPositions, parseSource, ParseServerError } = await load();
        state.dirty = ['let a = ;'];
        const file = parseSource('let a = ;', ScriptKind.TS);
        state.failTexts = ['let a = ;'];
        expect(thrown(() => parseErrorPositions(file))).toBeInstanceOf(ParseServerError);
        state.failConstruct = 1;
        const first = thrown(() => parseErrorPositions(file));
        const later = thrown(() => parseErrorPositions(file));
        expect(first).toBeInstanceOf(ParseServerError);
        expect(((first as Error).cause as Error).message).toBe('spawn failed');
        expect(later).toBeInstanceOf(ParseServerError);
        expect((later as Error).cause).toBe((first as Error).cause);
        expect(state.servers).toHaveLength(1);
    });

    it('takes only a file that parseSource returned, and refuses anything else before a request', async () =>
    {
        const { parseErrorPositions, ParseServerError } = await load();
        const forged = { text: 'let a = ;', fileName: '/azeroth-slice.ts', flags: NodeFlags.ThisNodeOrAnySubNodesHasError } as unknown as SourceFile;
        const error = thrown(() => parseErrorPositions(forged));
        expect(error).toBeInstanceOf(TypeError);
        expect(error).not.toBeInstanceOf(ParseServerError);
        expect(state.servers).toHaveLength(0);
    });
});
