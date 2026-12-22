// @vitest-environment node
//
// What a check answers does not depend on which checks ran before it in the process, what its module is named, which
// checker holds it, or how its dependencies are read.
import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIncrementalChecker, typeCheckModuleTS, type AzerothTypeChecker } from '../src/typecheck-ts.ts';

const HANDLER = (name: string): string => `component ${ name } {\n    state count = 0;\n    <button onClick={count}>x</button>\n}`;
const CLEAN = (name: string): string => `component ${ name } {\n    state count = 0;\n    <button onClick={() => count++}>x</button>\n}`;
const DEP = (type: string): string => `export component Dep(props: { n: ${ type } }) {\n    <div>x</div>\n}\n`;
const USES_DEP = (specifier: string): string => `import { Dep } from '${ specifier }';\ncomponent App {\n    <Dep n="x" />\n}`;
const PANEL = (head: string): string => `${ head } Panel(props: { title: string }) {\n    <h2>x</h2>\n}\n`;
const USES_PANEL = "import Panel from './Panel';\ncomponent App {\n    <Panel title={ 1 } />\n}";
const findings = (list: { code: string; start: number; end: number }[], source: string): string[] =>
    list.map((finding) => `${ finding.code } ${ source.slice(finding.start, finding.end) }`);

const folders: string[] = [];
const folder = (name: string): string =>
{
    const dir = mkdtempSync(path.join(tmpdir(), `azeroth-${ name }-`)).replace(/\\/g, '/');
    folders.push(dir);
    return dir;
};
afterEach(() =>
{
    for (const dir of folders.splice(0))
    {
        rmSync(dir, { recursive: true, force: true });
    }
});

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
        checker.dispose();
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
        client.dispose();
        server.dispose();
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
        ['a name with spaces and Persian', `/proj/my app/${ persian }.azeroth`],
        ['a name with . and .. segments and doubled slashes', '/proj/x/../y//./App.azeroth']
    ])('reports the finding of %s, one-shot and incremental', (_name, fileName) =>
    {
        expect(findings(typeCheckModuleTS(source, { fileName }), source)).toEqual(['azeroth/handler-type count']);
        const checker = createIncrementalChecker();
        expect(findings(checker.check(fileName, source), source)).toEqual(['azeroth/handler-type count']);
        checker.dispose();
    });

    it('resolves the imports of a relative name against the working directory', () =>
    {
        // A module beside a component on disk, named relative to the working directory.
        const relative = path.relative(process.cwd(), fileURLToPath(new URL('./fixtures/typecheck-golden/Uses.azeroth', import.meta.url)));
        expect(path.isAbsolute(relative)).toBe(false);
        const parent = "import { Card } from './Card.azeroth';\ncomponent Uses {\n    <Card count={'x'} />\n}";
        expect(findings(typeCheckModuleTS(parent, { fileName: relative }), parent)).toEqual(['azeroth/prop-type count']);
    });

    it('resolves a relative name against the working directory of each check, on one incremental checker too', () =>
    {
        // Vitest's workers cannot change their directory, so a child process checks from each folder.
        const root = folder('cwd');
        for (const [name, type] of [['num', 'number'], ['str', 'string']] as const)
        {
            mkdirSync(`${ root }/${ name }`);
            writeFileSync(`${ root }/${ name }/Dep.azeroth`, DEP(type));
        }
        const script = fileURLToPath(new URL('./fixtures/check-cwd/cwd.mjs', import.meta.url));
        const out = execFileSync(process.execPath, [script, root], { encoding: 'utf8', timeout: 120_000 });
        expect(JSON.parse(out.trim().split('\n').at(-1) ?? '[]')).toEqual([['azeroth/prop-type'], [], ['azeroth/prop-type'], ['azeroth/prop-type'], [], ['azeroth/prop-type']]);
    }, 180_000);

    it('refuses a name holding a lone surrogate, and keeps checking the checker\'s other modules', () =>
    {
        const checker = createIncrementalChecker();
        const bad = `/v/Bad${ String.fromCharCode(0xD800) }.azeroth`;
        checker.prime([bad, '/v/Good.azeroth']);
        expect(() => checker.check(bad, source)).toThrow(/lone surrogate/);
        expect(findings(checker.check('/v/Good.azeroth', source), source)).toEqual(['azeroth/handler-type count']);
        checker.invalidate(bad);
        expect(findings(checker.check('/v/Good.azeroth', `${ source }\n`), source)).toEqual(['azeroth/handler-type count']);
        checker.dispose();
    });

    it('refuses a module whose name TypeScript reads as a declaration file, and checks the next one', () =>
    {
        for (const fileName of ['/v/Card.d.azeroth', '/v/Card.d.view.azeroth', 'C:\\v\\Card.d.azeroth', '/v/Card.d.azeroth/.'])
        {
            expect(() => typeCheckModuleTS(source, { fileName }), fileName).toThrow(/declaration file/);
            const checker = createIncrementalChecker();
            expect(() => checker.check(fileName, source), fileName).toThrow(/declaration file/);
            checker.dispose();
        }
        // A module without a component has nothing to check, whatever its name.
        expect(typeCheckModuleTS('export const x = 1;\n', { fileName: '/v/types.d.azeroth' })).toEqual([]);
        // A folder named that way and a capital D are not.
        for (const fileName of ['/v/my.d.folder/Card.azeroth', '/v/Card.D.azeroth', ...(process.platform === 'win32' ? ['C:\\v\\my.d.folder\\Card.azeroth'] : [])])
        {
            expect(findings(typeCheckModuleTS(source, { fileName }), source), fileName).toEqual(['azeroth/handler-type count']);
        }
    });

    it('answers each spelling of a path as the file system does', () =>
    {
        const dir = folder('spelling');
        mkdirSync(`${ dir }/Mixed`);
        writeFileSync(`${ dir }/Mixed/view.azeroth`, CLEAN('V'));
        const ignoresCase = existsSync(`${ dir }/MIXED/VIEW.azeroth`);
        if (ignoresCase)
        {
            // One file under every spelling: the text handed over is what is checked, whichever spelling was met first.
            const pairs: [string, string][] = [[`${ dir }/Mixed/view.azeroth`, `${ dir }/mixed/view.azeroth`], [`${ dir }/Mixed/view.azeroth`, `${ dir }/Mixed/VIEW.azeroth`]];
            if (/^[A-Za-z]:/.test(dir))
            {
                pairs.push([`${ dir[0]!.toLowerCase() }${ dir.slice(1) }/Mixed/view.azeroth`, `${ dir[0]!.toUpperCase() }${ dir.slice(1) }/Mixed/view.azeroth`]);
            }
            const answers: string[] = [];
            for (const [first, second] of pairs.flatMap(([one, other]): [string, string][] => [[one, other], [other, one]]))
            {
                const checker = createIncrementalChecker();
                checker.prime([first]);
                answers.push([HANDLER('V'), CLEAN('V'), HANDLER('V')].map((text) => checker.check(second, text).length).join(','));
                checker.dispose();
            }
            expect(answers).toEqual(answers.map(() => '1,0,1'));
        }
        else
        {
            // Two files: each spelling is read for itself.
            mkdirSync(`${ dir }/mixed`);
            writeFileSync(`${ dir }/Mixed/dep.azeroth`, DEP('number'));
            writeFileSync(`${ dir }/mixed/dep.azeroth`, DEP('string'));
            const app = "import { Dep as Upper } from './Mixed/dep.azeroth';\nimport { Dep as Lower } from './mixed/dep.azeroth';\ncomponent App {\n    <Upper n=\"x\" />\n    <Lower n=\"x\" />\n}";
            expect(findings(typeCheckModuleTS(app, { fileName: `${ dir }/App.azeroth` }), app)).toEqual(['azeroth/prop-type n']);
        }
    });
});

