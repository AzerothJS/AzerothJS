// @vitest-environment node
/**
 * After one TypeScript server failure a type checker answers exactly as a clean one: the failure is thrown once, and
 * nothing the failed request saw stays behind. The mocked servers answer for real and refuse one request: a dependency's
 * projection, which runs inside a filesystem callback of the type-check server, or a request of the type-check server
 * itself. A type-check server that cannot start fails every later check without starting again.
 */
import { describe, it, expect, vi, onTestFinished } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ScriptKind } from 'typescript7/ast';

const state = vi.hoisted(() => ({
    armed: false, refuseCheck: '', refuseSkip: 0, refuseStart: false, staysDead: false, checkServers: 0, releases: 0, requests: [] as string[],
    servers: [] as { close(): void }[]
}));

vi.mock('typescript7/sync', async (importOriginal) =>
{
    const real = await importOriginal<typeof import('typescript7/sync')>();
    return {
        ...real,
        // Every member of the real API, but a type-check server can refuse to start or refuse one request.
        API: class
        {
            constructor(options: ConstructorParameters<typeof real.API>[0])
            {
                const checks = options !== undefined && 'fs' in options && options.fs !== undefined;
                if (checks)
                {
                    state.checkServers++;
                    if (state.refuseStart)
                    {
                        throw new Error('spawn failed');
                    }
                }
                const api = new real.API(options);
                // A server the code under test closed is not closed again: a second close releases what the first
                // could not, through the connection the first closed.
                let closed = false;
                const close = (): void =>
                {
                    closed = true;
                    api.close();
                };
                state.servers.push({ close: () => (closed ? undefined : close()) });
                if (checks)
                {
                    const client = (api as unknown as { client: { apiRequest(method: string, params: unknown): unknown } }).client;
                    const send = client.apiRequest.bind(client);
                    // With staysDead, a refused request leaves the server dead: every later request to it fails too.
                    let dead = false;
                    client.apiRequest = (method: string, params: unknown): unknown =>
                    {
                        state.requests.push(method);
                        if (method === 'release')
                        {
                            state.releases++;
                        }
                        if (dead)
                        {
                            throw new Error('server gone');
                        }
                        // The request named fails once, after as many of its kind as refuseSkip says.
                        if (method === state.refuseCheck && state.refuseSkip-- === 0)
                        {
                            state.refuseCheck = '';
                            dead = state.staysDead;
                            throw new Error('server gone');
                        }
                        return send(method, params);
                    };
                }
                const createSourceFile = (...args: Parameters<typeof api.createSourceFile>): ReturnType<typeof api.createSourceFile> =>
                {
                    if (state.armed && args[1].includes('refusedOnce'))
                    {
                        state.armed = false;
                        throw new Error('server gone');
                    }
                    return api.createSourceFile(...args);
                };
                return new Proxy(api, { get: (target, key) => (key === 'createSourceFile' ? createSourceFile : key === 'close' ? close : Reflect.get(target, key)) });
            }
        }
    };
});

// The hole's slash after a comparison makes the projection ask the parser; the marker names the refused request.
const CHILD = `export component Child(props: { s: string; refusedOnce: number })
{
    <p>{ props.refusedOnce > /x/.test(props.s) ? 'a' : 'b' }</p>
}`;

// A wrong prop type: s is a string.
const PARENT = `import { Child } from './child.azeroth';
export component Parent
{
    <Child s={42} refusedOnce={1} />
}`;

// Two modules with one wrong handler each, for checkers sharing one server.
const DEAD_A = 'component A {\n    state count = 0;\n    <button onClick={count}>x</button>\n}';
const DEAD_B = 'component B {\n    state count = 0;\n    <button onClick={count}>y</button>\n}';

const readFile = (file: string): string | undefined => (file.replace(/\\/g, '/').endsWith('/proj/child.azeroth') ? CHILD : undefined);
const options = { fileName: '/proj/parent.azeroth', readFile };
const codes = (findings: { code: string; message: string }[]): string[] => findings.map((finding) => `${ finding.code }: ${ finding.message }`);

async function fresh(): Promise<{ parser: typeof import('../src/ts-parser.ts'); checker: typeof import('../src/typecheck-ts.ts') }>
{
    for (const server of state.servers.splice(0))
    {
        server.close();
    }
    vi.resetModules();
    Object.assign(state, { armed: false, refuseCheck: '', refuseSkip: 0, refuseStart: false, staysDead: false, checkServers: 0, releases: 0, requests: [] });
    const parser = await import('../src/ts-parser.ts');
    parser.parseSource('let warm = 1;', ScriptKind.TS);
    return { parser, checker: await import('../src/typecheck-ts.ts') };
}

