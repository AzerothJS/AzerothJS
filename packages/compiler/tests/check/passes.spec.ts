// @vitest-environment node
//
// A pass of azeroth-tsc --watch answers what a fresh run answers. One session over one project: each step edits files, the
// tsconfig, the config it extends, a link or an installed package, and names what is wrong afterwards, so a pass that keeps
// anything of the pass before it, or a server that does, fails here.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { runTsc, watchTsc, type TscWatcher } from '../../src/check/tsc.ts';

const OPTIONS = { strict: true, module: 'esnext', moduleResolution: 'bundler', target: 'es2022', lib: ['es2022', 'dom'], types: [] };
const CARD = (type: string): string => `export default component Card(props: { label: ${ type } })\n{\n    <p>{ props.label }</p>\n}\n`;
const WRONG = "export const wrong: number = 'x';\n";

let base: string;
let app: string;
let watcher: TscWatcher;
let printed = '';

const put = (file: string, content: string | object): void =>
{
    const at = path.join(base, file);
    mkdirSync(path.dirname(at), { recursive: true });
    writeFileSync(at, typeof content === 'string' ? content : JSON.stringify(content));
};
const link = (target: string): void => symlinkSync(path.join(base, target), path.join(app, 'src', 'link'), 'junction');
const unlink = (): void => unlinkSync(path.join(app, 'src', 'link'));
const move = (from: string, to: string): void => renameSync(path.join(app, from), path.join(app, to));
const remove = (file: string): void => rmSync(path.join(app, file), { recursive: true });

beforeAll(() =>
{
    base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'azeroth-passes-')));
    app = path.join(base, 'app');
    put('base.json', { compilerOptions: OPTIONS });
    put('app/tsconfig.json', { extends: '../base.json', include: ['src'] });
    put('app/src/Card.azeroth', CARD('string'));
    put('app/src/use.ts', "import Card from './Card.azeroth';\nexport const card = Card({ label: 'x' });\n");
    put('one/one.ts', WRONG);
    put('two/two.ts', WRONG);
    watcher = watchTsc({ cwd: app, write: (text) =>
    {
        printed += text;
    } });
});

afterAll(() =>
{
    watcher.close();
    rmSync(base, { recursive: true, force: true });
});

/** What a pass found, as `file code`, or the line it failed with. */
const found = (output: string): string[] => output.split('\n').flatMap((line) =>
{
    const [, file, code] = /^(?:(.+?)\(\d+,\d+\): )?error (TS\d+): /.exec(line) ?? [];
    return code === undefined ? line.includes('check failed') ? [line] : [] : [file === undefined ? code : `${ file } ${ code }`];
}).sort();