describe('the dependency reader', () =>
{
    const files = new Map([
        ['/virtual/sibling/dep.azeroth', DEP('number')],
        ['/virtual/main/nested/dep.azeroth', DEP('number')]
    ]);
    const reader = (asked: string[] = []) => (p: string): string | undefined =>
    {
        asked.push(p.replace(/\\/g, '/'));
        return files.get(p.replace(/\\/g, '/'));
    };

    it.each([
        ['a sibling folder', '../sibling/dep.azeroth'],
        ['a nested folder', './nested/dep.azeroth'],
        ['a sibling folder, without the extension', '../sibling/dep']
    ])('checks against a dependency only the reader serves, in %s that is not on disk', (_name, specifier) =>
    {
        const app = USES_DEP(specifier);
        expect(findings(typeCheckModuleTS(app, { fileName: '/virtual/main/App.azeroth', readFile: reader() }), app)).toEqual(['azeroth/prop-type n']);
    });

    it('is not asked for files under node_modules or for declaration probes', () =>
    {
        const asked: string[] = [];
        const app = `import { For } from 'azerothjs';\nimport { Gone } from './gone';\n${ USES_DEP('../sibling/dep') }`;
        expect(findings(typeCheckModuleTS(app, { fileName: '/virtual/main/App.azeroth', readFile: reader(asked) }), app)).toEqual(['azeroth/prop-type n']);
        expect(asked).toContain('/virtual/sibling/dep.azeroth');
        expect(asked).toContain('/virtual/main/gone.azeroth');
        expect(asked.filter((p) => p.includes('/node_modules/') || p.endsWith('.d.azeroth'))).toEqual([]);
    });

    it('throws the first of the errors a reader throws in one check', () =>
    {
        let calls = 0;
        const app = "import { A } from '../sibling/a.azeroth';\nimport { B } from '../sibling/b.azeroth';\ncomponent App {\n    <A n=\"x\" />\n    <B n=\"x\" />\n}";
        const throwing = (): string | undefined =>
        {
            calls++;
            throw new TypeError(`refusal ${ calls }`);
        };
        expect(() => typeCheckModuleTS(app, { fileName: '/virtual/main/App.azeroth', readFile: throwing })).toThrow(/^refusal 1$/);
        expect(calls).toBeGreaterThan(1);
    });

    it('throws what a reader throws, an error or not', () =>
    {
        const refusal = { refused: true };
        let caught: unknown;
        try
        {
            typeCheckModuleTS(USES_DEP('../sibling/dep'), { fileName: '/virtual/main/App.azeroth', readFile: () => { throw refusal; } });
        }
        catch (error)
        {
            caught = error;
        }
        expect(caught).toBe(refusal);
    });

    it('throws a reader\'s own error from the check that met it, and answers the next check as a clean checker would', () =>
    {
        const app = USES_DEP('../sibling/dep');
        const clean = findings(typeCheckModuleTS(app, { fileName: '/virtual/main/App.azeroth', readFile: reader() }), app);
        const calls: string[] = [];
        typeCheckModuleTS(app, { fileName: '/virtual/main/App.azeroth', readFile: reader(calls) });
        expect(calls.length).toBeGreaterThan(0);
        for (let k = 1; k <= calls.length; k++)
        {
            let count = 0;
            const refusal = new TypeError(`the reader refused call ${ k }`);
            const failing = (p: string): string | undefined =>
            {
                count++;
                if (count === k)
                {
                    throw refusal;
                }
                return files.get(p.replace(/\\/g, '/'));
            };
            const checker = createIncrementalChecker({ readFile: failing });
            expect(() => checker.check('/virtual/main/App.azeroth', app), `call ${ k }`).toThrow(refusal);
            expect(findings(checker.check('/virtual/main/App.azeroth', app), app), `call ${ k }`).toEqual(clean);
            checker.dispose();
        }
        expect(findings(typeCheckModuleTS(app, { fileName: '/virtual/main/App.azeroth', readFile: reader() }), app)).toEqual(clean);
    });

    it.each([
        ['little-endian', [0xFF, 0xFE], 'utf16le'],
        ['big-endian', [0xFE, 0xFF], 'utf16be']
    ])('reads a UTF-16 %s dependency on disk by its byte-order mark, one with an odd last byte too', (_name, mark, encoding) =>
    {
        const dir = folder('utf16');
        const text = Buffer.from(DEP('number'), 'utf16le');
        if (encoding === 'utf16be')
        {
            text.swap16();
        }
        const app = USES_DEP('./dep.azeroth');
        for (const rest of [[], [0]])
        {
            writeFileSync(`${ dir }/dep.azeroth`, Buffer.concat([Buffer.from(mark), text, Buffer.from(rest)]));
            expect(findings(typeCheckModuleTS(app, { fileName: `${ dir }/App.azeroth` }), app), String(rest.length)).toEqual(['azeroth/prop-type n']);
        }
    });
});