describe('a type checker after one TypeScript server failure', () =>
{
    it('answers the next check of the unchanged file as a clean incremental checker after a failed projection', async () =>
    {
        const clean = await fresh();
        const baseline = codes(clean.checker.createIncrementalChecker({ readFile }).check(options.fileName, PARENT));
        expect(baseline).toHaveLength(1);

        const { parser, checker } = await fresh();
        const incremental = checker.createIncrementalChecker({ readFile });
        state.armed = true;
        expect(() => incremental.check(options.fileName, PARENT)).toThrow(parser.ParseServerError);
        expect(state.armed).toBe(false);
        expect(codes(incremental.check(options.fileName, PARENT))).toEqual(baseline);
        expect(codes(incremental.check(options.fileName, PARENT))).toEqual(baseline);
    });

    it('answers the next one-shot check as a clean one after a failed projection', async () =>
    {
        const clean = await fresh();
        const baseline = codes(clean.checker.typeCheckModuleTS(PARENT, options));
        expect(baseline).toHaveLength(1);

        const { parser, checker } = await fresh();
        state.armed = true;
        expect(() => checker.typeCheckModuleTS(PARENT, options)).toThrow(parser.ParseServerError);
        expect(state.armed).toBe(false);
        expect(codes(checker.typeCheckModuleTS(PARENT, options))).toEqual(baseline);
    });

    it.each(['createSnapshot', 'updateSnapshot', 'getSyntacticDiagnostics', 'getSemanticDiagnostics'])(
        'answers the next check as a clean incremental checker after the type-check server fails %s', async (method) =>
        {
            const clean = await fresh();
            const baseline = codes(clean.checker.createIncrementalChecker({ readFile }).check(options.fileName, PARENT));
            expect(baseline).toHaveLength(1);

            const { parser, checker } = await fresh();
            const incremental = checker.createIncrementalChecker({ readFile });
            // A first check, so an update follows; the edit makes the second check send one.
            const edited = `${ PARENT }\n`;
            if (method !== 'createSnapshot')
            {
                expect(codes(incremental.check(options.fileName, edited))).toEqual(baseline);
            }
            state.refuseCheck = method;
            let refused: unknown;
            try
            {
                incremental.check(options.fileName, PARENT);
            }
            catch (error)
            {
                refused = error;
            }
            expect(refused).toBeInstanceOf(parser.ParseServerError);
            expect((refused as Error).message).toMatch(/^AzerothJS could not type-check with TypeScript \S+: server gone$/);
            expect(state.refuseCheck).toBe('');
            expect(codes(incremental.check(options.fileName, PARENT))).toEqual(baseline);
            expect(codes(incremental.check(options.fileName, edited))).toEqual(baseline);
            expect(state.checkServers).toBe(2);
        });

    it('throws the server\'s failure where a reader threw in the same request, and forgets the reader\'s', async () =>
    {
        const { parser, checker } = await fresh();
        let refuse = false;
        const incremental = checker.createIncrementalChecker({
            readFile: (file) =>
            {
                if (refuse)
                {
                    refuse = false;
                    throw new TypeError('the reader refused');
                }
                return readFile(file);
            }
        });
        const baseline = codes(incremental.check(options.fileName, PARENT));
        expect(baseline).toHaveLength(1);
        incremental.invalidate('/proj/child.azeroth');
        refuse = true;
        state.refuseCheck = 'getSemanticDiagnostics';
        expect(() => incremental.check(options.fileName, PARENT)).toThrow(parser.ParseServerError);
        expect([refuse, state.refuseCheck]).toEqual([false, '']);
        expect(codes(incremental.check(options.fileName, PARENT))).toEqual(baseline);
        incremental.dispose();
    });

    it('keeps the answer of a check whose release fails, and the next check starts a new server', async () =>
    {
        const { checker } = await fresh();
        const baseline = codes(checker.typeCheckModuleTS(PARENT, options));
        expect(baseline).toHaveLength(1);
        state.refuseCheck = 'release';
        expect(codes(checker.typeCheckModuleTS(PARENT, options))).toEqual(baseline);
        expect(state.refuseCheck).toBe('');
        expect(codes(checker.typeCheckModuleTS(PARENT, options))).toEqual(baseline);
        expect(state.checkServers).toBe(2);
    });

    it('keeps the answer of an incremental check whose release of the replaced snapshot fails, and replaces the server', async () =>
    {
        const { checker } = await fresh();
        const incremental = checker.createIncrementalChecker({ readFile });
        const baseline = codes(incremental.check(options.fileName, PARENT));
        expect(baseline).toHaveLength(1);
        state.refuseCheck = 'release';
        // An edit derives a new snapshot, and releasing the one it replaces fails.
        expect(codes(incremental.check(options.fileName, `${ PARENT }\n`))).toEqual(baseline);
        expect(state.refuseCheck).toBe('');
        expect(codes(incremental.check(options.fileName, PARENT))).toEqual(baseline);
        expect(state.checkServers).toBe(2);
        incremental.dispose();
    });

    it('starts one new server when two checkers meet a server that died, whichever checks next', async () =>
    {
        const { checker } = await fresh();
        const first = checker.createIncrementalChecker({ readFile });
        const second = checker.createIncrementalChecker({ readFile });
        expect(codes(first.check('/dead/A.azeroth', DEAD_A))).toHaveLength(1);
        expect(codes(second.check('/dead/B.azeroth', DEAD_B))).toHaveLength(1);
        state.staysDead = true;
        state.refuseCheck = 'updateSnapshot';
        expect(() => first.check('/dead/A.azeroth', `${ DEAD_A }\n`)).toThrow(/server gone/);
        // The second checker's snapshot died with the server; its next check replaces it without asking the dead one.
        expect(codes(second.check('/dead/B.azeroth', `${ DEAD_B }\n`))).toHaveLength(1);
        expect(codes(first.check('/dead/A.azeroth', DEAD_A))).toHaveLength(1);
        expect(codes(second.check('/dead/B.azeroth', DEAD_B))).toHaveLength(1);
        first.dispose();
        second.dispose();
        expect(state.checkServers).toBe(2);
    });

    it('starts no server for disposing a checker whose snapshot died with its server', async () =>
    {
        const { checker } = await fresh();
        const first = checker.createIncrementalChecker({ readFile });
        const second = checker.createIncrementalChecker({ readFile });
        expect(codes(first.check('/dead/A.azeroth', DEAD_A))).toHaveLength(1);
        expect(codes(second.check('/dead/B.azeroth', DEAD_B))).toHaveLength(1);
        state.staysDead = true;
        state.refuseCheck = 'updateSnapshot';
        expect(() => first.check('/dead/A.azeroth', `${ DEAD_A }\n`)).toThrow(/server gone/);
        expect(codes(first.check('/dead/A.azeroth', DEAD_A))).toHaveLength(1);
        second.dispose();
        expect(codes(first.check('/dead/A.azeroth', `${ DEAD_A }\n\n`))).toHaveLength(1);
        first.dispose();
        expect(state.checkServers).toBe(2);
    });

    it('fails every later check when the server replacing a failed one cannot start', async () =>
    {
        const { parser, checker } = await fresh();
        const incremental = checker.createIncrementalChecker({ readFile });
        expect(codes(incremental.check(options.fileName, PARENT))).toHaveLength(1);
        // Each check is of an edit, so it asks the server.
        state.refuseCheck = 'getSemanticDiagnostics';
        expect(() => incremental.check(options.fileName, `${ PARENT }\n`)).toThrow(parser.ParseServerError);
        state.refuseStart = true;
        expect(() => incremental.check(options.fileName, `${ PARENT }\n\n`)).toThrow(/^AzerothJS could not type-check with TypeScript \S+: spawn failed$/);
        state.refuseStart = false;
        // A start that fails stays failed for the process, as the first start does.
        expect(() => incremental.check(options.fileName, PARENT)).toThrow(/could not type-check/);
        expect(state.checkServers).toBe(2);
        expect(() => parser.parseSource('let after = 1;', ScriptKind.TS)).not.toThrow();
    });

    it('releases what each check holds on the type-check server', async () =>
    {
        const { checker } = await fresh();
        checker.typeCheckModuleTS(PARENT, options);
        checker.typeCheckModuleTS(PARENT, options);
        expect(state.releases).toBe(2);
        const incremental = checker.createIncrementalChecker({ readFile });
        incremental.check(options.fileName, PARENT);
        // An edit derives a new snapshot, and the one it replaces is released at once.
        incremental.check(options.fileName, `${ PARENT }\n`);
        expect(state.releases).toBe(3);
        incremental.dispose();
        incremental.dispose();
        expect(state.releases).toBe(4);
    });

    it('releases what a check holds also when its reader throws', async () =>
    {
        const { checker } = await fresh();
        const refusal = new TypeError('the reader refused');
        let refuse = true;
        const reader = (file: string): string | undefined =>
        {
            if (refuse && file.replace(/\\/g, '/').endsWith('/proj/child.azeroth'))
            {
                throw refusal;
            }
            return readFile(file);
        };
        expect(() => checker.typeCheckModuleTS(PARENT, { fileName: options.fileName, readFile: reader })).toThrow(refusal);
        expect(state.releases).toBe(1);
        // An incremental check that throws releases the snapshot its request replaced.
        refuse = false;
        const incremental = checker.createIncrementalChecker({ readFile: reader });
        expect(codes(incremental.check(options.fileName, PARENT))).toHaveLength(1);
        incremental.invalidate('/proj/child.azeroth');
        refuse = true;
        expect(() => incremental.check(options.fileName, `${ PARENT }\n`)).toThrow(refusal);
        expect(state.releases).toBe(2);
        refuse = false;
        expect(codes(incremental.check(options.fileName, PARENT))).toHaveLength(1);
        incremental.dispose();
        expect(state.releases).toBe(4);
    });

    it('fails every check without starting again when the type-check server cannot start', async () =>
    {
        const { parser, checker } = await fresh();
        state.refuseStart = true;
        const first = (() =>
        {
            try
            {
                checker.typeCheckModuleTS(PARENT, options);
            }
            catch (error)
            {
                return error;
            }
            return undefined;
        })();
        expect(first).toBeInstanceOf(parser.ParseServerError);
        expect((first as Error).message).toMatch(/^AzerothJS could not type-check with TypeScript \S+: spawn failed$/);
        state.refuseStart = false;
        expect(() => checker.createIncrementalChecker({ readFile }).check(options.fileName, PARENT)).toThrow(/could not type-check/);
        expect(state.checkServers).toBe(1);
        // The parser has its own server, which is unaffected.
        expect(() => parser.parseSource('let after = 1;', ScriptKind.TS)).not.toThrow();
    });

    // Each request of a pass fails once, by its position: the pass reports it, and the next one answers as if nothing had failed.
    it.each<[string, Record<string, string>, RegExp]>([
        ['a project with an error behind an undeclared name', {
            'tsconfig.json': '{ "compilerOptions": { "strict": true, "module": "esnext", "moduleResolution": "bundler" }, "include": ["src"] }',
            'src/Child.azeroth': CHILD,
            'src/Parent.azeroth': PARENT.replace('./child', './Child').replace('s={42}', 's={42} data-id="x"'),
            'left/Out.azeroth': CHILD
        }, /^src\/Parent\.azeroth\(4,12\): error TS2322: /m],
        ['a clean project with declarations, a config that references it and another', {
            'tsconfig.json': '{ "files": [], "references": [{ "path": "./app" }, { "path": "./lib" }] }',
            'app/tsconfig.json': '{ "compilerOptions": { "strict": true, "composite": true, "module": "esnext", "moduleResolution": "bundler" }, "references": [{ "path": "../lib" }] }',
            'app/use.ts': "export { Plain } from '../lib/Plain.azeroth';\n",
            'lib/tsconfig.json': '{ "compilerOptions": { "strict": true, "composite": true, "module": "esnext", "moduleResolution": "bundler" } }',
            'lib/Plain.azeroth': 'export component Plain(props: { n: number })\n{\n    <p>{ props.n }</p>\n}\n'
        }, /no type errors/]
    ])('answers the pass of azeroth-tsc --watch after any request of the type-check server failed as a clean one: %s', async (_what, files, clean) =>
    {
        const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'az-parse-recovery-')));
        onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
        for (const [name, text] of Object.entries(files))
        {
            mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
            writeFileSync(path.join(dir, name), text);
        }
        await fresh();
        const { watchTsc } = await import('../src/check/tsc.ts');
        let printed = '';
        const watcher = watchTsc({ cwd: dir, write: (text) =>
        {
            printed += text;
        } });
        const pass = (): string =>
        {
            printed = '';
            state.requests.length = 0;
            watcher.recheck();
            return printed;
        };
        try
        {
            const baseline = pass();
            expect(baseline).toMatch(clean);
            const requests = [...state.requests];
            expect(new Set(requests).size).toBeGreaterThan(5);
            const wrong: string[] = [];
            for (const [k, method] of requests.entries())
            {
                state.refuseCheck = method;
                state.refuseSkip = requests.slice(0, k).filter((each) => each === method).length;
                const refused = pass();
                const which = `request ${ k + 1 } of ${ requests.length }, ${ method }`;
                // What is released last is released after the answer, and costs only the server.
                const answered = refused === baseline && requests.slice(k).every((each) => each === 'release');
                if (state.refuseCheck !== '' || !(answered || /check failed: AzerothJS could not type-check with TypeScript \S+: server gone$/m.test(refused)))
                {
                    wrong.push(`${ which }: ${ refused }`);
                }
                if (pass() !== baseline)
                {
                    wrong.push(`the pass after ${ which }: ${ printed }`);
                }
            }
            expect(wrong).toEqual([]);
        }
        finally
        {
            watcher.close();
        }
    }, 60_000);
});

