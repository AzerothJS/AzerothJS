// @vitest-environment node
//
// What a check answers does not depend on which checks ran before it in the process, what its module is named, or
// which checker holds it.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

type TypeCheck = typeof import('../src/typecheck-ts.ts');

let typeCheckModuleTS: TypeCheck['typeCheckModuleTS'];
let createIncrementalChecker: TypeCheck['createIncrementalChecker'];

beforeAll(async () =>
{
    // The TypeScript 6 engine, as every consumer ran it; the repository's own TypeScript 7.0 path is off.
    vi.stubEnv('AZEROTH_NATIVE_TS', '0');
    vi.resetModules();
    ({ typeCheckModuleTS, createIncrementalChecker } = await import('../src/typecheck-ts.ts'));
    const { loadNativeTs } = await import('../src/native-ts.ts');
    expect(loadNativeTs()).toBeNull();
});

afterAll(() =>
{
    vi.unstubAllEnvs();
});

const HANDLER = (name: string): string => `component ${ name } {\n    state count = 0;\n    <button onClick={count}>x</button>\n}`;
const CLEAN = (name: string): string => `component ${ name } {\n    state count = 0;\n    <button onClick={() => count++}>x</button>\n}`;
const findings = (list: { code: string; start: number; end: number }[], source: string): string[] =>
    list.map((finding) => `${ finding.code } ${ source.slice(finding.start, finding.end) }`);

describe('a check answers for its own module, whatever ran before it', () =>
{
    it('answers two one-shot checks of unrelated modules in one directory, in both orders', () =>
    {
        for (const [first, second] of [['a', 'b'], ['b', 'a']] as const)
        {
            const sources = { a: HANDLER('A'), b: CLEAN('B') };
            expect(findings(typeCheckModuleTS(sources[first], { fileName: `/proj/${ first }.azeroth` }), sources[first]))
                .toEqual(first === 'a' ? ['azeroth/handler-type count'] : []);
            expect(findings(typeCheckModuleTS(sources[second], { fileName: `/proj/${ second }.azeroth` }), sources[second]))
                .toEqual(second === 'a' ? ['azeroth/handler-type count'] : []);
        }
    });

    it('answers modules added to an incremental checker after its first check, in another directory too', () =>
    {
        const checker = createIncrementalChecker();
        checker.prime(['/grow/a.azeroth']);
        expect(checker.check('/grow/a.azeroth', CLEAN('A'))).toEqual([]);
        expect(findings(checker.check('/grow/later.azeroth', HANDLER('Later')), HANDLER('Later'))).toEqual(['azeroth/handler-type count']);
        expect(findings(checker.check('/other/far.azeroth', HANDLER('Far')), HANDLER('Far'))).toEqual(['azeroth/handler-type count']);
    });

    it('keeps two checkers apart when they hold different text for the same module', () =>
    {
        const client = createIncrementalChecker();
        const server = createIncrementalChecker();
        const rounds: string[] = [];
        for (let round = 0; round < 4; round++)
        {
            rounds.push(`${ client.check('/same/Mid.azeroth', CLEAN('Mid')).length }:${ server.check('/same/Mid.azeroth', HANDLER('Mid')).length }`);
        }
        expect(rounds).toEqual(['0:1', '0:1', '0:1', '0:1']);
    });
});

describe('a module is checked whatever it is named', () =>
{
    const source = HANDLER('C');
    const persian = String.fromCharCode(0x635, 0x641, 0x62D, 0x647);

    it.each([
        ['a module at the root', '/X.azeroth'],
        ['a Rollup virtual id', `${ String.fromCharCode(0) }virtual:gen.azeroth`],
        ['a scheme id', 'virtual:gen.azeroth'],
        ['a relative name', 'src/App.azeroth'],
        ['a backslashed name', 'C:\\proj\\App.azeroth'],
        ['a name with spaces and Persian', `/proj/my app/${ persian }.azeroth`]
    ])('reports the finding of %s, one-shot and incremental', (_name, fileName) =>
    {
        expect(findings(typeCheckModuleTS(source, { fileName }), source)).toEqual(['azeroth/handler-type count']);
        const checker = createIncrementalChecker();
        expect(findings(checker.check(fileName, source), source)).toEqual(['azeroth/handler-type count']);
    });

    it('resolves the imports of a relative name against the working directory', () =>
    {
        // A module beside a component on disk, named relative to the working directory.
        const relative = path.relative(process.cwd(), fileURLToPath(new URL('./fixtures/typecheck-golden/Uses.azeroth', import.meta.url)));
        expect(path.isAbsolute(relative)).toBe(false);
        const parent = "import { Card } from './Card.azeroth';\ncomponent Uses {\n    <Card count={'x'} />\n}";
        expect(findings(typeCheckModuleTS(parent, { fileName: relative }), parent)).toEqual(['azeroth/prop-type count']);
    });
});