describe('a checker over time', () =>
{
    it('sees a dependency created, deleted and created again on disk once told', () =>
    {
        const dir = folder('created');
        const app = USES_DEP('./Dep.azeroth');
        const checker = createIncrementalChecker();
        checker.prime([`${ dir }/App.azeroth`]);
        const steps: string[][] = [findings(checker.check(`${ dir }/App.azeroth`, app), app)];
        writeFileSync(`${ dir }/Dep.azeroth`, DEP('number'));
        checker.invalidate(`${ dir }/Dep.azeroth`);
        steps.push(findings(checker.check(`${ dir }/App.azeroth`, app), app));
        rmSync(`${ dir }/Dep.azeroth`);
        checker.invalidate(`${ dir }/Dep.azeroth`);
        steps.push(findings(checker.check(`${ dir }/App.azeroth`, app), app));
        writeFileSync(`${ dir }/Dep.azeroth`, DEP('number'));
        checker.invalidate(`${ dir }/Dep.azeroth`);
        steps.push(findings(checker.check(`${ dir }/App.azeroth`, app), app));
        checker.dispose();
        expect(steps).toEqual([[], ['azeroth/prop-type n'], [], ['azeroth/prop-type n']]);
    });

    it('sees an edit on disk once told, however the notice spells the path', () =>
    {
        const app = USES_DEP('./Dep.azeroth');
        const spellings: ((dir: string) => string)[] = [(dir) => `${ dir }/./Dep.azeroth`, (dir) => `${ dir }/gone/../Dep.azeroth`, (dir) => `${ dir }//Dep.azeroth`];
        if (process.platform === 'win32')
        {
            spellings.push((dir) => `${ dir.replace(/\//g, '\\') }\\Dep.azeroth`, (dir) => `\\\\?\\${ dir.replace(/\//g, '\\') }\\Dep.azeroth`);
        }
        for (const spell of spellings)
        {
            const dir = folder('noticed');
            writeFileSync(`${ dir }/Dep.azeroth`, DEP('string'));
            const checker = createIncrementalChecker();
            expect(checker.check(`${ dir }/App.azeroth`, app), spell(dir)).toEqual([]);
            writeFileSync(`${ dir }/Dep.azeroth`, DEP('number'));
            checker.invalidate(spell(dir));
            expect(findings(checker.check(`${ dir }/App.azeroth`, app), app), spell(dir)).toEqual(['azeroth/prop-type n']);
            checker.dispose();
        }
    });

    it('starts over after dispose, rereading a dependency changed on disk since', () =>
    {
        const dir = folder('dispose');
        writeFileSync(`${ dir }/Dep.azeroth`, DEP('string'));
        const app = USES_DEP('./Dep.azeroth');
        const checker = createIncrementalChecker();
        expect(checker.check(`${ dir }/App.azeroth`, app)).toEqual([]);
        checker.dispose();
        writeFileSync(`${ dir }/Dep.azeroth`, DEP('number'));
        expect(findings(checker.check(`${ dir }/App.azeroth`, app), app)).toEqual(['azeroth/prop-type n']);
        checker.dispose();
        checker.dispose();
    });

    it('sees a module it was handed through an import without the extension', () =>
    {
        const dir = folder('Handed');
        writeFileSync(`${ dir }/Dep.azeroth`, DEP('string'));
        const checker = createIncrementalChecker();
        checker.check(`${ dir }/Dep.azeroth`, DEP('number'));
        for (const specifier of ['./Dep', './Dep.azeroth'])
        {
            const app = USES_DEP(specifier);
            expect(findings(checker.check(`${ dir }/App.azeroth`, app), app), specifier).toEqual(['azeroth/prop-type n']);
        }
        // The disk copy has no default export; the handed text has one.
        writeFileSync(`${ dir }/Panel.azeroth`, PANEL('export component'));
        checker.check(`${ dir }/Panel.azeroth`, PANEL('export default component'));
        expect(findings(checker.check(`${ dir }/App.azeroth`, USES_PANEL), USES_PANEL)).toEqual(['azeroth/prop-type title']);
        checker.dispose();
    });

    it('sees a module reached without the extension gain a default export, handed or on disk', () =>
    {
        const dir = folder('gains-default');
        const app = `${ dir }/App.azeroth`;
        writeFileSync(`${ dir }/Panel.azeroth`, PANEL('export component'));
        const handed = createIncrementalChecker();
        handed.check(`${ dir }/Panel.azeroth`, PANEL('export component'));
        const steps = [findings(handed.check(app, USES_PANEL), USES_PANEL)];
        handed.check(`${ dir }/Panel.azeroth`, PANEL('export default component'));
        steps.push(findings(handed.check(app, USES_PANEL), USES_PANEL));
        handed.dispose();
        const told = createIncrementalChecker();
        steps.push(findings(told.check(app, USES_PANEL), USES_PANEL));
        writeFileSync(`${ dir }/Panel.azeroth`, PANEL('export default component'));
        told.invalidate(`${ dir }/Panel.azeroth`);
        steps.push(findings(told.check(app, USES_PANEL), USES_PANEL));
        told.dispose();
        expect(steps).toEqual([[], ['azeroth/prop-type title'], [], ['azeroth/prop-type title']]);
    });

    it.each([
        ['a .d.ts file', 'types.d.ts', './types'],
        ['a .css.d.ts file', 'styles.css.d.ts', './styles.css']
    ])('sees %s it reads edited on disk once told', (_name, declaration, specifier) =>
    {
        const dir = folder('declaration');
        const app = `import type { Props } from '${ specifier }';\ncomponent Card(props: Props) {\n    <p>x</p>\n}\ncomponent App {\n    <Card n={ 1 } />\n}\n`;
        writeFileSync(`${ dir }/${ declaration }`, 'export interface Props { n: number }\n');
        const checker = createIncrementalChecker();
        const steps = [findings(checker.check(`${ dir }/App.azeroth`, app), app)];
        writeFileSync(`${ dir }/${ declaration }`, 'export interface Props { n: string }\n');
        checker.invalidate(`${ dir }/${ declaration }`);
        steps.push(findings(checker.check(`${ dir }/App.azeroth`, app), app));
        checker.dispose();
        expect(steps).toEqual([[], ['azeroth/prop-type n']]);
    });

    it('keeps reading the text it was handed for a module after it was told the disk copy changed', () =>
    {
        const dir = folder('handed-after-notice');
        const child = (type: string): string => `export component Child(props: { label: ${ type } }) {\n    <p>x</p>\n}\n`;
        const view = "import { Child } from './child.azeroth';\ncomponent View {\n    <Child label=\"hi\" />\n}\n";
        writeFileSync(`${ dir }/child.azeroth`, child('string'));
        const checker = createIncrementalChecker();
        const steps = [findings(checker.check(`${ dir }/view.azeroth`, view), view)];
        checker.invalidate(`${ dir }/child.azeroth`);
        // A transform hands the child rewritten, unlike its disk copy.
        checker.check(`${ dir }/child.azeroth`, child('number'));
        steps.push(findings(checker.check(`${ dir }/view.azeroth`, view), view));
        steps.push(findings(checker.check(`${ dir }/view.azeroth`, `${ view }\n`), view));
        checker.dispose();
        expect(steps).toEqual([[], ['azeroth/prop-type label'], ['azeroth/prop-type label']]);
    });

    it('checks a module primed after its first check', () =>
    {
        const checker = createIncrementalChecker();
        expect(checker.check('/virtual/primed/First.azeroth', CLEAN('First'))).toEqual([]);
        checker.prime(['/virtual/primed/Late.azeroth']);
        expect(findings(checker.check('/virtual/primed/Late.azeroth', HANDLER('Late')), HANDLER('Late'))).toEqual(['azeroth/handler-type count']);
        checker.dispose();
    });
});