// A satisfies expression missing six members, which TypeScript 7 reports bare at its keyword, where the prop's check would
// report as well: a second check of the module tells whose failure it is.
const KEYWORD = `interface Six { a: string; b: string; c: string; d: string; e: string; f: string }
component Child(props: { v: unknown })
{
    <p>x</p>
}
export component Keyword
{
    <Child v={ {} satisfies Six } />
}`;
const keyword = { fileName: '/proj/keyword.azeroth' };

describe('a check that checks its module again', () =>
{
    it('asks for one second check, and only for a failure in an attribute whose code decides the answer', async () =>
    {
        const { checker } = await fresh();
        // The server's first request starts it.
        checker.typeCheckModuleTS(KEYWORD, keyword);
        const requests = (source: string): string[] =>
        {
            state.requests = [];
            checker.typeCheckModuleTS(source, keyword);
            return state.requests;
        };
        const once = ['createSnapshot', 'getSyntacticDiagnostics', 'getSemanticDiagnostics', 'release'];
        const twice = ['createSnapshot', 'getSyntacticDiagnostics', 'getSemanticDiagnostics', 'updateSnapshot', 'getSyntacticDiagnostics', 'getSemanticDiagnostics', 'release', 'release'];
        const two = '<Child v={ {} satisfies Six } /><Child v={ [] satisfies Six } />';
        expect(requests(KEYWORD)).toEqual(twice);
        expect(requests(KEYWORD.replace('<Child v={ {} satisfies Six } />', `<div>${ two }</div>`))).toEqual(twice);
        // A value that satisfies its type, one missing member, which fails the check whichever check reports it, and a
        // failure outside an attribute.
        expect(requests(KEYWORD.replace('satisfies Six', 'satisfies object'))).toEqual(once);
        expect(requests(KEYWORD.replace('satisfies Six', 'satisfies { a: string }'))).toEqual(once);
        expect(requests(KEYWORD.replace('<Child v={ {} satisfies Six } />', 'const made = {} satisfies Six;\n    <Child v={ made } />'))).toEqual(once);
    });

    it('keeps the answer of a check whose second check\'s release fails, and the next check starts a new server', async () =>
    {
        const { checker } = await fresh();
        const baseline = codes(checker.typeCheckModuleTS(KEYWORD, keyword));
        expect(baseline).toEqual([expect.stringMatching(/^azeroth\/prop-type: /)]);
        state.refuseCheck = 'release';
        expect(codes(checker.typeCheckModuleTS(KEYWORD, keyword))).toEqual(baseline);
        expect(state.refuseCheck).toBe('');
        expect(codes(checker.typeCheckModuleTS(KEYWORD, keyword))).toEqual(baseline);
        expect(state.checkServers).toBe(2);
    });

    // An edit's check releases the snapshot of its second check, then the snapshot the edit replaced, once read.
    it.each([['the second check\'s', 0], ['the replaced snapshot\'s', 1]] as const)(
        'keeps the answer of an incremental check that checks its module again when %s release fails', async (_name, skip) =>
        {
            const { checker } = await fresh();
            const incremental = checker.createIncrementalChecker();
            const baseline = codes(incremental.check(keyword.fileName, KEYWORD));
            expect(baseline).toHaveLength(1);
            state.refuseCheck = 'release';
            state.refuseSkip = skip;
            expect(codes(incremental.check(keyword.fileName, `${ KEYWORD }\n`))).toEqual(baseline);
            expect(state.refuseCheck).toBe('');
            expect(codes(incremental.check(keyword.fileName, KEYWORD))).toEqual(baseline);
            expect(state.checkServers).toBe(2);
            incremental.dispose();
        });

    it.each([['updateSnapshot', 0], ['getSemanticDiagnostics', 1]] as const)(
        'throws once when the second check\'s %s fails, and answers the next check as a clean checker', async (method, skip) =>
        {
            const { parser, checker } = await fresh();
            const baseline = codes(checker.typeCheckModuleTS(KEYWORD, keyword));
            state.refuseCheck = method;
            state.refuseSkip = skip;
            expect(() => checker.typeCheckModuleTS(KEYWORD, keyword)).toThrow(parser.ParseServerError);
            expect(state.refuseCheck).toBe('');
            expect(codes(checker.typeCheckModuleTS(KEYWORD, keyword))).toEqual(baseline);
            expect(state.checkServers).toBe(2);
        });
});

