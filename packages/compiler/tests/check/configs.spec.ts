// @vitest-environment node
//
// What a run says of a config: the project's own, one that cannot be read, one that stands for the projects it references,
// and those projects' own. The golden (tsc-golden.spec.ts) holds what TypeScript says of most others.
import { afterEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';

import { observed } from './observed.ts';
import { at, BAD, CARD, config, errors, project, run } from './projects.ts';

vi.mock('node:fs', async (original) => (await import('./observed.ts')).observedFs(await original()));
vi.mock('typescript7/sync', async (original) => (await import('./observed.ts')).observedApi(await original()));

const LIBRARY = { composite: true, declaration: true };
/** A class type with a private member, which a declaration file cannot write. */
const MAKE = 'export function make() { return class { private secret = 1; read() { return this.secret; } }; }\n';

afterEach(() =>
{
    observed.unreadable = undefined;
});

describe('a config that cannot be read', () =>
{
    it('is an error, as tsc has it, and not an exception', () =>
    {
        const app = project('locked', { 'tsconfig.json': config(), 'src/Card.azeroth': CARD });
        observed.unreadable = 'locked/tsconfig.json';
        expect(run(app)).toBe(`error TS5083: Cannot read file '${ app.replace(/\\/g, '/') }/tsconfig.json'.\n\nFound 1 error(s) across 0 file(s) (0 .azeroth, 0 .ts).\n`);
        expect(errors(run(app, path.join(app, 'tsconfig.json')))).toEqual(['TS5083']);
    });

    it('is a file that is missing where a project references it', () =>
    {
        const solution = { files: [], references: [{ path: './app' }, { path: './lib' }] };
        project('locked-reference', { 'tsconfig.json': solution, 'app/tsconfig.json': config(), 'app/src/Bad.azeroth': BAD, 'lib/tsconfig.json': config(), 'lib/src/Bad.azeroth': BAD });
        observed.unreadable = 'lib/tsconfig.json';
        expect(errors(run(at('locked-reference')))).toEqual(['app/src/Bad.azeroth(1,14) TS2322', expect.stringMatching(/^tsconfig\.json\(1,\d+\) TS6053$/)]);
    });

    it('is a folder of that name, which is no config', () =>
    {
        const app = project('folder-config', { 'tsconfig.json/note.txt': 'x', 'src/Bad.azeroth': BAD });
        expect(errors(run(app))).toEqual(['src/Bad.azeroth(1,14) TS2322']);
        expect(errors(run(app, app))).toEqual(['TS5081']);
        project('folder-reference', { 'tsconfig.json': { files: [], references: [{ path: './a.json' }] }, 'a.json/note.txt': 'x' });
        expect(errors(run(at('folder-reference')))).toEqual([expect.stringMatching(/^tsconfig\.json\(1,\d+\) TS6053$/)]);
    });

    it('is a component', () =>
    {
        const app = project('component-config', { 'tsconfig.json': config(), 'src/Bad.azeroth': BAD });
        expect(errors(run(app, path.join(app, 'src', 'Bad.azeroth')))).toEqual(['TS5083']);
    });
});

describe('a config that stands for the projects it references', () =>
{
    const under = { 'app/tsconfig.json': config(), 'app/src/Card.azeroth': CARD };
    const references = [{ path: './app' }];

    it.each([
        ['an option there is not', { compilerOptions: { stricct: true }, files: [], references }, /^tsconfig\.json\(1,\d+\) TS5025$/],
        ['an option TypeScript 7 removed', { compilerOptions: { baseUrl: '.' }, files: [], references }, /^tsconfig\.json\(1,\d+\) TS5102$/],
        ['a syntax error', '{ "files": [], "references": [{ "path": "./app" }], }}', /^tsconfig\.json\(1,\d+\) TS1012$/],
        ['a base that is missing', { extends: './gone.json', files: [], references }, /^TS5083$/]
    ])('has its own errors said: %s', (what, own, error) =>
    {
        expect(errors(run(project(`solution-${ what.replace(/\W+/g, '-') }`, { ...under, 'tsconfig.json': own })))).toEqual([expect.stringMatching(error)]);
    });

    it('needs no project it references to be composite', () =>
    {
        expect(run(project('solution-plain', { ...under, 'tsconfig.json': { files: [], references } }))).toBe('Checked 1 file(s) (1 .azeroth, 0 .ts); no type errors.\n');
    });
});

describe('a project that is referenced', () =>
{
    it.each([
        ['one that is not composite', { 'base/tsconfig.json': config(), 'base/src/index.ts': 'export const base = 1;\n' }, 'TS6306'],
        ['one that is missing', {}, 'TS6053']
    ])('has the errors in what it references itself placed in its own config: %s', (what, files, code) =>
    {
        const name = `reference-${ what.replace(/\W+/g, '-') }`;
        project(name, {
            ...files,
            'ui/tsconfig.json': config(LIBRARY, { references: [{ path: '../base' }] }), 'ui/src/index.ts': 'export const ui = 1;\n',
            'web/tsconfig.json': config({}, { references: [{ path: '../ui' }] }), 'web/src/Page.azeroth': CARD
        });
        const printed = run(at(name), at(name, 'web'));
        expect(errors(printed)).toEqual([expect.stringMatching(new RegExp(`^ui/tsconfig\\.json\\(1,\\d+\\) ${ code }$`))]);
        expect(printed).not.toContain('azeroth-tsc');
    });

    it('answers for its files at every distance', () =>
    {
        project('chain', {
            'base/tsconfig.json': config(LIBRARY), 'base/src/Bad.azeroth': `${ BAD }export default component Bad()\n{\n    <p>x</p>\n}\n`,
            'ui/tsconfig.json': config(LIBRARY, { references: [{ path: '../base' }] }), 'ui/src/index.ts': "export { default as Bad } from '../../base/src/Bad.azeroth';\n",
            'web/tsconfig.json': config(LIBRARY, { references: [{ path: '../ui' }] }), 'web/src/Page.azeroth': "import { Bad } from '../../ui/src/index.ts';\nexport default component Page()\n{\n    <Bad />\n}\n"
        });
        expect(errors(run(at('chain'), at('chain', 'web')))).toEqual(['base/src/Bad.azeroth(1,14) TS2322']);
    });

    it('answers for what its components declare', () =>
    {
        const files = {
            'ui/tsconfig.json': config(LIBRARY), 'ui/src/Card.azeroth': `${ MAKE }${ CARD }`,
            'web/src/Page.azeroth': "import Card from '../../ui/src/Card.azeroth';\nexport default component Page()\n{\n    <Card label=\"x\" />\n}\n"
        };
        project('declares', { ...files, 'web/tsconfig.json': config({}, { references: [{ path: '../ui' }] }) });
        expect(errors(run(at('declares'), at('declares', 'web')))).toEqual(['ui/src/Card.azeroth(1,17) TS4094']);
        // The project that references it says nothing of it, and asks for no declarations of its own.
        project('declares', { 'web/tsconfig.json': config() });
        expect(errors(run(at('declares'), at('declares', 'web')))).toEqual([]);
    });
});

describe('what a config lists', () =>
{
    it('may be named without its ending', () =>
    {
        const files = { 'src/Card.azeroth': CARD, 'src/main.ts': "import Card from './Card.azeroth';\nexport const card = Card;\n" };
        const app = project('no-ending', { ...files, 'tsconfig.json': config({}, { include: undefined, files: ['src/main'] }) });
        expect(run(app)).toBe('Checked 2 file(s) (1 .azeroth, 1 .ts); no type errors.\n');
        project('no-ending', { 'src/main.ts': BAD });
        expect(errors(run(app))).toEqual(['src/main.ts(1,14) TS2322']);
        project('no-ending', { 'src/Card.azeroth': BAD, 'tsconfig.json': config({}, { include: undefined, files: ['src/Card'] }) });
        const component = run(app);
        expect(errors(component)).toEqual(['src/Card.azeroth(1,14) TS2322']);
        expect(component).toContain('across 1 file(s) (1 .azeroth, 0 .ts)');
        project('no-ending', { 'tsconfig.json': config({}, { include: undefined, files: ['src/gone'] }) });
        expect(errors(run(app))).toHaveLength(1);
        project('no-ending', { 'src/plain.js': "/** @type {number} */\nexport const plain = 'x';\n", 'tsconfig.json': config({ allowJs: true, checkJs: true }, { include: undefined, files: ['src/plain'] }) });
        expect(errors(run(app))).toEqual(['src/plain.js(2,14) TS2322']);
    });

    it('is missing once, in a folder whose name holds an apostrophe too', () =>
    {
        const listed = { 'tsconfig.json': config({}, { include: undefined, files: ['src/Card.azeroth', 'src/Gone.azeroth'] }), 'src/Card.azeroth': CARD };
        for (const name of ['obrien', "O'Brien"])
        {
            const printed = run(project(name, listed));
            expect(errors(printed), name).toEqual(['TS6053']);
            expect(printed, name).toContain(`${ name }/src/Gone.azeroth' not found`);
        }
    });
});

describe('the options a program is checked under', () =>
{
    it('leave no library to check with under noLib', () =>
    {
        expect(run(project('no-lib', { 'tsconfig.json': config({ noLib: true, lib: undefined }), 'src/Card.azeroth': CARD }))).toContain('error TS2318: Cannot find global type');
    });

    it('are the newest library\'s in a folder without a config', () =>
    {
        expect(run(project('newest', { 'New.azeroth': `export const now = Temporal.Now.instant();\n${ CARD }` }))).toBe('Checked 1 file(s) (1 .azeroth, 0 .ts); no type errors.\n');
    });

    it('bring no other error of the project\'s config when the check\'s own has one', () =>
    {
        expect(errors(run(project('like', { 'tsconfig.json': config({ declarationMap: true, allowImportingTsExtensions: true }), 'src/Card.azeroth': CARD })))).toEqual([expect.stringMatching(/TS5069$/)]);
    });

    it('ask what a declaration file could not say under composite, where only a warning stands beside it too', () =>
    {
        expect(errors(run(project('composite', { 'tsconfig.json': config({ composite: true }), 'src/make.ts': MAKE })))).toEqual(['src/make.ts(1,17) TS4094']);
        const warned = run(project('warned', { 'tsconfig.json': config({ declaration: true }), 'src/make.ts': MAKE, 'src/Warn.azeroth': 'export default component Warn()\n{\n    <p>{1}</p>\n}\n' }));
        expect(warned).toContain('src/Warn.azeroth(3,8): warning');
        expect(errors(warned)).toEqual(['src/make.ts(1,17) TS4094']);
    });
});