describe('a checker after dispose, and beside another checker', () =>
{
    const D800 = String.fromCharCode(0xD800);
    const FDD0 = String.fromCharCode(0xFDD0);
    const card = (type: string): string => `export component Card(props: { n: ${ type } }) {\n    <p>x</p>\n}\n`;
    const messages = (list: { message: string }[]): string[] => list.map((finding) => finding.message);

    it('forgets the modules it held: a global one of them declared is gone', () =>
    {
        const dir = folder('roots');
        const globals = 'declare global { var probeGlobal: number; }\nexport {};\ncomponent G {\n    <p>x</p>\n}\n';
        const app = `${ card('string') }component App {\n    <Card n={ probeGlobal } />\n}\n`;
        // On disk too, so a root the checker kept would still be read.
        writeFileSync(`${ dir }/G.azeroth`, globals);
        const checker = createIncrementalChecker();
        checker.check(`${ dir }/G.azeroth`, globals);
        expect(findings(checker.check(`${ dir }/App.azeroth`, app), app)).toEqual(['azeroth/prop-type n']);
        checker.dispose();
        const fresh = createIncrementalChecker();
        const answer = findings(fresh.check(`${ dir }/App.azeroth`, app), app);
        fresh.dispose();
        expect(findings(checker.check(`${ dir }/App.azeroth`, app), app)).toEqual(answer);
        checker.dispose();
    });

    it('forgets the texts it was handed', () =>
    {
        const dir = folder('handed-texts');
        writeFileSync(`${ dir }/Dep.azeroth`, DEP('string'));
        const app = USES_DEP('./Dep.azeroth');
        const checker = createIncrementalChecker();
        checker.check(`${ dir }/Dep.azeroth`, DEP('number'));
        expect(findings(checker.check(`${ dir }/App.azeroth`, app), app)).toEqual(['azeroth/prop-type n']);
        checker.dispose();
        expect(checker.check(`${ dir }/App.azeroth`, app)).toEqual([]);
        checker.dispose();
    });

    it('forgets the characters it stood lone surrogates in with', () =>
    {
        const checker = createIncrementalChecker();
        checker.check('/sd/A.azeroth', `${ card("'x'") }component A {\n    <Card n="${ D800 }" />\n}\n`);
        checker.dispose();
        // B's own type is the character A's surrogate stood in with: it must stay a different string.
        const b = `${ card(`'${ FDD0 }'`) }component B {\n    <Card n="${ D800 }" />\n}\n`;
        const fresh = createIncrementalChecker();
        const answer = messages(fresh.check('/sd/B.azeroth', b));
        fresh.dispose();
        expect(answer).toHaveLength(1);
        expect(messages(checker.check('/sd/B.azeroth', b))).toEqual(answer);
        checker.dispose();
    });

    it('quotes a lone surrogate as itself again after a dependency had held its stand-in', () =>
    {
        const files = new Map([['/sd/dep.azeroth', card(`'${ FDD0 }'`)]]);
        const checker = createIncrementalChecker({ readFile: (p) => files.get(p.replace(/\\/g, '/')) });
        checker.check('/sd/App.azeroth', `import { Card } from './dep.azeroth';\ncomponent App {\n    <Card n="${ D800 }" />\n}\n`);
        checker.dispose();
        const b = `${ card("'x'") }component B {\n    <Card n="${ D800 }" />\n}\n`;
        const [message] = messages(checker.check('/sd/B.azeroth', b));
        expect(message).toContain(`"${ D800 }"`);
        checker.dispose();
    });

    it('quotes a dependency\'s U+FDD0 as itself while the module under check stands a lone surrogate in with it', () =>
    {
        const files = new Map([['/sd/dep.azeroth', card(`'${ FDD0 }'`)]]);
        const source = `import { Card } from './dep.azeroth';\nconst lone = '${ D800 }';\ncomponent App {\n    <Card n={ 1 } />\n}\n`;
        const [message] = messages(typeCheckModuleTS(source, { fileName: '/sd/App.azeroth', readFile: (p) => files.get(p.replace(/\\/g, '/')) }));
        expect(message).toContain(`'"${ FDD0 }"'`);
        expect(message).not.toContain(D800);
    });

    it('keeps what one checker was handed from another', () =>
    {
        const dir = folder('two-checkers');
        writeFileSync(`${ dir }/Dep.azeroth`, DEP('number'));
        const app = USES_DEP('./Dep.azeroth');
        const handed = createIncrementalChecker();
        const other = createIncrementalChecker();
        handed.check(`${ dir }/Dep.azeroth`, DEP('string'));
        expect(findings(other.check(`${ dir }/App.azeroth`, app), app)).toEqual(['azeroth/prop-type n']);
        handed.dispose();
        other.dispose();
    });

});