describe('an incremental checker\'s answers', () =>
{
    it('answers a module checked again with the same text without the server, until anything it reads may have changed', async () =>
    {
        const { checker } = await fresh();
        const incremental = checker.createIncrementalChecker({ readFile });
        const baseline = codes(incremental.check(options.fileName, PARENT));
        expect(baseline).toHaveLength(1);
        const asks = (): number =>
        {
            state.requests = [];
            expect(codes(incremental.check(options.fileName, PARENT))).toEqual(baseline);
            return state.requests.length;
        };
        expect(asks()).toBe(0);
        // A dependency changed on disk.
        incremental.invalidate('/proj/child.azeroth');
        expect(asks()).toBeGreaterThan(0);
        expect(asks()).toBe(0);
        // Another module's first check, the same text again, and an edit of it.
        const other = '/proj/other.azeroth';
        incremental.check(other, 'export component Other { <p>x</p> }');
        expect(asks()).toBeGreaterThan(0);
        incremental.check(other, 'export component Other { <p>x</p> }');
        expect(asks()).toBe(0);
        incremental.check(other, 'export component Other { <p>y</p> }');
        expect(asks()).toBeGreaterThan(0);
        // A module the build will check joins the program.
        incremental.prime(['/proj/child.azeroth']);
        expect(asks()).toBeGreaterThan(0);
        expect(asks()).toBe(0);
        incremental.dispose();
        expect(asks()).toBeGreaterThan(0);
        incremental.dispose();
    });

    it('checks a module again after another\'s new text failed the request it went over with', async () =>
    {
        const { parser, checker } = await fresh();
        const incremental = checker.createIncrementalChecker({ readFile: () => undefined });
        const declares = (type: string): string => `declare global { var probe: ${ type }; }\nexport {};\nexport component Glob { <p>x</p> }`;
        const uses = 'component Child(props: { v: string }) { <p>x</p> }\nexport component Use { <Child v={ probe } /> }';
        incremental.check('/proj/Glob.azeroth', declares('string'));
        expect(codes(incremental.check('/proj/Use.azeroth', uses))).toEqual([]);
        state.refuseCheck = 'updateSnapshot';
        expect(() => incremental.check('/proj/Glob.azeroth', declares('number'))).toThrow(parser.ParseServerError);
        expect(codes(incremental.check('/proj/Use.azeroth', uses))).toEqual([expect.stringMatching(/^azeroth\/prop-type: /)]);
        incremental.dispose();
    });

    it('gives every caller findings of its own', async () =>
    {
        const { checker } = await fresh();
        const incremental = checker.createIncrementalChecker({ readFile });
        const first = incremental.check(options.fileName, PARENT);
        const baseline = codes(first);
        expect(baseline).toHaveLength(1);
        const start = first[0]!.start;
        first[0]!.start = -1;
        first[0]!.message = 'edited';
        state.requests = [];
        const second = incremental.check(options.fileName, PARENT);
        expect(state.requests).toEqual([]);
        expect(codes(second)).toEqual(baseline);
        expect(second[0]!.start).toBe(start);
        second.length = 0;
        expect(codes(incremental.check(options.fileName, PARENT))).toEqual(baseline);
        incremental.dispose();
    });
});