const STEPS: [label: string, edit: () => void, wrong: string[]][] = [
    ['nothing changes', () => undefined, []],
    ['a .ts file is created', () => put('app/src/bad.ts', WRONG), ['src/bad.ts TS2322']],
    ['it is edited', () => put('app/src/bad.ts', "export const a: string = 1;\nexport const b: string = missing;\n"), ['src/bad.ts TS2304', 'src/bad.ts TS2322']],
    ['it is renamed', () => move('src/bad.ts', 'src/worse.ts'), ['src/worse.ts TS2304', 'src/worse.ts TS2322']],
    ['it is deleted', () => remove('src/worse.ts'), []],
    ['nothing changes after a deletion', () => undefined, []],
    ['a component is created', () => put('app/src/Bad.azeroth', WRONG), ['src/Bad.azeroth TS2322']],
    ['it is renamed', () => move('src/Bad.azeroth', 'src/Worse.azeroth'), ['src/Worse.azeroth TS2322']],
    ['it is deleted', () => remove('src/Worse.azeroth'), []],
    ['a component others use changes its props', () => put('app/src/Card.azeroth', CARD('number')), ['src/use.ts TS2322']],
    ['it changes them back', () => put('app/src/Card.azeroth', CARD('string')), []],
    ['a component others use is deleted', () => remove('src/Card.azeroth'), ['src/use.ts TS2307']],
    ['it comes back', () => put('app/src/Card.azeroth', CARD('string')), []],
    ['a folder is created', () => put('app/src/deep/d.ts', WRONG), ['src/deep/d.ts TS2322']],
    ['the folder is renamed', () => move('src/deep', 'src/deeper'), ['src/deeper/d.ts TS2322']],
    ['the folder is deleted', () => remove('src/deeper'), []],
    ['a file only strict refuses is created', () => put('app/src/any.ts', 'export function any(a) { return a; }\n'), ['src/any.ts TS7006']],
    ['the extended config turns strict off', () => put('base.json', { compilerOptions: { ...OPTIONS, strict: false } }), []],
    ['the tsconfig turns it on', () => put('app/tsconfig.json', { extends: '../base.json', compilerOptions: { strict: true }, include: ['src'] }), ['src/any.ts TS7006']],
    ['the tsconfig excludes the file', () => put('app/tsconfig.json', { extends: '../base.json', compilerOptions: { strict: true }, include: ['src'], exclude: ['src/any.ts'] }), []],
    ['the tsconfig takes it in again', () => put('app/tsconfig.json', { extends: '../base.json', include: ['src', 'src/any.ts'], compilerOptions: { strict: true } }), ['src/any.ts TS7006']],
    ['the file goes', () => remove('src/any.ts'), []],
    ['the tsconfig names an option there is not', () => put('app/tsconfig.json', { extends: '../base.json', compilerOptions: { strct: true }, include: ['src'] }), ['tsconfig.json TS5025']],
    ['the tsconfig does not parse', () => put('app/tsconfig.json', '{ "extends": "../base.json", "include": ["src"]'), ['tsconfig.json TS1005']],
    ['the tsconfig is mended', () => put('app/tsconfig.json', { extends: '../base.json', include: ['src'] }), []],
    ['a folder is linked in', () => link('one'), ['src/link/one.ts TS2322']],
    ['the link leads elsewhere', () =>
    {
        unlink();
        link('two');
    }, ['src/link/two.ts TS2322']],
    ['the link goes', () => unlink(), []],
    ['a package that is not installed is imported', () => put('app/src/pkg.ts', "import { value } from 'pkg';\nexport const n: number = value;\n"), ['src/pkg.ts TS2307']],
    ['it is installed', () =>
    {
        put('app/node_modules/pkg/package.json', { name: 'pkg', types: './index.d.ts' });
        put('app/node_modules/pkg/index.d.ts', 'export declare const value: string;\n');
    }, ['src/pkg.ts TS2322']],
    ['its declarations change', () => put('app/node_modules/pkg/index.d.ts', 'export declare const value: number;\n'), []],
    ['its manifest names other declarations', () =>
    {
        put('app/node_modules/pkg/other.d.ts', 'export declare const value: boolean;\n');
        put('app/node_modules/pkg/package.json', { name: 'pkg', types: './other.d.ts' });
    }, ['src/pkg.ts TS2322']],
    ['it is uninstalled', () => remove('node_modules'), ['src/pkg.ts TS2307']],
    ['the import goes', () => remove('src/pkg.ts'), []],
    ['a global is declared', () =>
    {
        put('app/src/globals.d.ts', 'declare const GLOBAL: string;\n');
        put('app/src/global.ts', 'export const g: number = GLOBAL;\n');
    }, ['src/global.ts TS2322']],
    ['its type changes', () => put('app/src/globals.d.ts', 'declare const GLOBAL: number;\n'), []],
    ['every source goes', () =>
    {
        remove('src');
        mkdirSync(path.join(app, 'src'));
    }, ['TS18003']],
    ['one comes back', () => put('app/src/Back.azeroth', WRONG), ['src/Back.azeroth TS2322']],
    ['the tsconfig goes', () => remove('tsconfig.json'), ['src/Back.azeroth TS2322']],
    ['the tsconfig comes back and leaves the file out', () =>
    {
        put('app/src/fine.ts', 'export const fine = 1;\n');
        put('app/tsconfig.json', { extends: '../base.json', files: ['src/fine.ts'] });
    }, []]
];

describe('a pass of azeroth-tsc --watch', () =>
{
    it('starts from a clean project', () =>
    {
        expect(found(printed)).toEqual([]);
        expect(printed).toContain('Checked 2 file(s) (1 .azeroth, 1 .ts); no type errors.');
    });

    it.each(STEPS)('answers as a fresh run when %s', { timeout: 60_000 }, (_label, edit, wrong) =>
    {
        edit();
        printed = '';
        watcher.recheck();
        const pass = printed.replace(/^\n\[azeroth-tsc\] checking\.\.\.\n/, '');
        expect(found(pass)).toEqual(wrong);
        let fresh = '';
        runTsc({ cwd: app, write: (text) =>
        {
            fresh += text;
        } });
        // A warning about the project is printed once a session, until it changes.
        const lines = (output: string): string[] => output.split('\n').filter((line) => !/^(?:warning: |  )/.test(line));
        expect(lines(pass)).toEqual(lines(fresh));
    });
});