describe('a check from inside a reader', () =>
{
    it('is refused for the checker the reader serves, which answers every module after', () =>
    {
        const files = new Map([['/virtual/sibling/a.azeroth', DEP('number')]]);
        let reenter = true;
        const checker = createIncrementalChecker({
            readFile: (p) =>
            {
                if (reenter)
                {
                    reenter = false;
                    checker.check('/virtual/main/Other.azeroth', HANDLER('Other'));
                }
                return files.get(p.replace(/\\/g, '/'));
            }
        });
        const app = USES_DEP('../sibling/a.azeroth');
        expect(() => checker.check('/virtual/main/App.azeroth', app)).toThrow(/from inside a readFile, while a check is running/);
        expect(findings(checker.check('/virtual/main/Other.azeroth', HANDLER('Other')), HANDLER('Other'))).toEqual(['azeroth/handler-type count']);
        expect(findings(checker.check('/virtual/main/App.azeroth', app), app)).toEqual(['azeroth/prop-type n']);
        checker.dispose();
    });

    it.each([
        ['another checker', (other: AzerothTypeChecker): unknown => other.check('/nested/Mid.azeroth', USES_DEP('./b-dep.azeroth'))],
        ['a one-shot check', (): unknown => typeCheckModuleTS(HANDLER('Shot'), { fileName: '/nested/Shot.azeroth' })]
    ])('is refused for %s, and both checkers answer after, a module new to the first included', (_name, nested) =>
    {
        const read = (p: string): string | undefined => (p.replace(/\\/g, '/').endsWith('-dep.azeroth') ? DEP('number') : undefined);
        const other = createIncrementalChecker({ readFile: read });
        let armed = true;
        const checker = createIncrementalChecker({
            readFile: (p) =>
            {
                if (armed && p.replace(/\\/g, '/').endsWith('/a-dep.azeroth'))
                {
                    armed = false;
                    nested(other);
                }
                return read(p);
            }
        });
        const app = USES_DEP('./a-dep.azeroth');
        expect(() => checker.check('/nested/App.azeroth', app)).toThrow(/from inside a readFile, while a check is running/);
        // A module new to the checker, after its check failed: it rereads every file as it adds the module.
        expect(findings(checker.check('/nested/Inner.azeroth', HANDLER('Inner')), HANDLER('Inner'))).toEqual(['azeroth/handler-type count']);
        expect(findings(checker.check('/nested/App.azeroth', app), app)).toEqual(['azeroth/prop-type n']);
        expect(findings(other.check('/nested/Mid.azeroth', USES_DEP('./b-dep.azeroth')), USES_DEP('./b-dep.azeroth'))).toEqual(['azeroth/prop-type n']);
        checker.dispose();
        other.dispose();
    });

    it('is refused for another checker\'s remembered answer too', () =>
    {
        const read = (p: string): string | undefined => (p.replace(/\\/g, '/').endsWith('-dep.azeroth') ? DEP('number') : undefined);
        const other = createIncrementalChecker({ readFile: read });
        const memo = HANDLER('Memo');
        expect(findings(other.check('/nested/Memo.azeroth', memo), memo)).toEqual(['azeroth/handler-type count']);
        let armed = true;
        const checker = createIncrementalChecker({
            readFile: (p) =>
            {
                if (armed && p.replace(/\\/g, '/').endsWith('/a-dep.azeroth'))
                {
                    armed = false;
                    other.check('/nested/Memo.azeroth', memo);
                }
                return read(p);
            }
        });
        const app = USES_DEP('./a-dep.azeroth');
        expect(() => checker.check('/nested/App.azeroth', app)).toThrow(/from inside a readFile, while a check is running/);
        expect(findings(checker.check('/nested/App.azeroth', app), app)).toEqual(['azeroth/prop-type n']);
        expect(findings(other.check('/nested/Memo.azeroth', memo), memo)).toEqual(['azeroth/handler-type count']);
        checker.dispose();
        other.dispose();
    });

    it.each([
        ['prime', (checker: AzerothTypeChecker): void => checker.prime(['/virtual/main/Later.azeroth'])],
        ['invalidate', (checker: AzerothTypeChecker): void => checker.invalidate('/virtual/sibling/a.azeroth')],
        ['dispose', (checker: AzerothTypeChecker): void => checker.dispose()]
    ])('refuses %s of the checker the reader serves', (_name, use) =>
    {
        const files = new Map([['/virtual/sibling/a.azeroth', DEP('number')]]);
        let reenter = true;
        const checker = createIncrementalChecker({
            readFile: (p) =>
            {
                if (reenter)
                {
                    reenter = false;
                    use(checker);
                }
                return files.get(p.replace(/\\/g, '/'));
            }
        });
        const app = USES_DEP('../sibling/a.azeroth');
        expect(() => checker.check('/virtual/main/App.azeroth', app)).toThrow(/from inside a readFile, while a check is running/);
        expect(findings(checker.check('/virtual/main/App.azeroth', app), app)).toEqual(['azeroth/prop-type n']);
        // A refusal changes nothing: the module a refused prime named is added by its own check.
        expect(findings(checker.check('/virtual/main/Later.azeroth', HANDLER('Later')), HANDLER('Later'))).toEqual(['azeroth/handler-type count']);
        checker.dispose();
    });

    it.each([
        ['a check of a module with no component', (checker: AzerothTypeChecker): unknown => checker.check('/virtual/main/Plain.azeroth', 'export const x = 1;\n')],
        ['an invalidate of a name the server cannot take', (checker: AzerothTypeChecker): void => checker.invalidate(`/virtual/main/Bad${ String.fromCharCode(0xD800) }.azeroth`)]
    ])('refuses %s, which reaches no server', (_name, use) =>
    {
        const files = new Map([['/virtual/sibling/a.azeroth', DEP('number')]]);
        let reenter = true;
        const checker = createIncrementalChecker({
            readFile: (p) =>
            {
                if (reenter)
                {
                    reenter = false;
                    use(checker);
                }
                return files.get(p.replace(/\\/g, '/'));
            }
        });
        const app = USES_DEP('../sibling/a.azeroth');
        expect(() => checker.check('/virtual/main/App.azeroth', app)).toThrow(/from inside a readFile, while a check is running/);
        expect(findings(checker.check('/virtual/main/App.azeroth', app), app)).toEqual(['azeroth/prop-type n']);
        checker.dispose();
    });
});

describe('a dependency whose markup does not compile', () =>
{
    // Markup in a hole closed by another tag, as when an author renames one: projecting the dependency throws.
    const BROKEN = 'export component Dep(props: { n: number }) {\n    <p>{ props.n > 0 ? <i>on</b> : null }</p>\n}\n';
    const app = `${ USES_DEP('./Dep.azeroth') }\n${ HANDLER('Mine') }`;
    const reader = (dep: string) => (p: string): string | undefined => (p.replace(/\\/g, '/') === '/virtual/broken/Dep.azeroth' ? dep : undefined);

    it('types its import as any, and its importer is checked', () =>
    {
        const options = { fileName: '/virtual/broken/App.azeroth', readFile: reader(BROKEN) };
        expect(findings(typeCheckModuleTS(app, options), app)).toEqual(['azeroth/handler-type count']);
        // The same importer, its dependency well formed.
        expect(findings(typeCheckModuleTS(app, { ...options, readFile: reader(DEP('number')) }), app)).toEqual(['azeroth/prop-type n', 'azeroth/handler-type count']);
    });

    it('leaves every other module of a checker holding it checking as before', () =>
    {
        const checker = createIncrementalChecker({ readFile: reader(BROKEN) });
        checker.prime(['/virtual/broken/Dep.azeroth', '/virtual/broken/Other.azeroth', '/virtual/broken/App.azeroth']);
        expect(findings(checker.check('/virtual/broken/Other.azeroth', HANDLER('Other')), HANDLER('Other'))).toEqual(['azeroth/handler-type count']);
        expect(findings(checker.check('/virtual/broken/Other.azeroth', CLEAN('Other')), CLEAN('Other'))).toEqual([]);
        expect(findings(checker.check('/virtual/broken/App.azeroth', app), app)).toEqual(['azeroth/handler-type count']);
        checker.dispose();
    });
});

describe('where a dependency is read from', () =>
{
    it('reads a package\'s module from disk without asking the reader', () =>
    {
        const dir = folder('package-module');
        mkdirSync(`${ dir }/node_modules/pkg`, { recursive: true });
        writeFileSync(`${ dir }/node_modules/pkg/Card.azeroth`, DEP('number'));
        const asked: string[] = [];
        const app = USES_DEP('pkg/Card.azeroth');
        expect(findings(typeCheckModuleTS(app, { fileName: `${ dir }/App.azeroth`, readFile: (p) => void asked.push(p.replace(/\\/g, '/')) }), app)).toEqual(['azeroth/prop-type n']);
        expect(asked.filter((p) => p.includes('/node_modules/'))).toEqual([]);
    });

    it('asks the reader for a folder whose name only holds node_modules', () =>
    {
        for (const name of ['my_node_modules', 'node_modules_old'])
        {
            const files = new Map([[`/virtual/${ name }/Dep.azeroth`, DEP('number')]]);
            const app = USES_DEP(`./${ name }/Dep.azeroth`);
            expect(findings(typeCheckModuleTS(app, { fileName: '/virtual/App.azeroth', readFile: (p) => files.get(p.replace(/\\/g, '/')) }), app), name).toEqual(['azeroth/prop-type n']);
        }
    });

    it('takes a linked package reached by its name and by its path for one package', () =>
    {
        const dir = realpathSync.native(folder('linked')).replace(/\\/g, '/');
        const lib = `${ dir }/packages/lib`;
        mkdirSync(lib, { recursive: true });
        mkdirSync(`${ dir }/node_modules`);
        writeFileSync(`${ lib }/package.json`, '{ "name": "linked", "version": "1.0.0", "main": "./box.ts" }');
        // Two copies of a class with a private member would be two types.
        writeFileSync(`${ lib }/box.ts`, 'export class Box { #size = 1; get size(): number { return this.#size; } }\n');
        writeFileSync(`${ lib }/Dep.azeroth`, "import { type Box } from './box';\nexport component Dep(props: { box: Box }) {\n    <p>x</p>\n}\n");
        symlinkSync(lib, `${ dir }/node_modules/linked`, 'junction');
        const app = (box: string): string => `import { Box } from 'linked';\nimport { Dep } from '../packages/lib/Dep.azeroth';\ncomponent App {\n    <Dep box={ ${ box } } />\n}`;
        expect(typeCheckModuleTS(app('new Box()'), { fileName: `${ dir }/app/App.azeroth` })).toEqual([]);
        expect(findings(typeCheckModuleTS(app('new Box().size'), { fileName: `${ dir }/app/App.azeroth` }), app('new Box().size'))).toEqual(['azeroth/prop-type box']);
    });

    it('takes a component of a linked package reached by its name and by its path for one module', () =>
    {
        const dir = realpathSync.native(folder('linked-component')).replace(/\\/g, '/');
        mkdirSync(`${ dir }/packages/lib`, { recursive: true });
        mkdirSync(`${ dir }/node_modules`);
        // Two copies of a class with a private member would be two types.
        writeFileSync(`${ dir }/packages/lib/Dep.azeroth`, 'export class Box { #size = 1; get size(): number { return this.#size; } }\nexport component Dep(props: { box: Box }) {\n    <p>x</p>\n}\n');
        symlinkSync(`${ dir }/packages/lib`, `${ dir }/node_modules/linked`, 'junction');
        for (const name of ['linked/Dep.azeroth', 'linked/Dep'])
        {
            const app = (box: string): string => `import { Box } from '${ name }';\nimport { Dep } from '../packages/lib/Dep.azeroth';\ncomponent App {\n    <Dep box={ ${ box } } />\n}`;
            expect(typeCheckModuleTS(app('new Box()'), { fileName: `${ dir }/app/App.azeroth` }), name).toEqual([]);
            expect(findings(typeCheckModuleTS(app('new Box().size'), { fileName: `${ dir }/app/App.azeroth` }), app('new Box().size')), name).toEqual(['azeroth/prop-type box']);
        }
    });

    it('takes a real x.ts over x.azeroth for an import without the extension', () =>
    {
        const dir = folder('real-ts');
        writeFileSync(`${ dir }/Dep.ts`, 'export function Dep(props: { n: number }): HTMLElement\n{\n    return document.createElement(\'p\');\n}\n');
        writeFileSync(`${ dir }/Dep.azeroth`, DEP('string'));
        const app = USES_DEP('./Dep');
        expect(findings(typeCheckModuleTS(app, { fileName: `${ dir }/App.azeroth` }), app)).toEqual(['azeroth/prop-type n']);
    });
});

describe('a module named the Windows way', () =>
{
    const source = HANDLER('C');

    it.skipIf(process.platform !== 'win32')('normalizes a backslashed name holding .. before its imports resolve', () =>
    {
        const files = new Map([['/proj/y/dep.azeroth', DEP('number')]]);
        const app = USES_DEP('./dep.azeroth');
        expect(findings(typeCheckModuleTS(app, { fileName: '\\proj\\x\\..\\y\\App.azeroth', readFile: (p) => files.get(p.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')) }), app)).toEqual(['azeroth/prop-type n']);
    });

    it.skipIf(process.platform !== 'win32')('refuses a module on a network share or a device, and checks the next one', () =>
    {
        for (const fileName of ['\\\\server\\share\\App.azeroth', '//server/share/App.azeroth', '\\\\?\\UNC\\server\\share\\App.azeroth'])
        {
            expect(() => typeCheckModuleTS(source, { fileName }), fileName).toThrow(/network share/);
        }
        expect(() => typeCheckModuleTS(source, { fileName: '\\\\.\\pipe\\App.azeroth' })).toThrow(/names a device/);
        expect(findings(typeCheckModuleTS(source, { fileName: '/proj/App.azeroth' }), source)).toEqual(['azeroth/handler-type count']);
    });

    it.skipIf(process.platform !== 'win32')('refuses a network-share name on a checker that checked the same text under the drive-rooted name', () =>
    {
        const checker = createIncrementalChecker();
        expect(findings(checker.check('/server/share/App.azeroth', source), source)).toEqual(['azeroth/handler-type count']);
        expect(() => checker.check('\\\\server\\share\\App.azeroth', source)).toThrow(/network share/);
        checker.dispose();
    });

    it.skipIf(process.platform !== 'win32')('checks a device-namespace name of a file on a drive as that file', () =>
    {
        const dir = folder('device').replace(/\//g, '\\');
        writeFileSync(`${ dir }\\Dep.azeroth`, DEP('number'));
        const app = USES_DEP('./Dep.azeroth');
        for (const prefix of ['\\\\?\\', '\\\\.\\', '//?/'])
        {
            expect(findings(typeCheckModuleTS(app, { fileName: `${ prefix }${ dir }\\App.azeroth` }), app), prefix).toEqual(['azeroth/prop-type n']);
        }
    });

    it('resolves the imports of a name like v:x against the working directory', () =>
    {
        const cwd = process.cwd().replace(/\\/g, '/');
        const files = new Map([[`${ cwd }/Dep.azeroth`.toLowerCase(), DEP('number')]]);
        const app = USES_DEP('./Dep.azeroth');
        expect(findings(typeCheckModuleTS(app, { fileName: 'v:Use.azeroth', readFile: (p) => files.get(p.replace(/\\/g, '/').toLowerCase()) }), app)).toEqual(['azeroth/prop-type n']);
    });
});
