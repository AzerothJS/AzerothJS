// @vitest-environment node
//
// What a run of azeroth-tsc does around its answer: where the checked directory may lie and how it may be spelled, that a
// project cannot make it run code, and that it leaves nothing on the type-check server. What it prints for a project is
// the golden's (tsc-golden.spec.ts), what it says of a config is configs.spec.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

import { watchTsc } from '../../src/check/tsc.ts';
import { observed } from './observed.ts';
import { at, BAD, CARD, config, errors, link, OPTIONS, project, run } from './projects.ts';

vi.mock('node:fs', async (original) => (await import('./observed.ts')).observedFs(await original()));
vi.mock('typescript/sync', async (original) => (await import('./observed.ts')).observedApi(await original()));

describe('the checked directory', () =>
{
    afterEach(() =>
    {
        vi.restoreAllMocks();
    });

    /** What a command prints that is started in a folder without naming one to check. */
    const from = (folder: string, named: string): string =>
    {
        vi.spyOn(process, 'cwd').mockReturnValue(folder);
        return run(undefined, named);
    };

    it('is not the only one where a config is named: components are read in its folder too', () =>
    {
        project('apart', { 'here/note.txt': 'x', 'other/tsconfig.json': config(), 'other/src/Bad.azeroth': BAD, 'other/src/fine.ts': 'export const fine = 1;\n' });
        for (const named of ['../other', '../other/tsconfig.json', at('apart', 'other')])
        {
            expect(errors(from(at('apart', 'here'), named)), named).toEqual(['../other/src/Bad.azeroth(1,14) TS2322']);
        }
    });

    it('is the only one where it is named itself, whatever its config takes in', () =>
    {
        const files = { 'here/src/Bad.azeroth': BAD, 'other/src/Bad.azeroth': BAD, 'other/tsconfig.json': config({}, { include: ['src', '../here/src'] }), 'tsconfig.json': config({}, { include: ['here', 'other'] }) };
        project('limited', files);
        for (const named of ['other', '.'])
        {
            expect(errors(run(at('limited', 'here'), at('limited', named))), named).toEqual(['src/Bad.azeroth(1,14) TS2322']);
        }
    });

    it('holds what a config kept beside it takes in', () =>
    {
        project('kept-apart', { 'config/tsconfig.app.json': config({}, { include: ['../app/src'] }), 'app/src/Bad.azeroth': BAD, 'app/src/fine.ts': 'export const fine = 1;\n' });
        for (const named of ['../config/tsconfig.app.json', at('kept-apart', 'config', 'tsconfig.app.json')])
        {
            expect(errors(from(at('kept-apart', 'app'), named)), named).toEqual(['src/Bad.azeroth(1,14) TS2322']);
        }
    });

    it('and the folder of a config elsewhere are both checked where that takes in both', () =>
    {
        project('both', { 'other/tsconfig.json': config({}, { include: ['src', '../here/src'] }), 'other/src/Bad.azeroth': BAD, 'here/src/Bad.azeroth': BAD });
        expect(errors(from(at('both', 'here'), '../other'))).toEqual(['src/Bad.azeroth(1,14) TS2322', '../other/src/Bad.azeroth(1,14) TS2322']);
        // A file of one is enough to take the other in.
        project('one-file', { 'e2e/tsconfig.json': config({}, { include: ['.'] }), 'e2e/Bad.azeroth': BAD, 'e2e/main.ts': "export { default } from '../here/src/Card.azeroth';\n", 'here/src/Card.azeroth': CARD });
        expect(errors(from(at('one-file', 'here'), '../e2e'))).toEqual(['../e2e/Bad.azeroth(1,14) TS2322']);
    });

    it('and the folder of a config elsewhere have what is left out named, each where the config takes in something of it', () =>
    {
        const leftOut = (name: string, include: string[]): string[] =>
        {
            project(name, { 'other/tsconfig.json': config({}, { include }), 'other/src/main.ts': 'export {};\n', 'other/Theirs.azeroth': CARD, 'here/src/main.ts': 'export {};\n', 'here/env.d.ts': 'declare const env: string;\n', 'here/Ours.azeroth': CARD });
            return from(at(name, 'here'), '../other').split('\n').filter((line) => line.startsWith('  '));
        };
        expect(leftOut('left-out-there', ['src'])).toEqual(['  ../other/Theirs.azeroth']);
        expect(leftOut('left-out-env', ['src', '../here/env.d.ts'])).toEqual(['  ../other/Theirs.azeroth']);
        expect(leftOut('left-out-both', ['src', '../here/src'])).toEqual(['  Ours.azeroth', '  ../other/Theirs.azeroth']);
        expect(leftOut('left-out-here', ['../here/src/**/*.ts'])).toEqual(['  Ours.azeroth']);
    });

    it('and the folder of the config are read from wherever the config is named', () =>
    {
        const app = project('around', { 'tsconfig.json': config(), 'src/Bad.azeroth': BAD, 'src/deep/note.txt': 'x', 'src/deep/Bad.azeroth': BAD, 'Left.azeroth': CARD });
        const [bad, deep] = ['src/Bad.azeroth(1,14) TS2322', 'src/deep/Bad.azeroth(1,14) TS2322'];
        expect(errors(from(at('around', '..'), 'around'))).toEqual([`around/${ bad }`, `around/${ deep }`]);
        expect(errors(from(app, 'tsconfig.json'))).toEqual([bad, deep]);
        const below = from(at('around', 'src', 'deep'), '../../tsconfig.json');
        expect(errors(below)).toEqual(['../Bad.azeroth(1,14) TS2322', 'Bad.azeroth(1,14) TS2322']);
        expect(below).toContain('leaves out 1 .azeroth file(s), which were not checked:\n  ../../Left.azeroth\n');
        // The same config, found and not named, opens nothing outside the directory.
        vi.spyOn(process, 'cwd').mockReturnValue(at('around', 'src', 'deep'));
        expect(errors(run(undefined))).toEqual(['Bad.azeroth(1,14) TS2322']);
    });

    it('may lie in a node_modules folder itself', () =>
    {
        // Only a package installed below it is somebody else's.
        const app = project('home/node_modules/app', {
            'tsconfig.json': { compilerOptions: OPTIONS, files: ['main.ts'] },
            'main.ts': "import './Bad.azeroth';\nimport './node_modules/kit/Theirs.azeroth';\n",
            'Bad.azeroth': BAD,
            'node_modules/kit/Theirs.azeroth': BAD
        });
        expect(run(app)).toBe("Bad.azeroth(1,14): error TS2322: Type 'string' is not assignable to type 'number'.\n\nFound 1 error(s) across 2 file(s) (1 .azeroth, 1 .ts).\n");
        // So may the folder of a config that is named.
        project('home', { 'here/note.txt': 'x' });
        expect(errors(from(at('home', 'here'), '../node_modules/app'))).toEqual(['../node_modules/app/Bad.azeroth(1,14) TS2322']);
    });

    it('may hold a link that leads back up, beside a component', { timeout: 60_000 }, () =>
    {
        const app = project('loop', { 'tsconfig.json': config(), 'src/Card.azeroth': CARD, 'src/deep/Deep.azeroth': CARD });
        link('loop/src/deep/loop', 'loop/src');
        expect(run(app)).toBe('Checked 2 file(s) (2 .azeroth, 0 .ts); no type errors.\n');
    });

    it('may hold a link that leads nowhere, and a folder named like a component', () =>
    {
        const app = project('odd', { 'tsconfig.json': config(), 'src/Card.azeroth': CARD, 'src/X.azeroth/inner.ts': BAD });
        link('odd/src/gone', 'nowhere');
        const printed = run(app);
        expect(errors(printed)).toEqual(['src/X.azeroth/inner.ts(1,14) TS2322']);
        expect(printed).toContain('across 2 file(s) (1 .azeroth, 1 .ts)');
    });

    it.each([
        ['lies in a node_modules folder and is named through a link outside it', 'lies/node_modules/app', 'named-by-link'],
        ['is named through a link in a node_modules folder and lies outside it', 'lies-outside', 'links/node_modules/app']
    ])('holds its own components and those of a linked package: %s', (_what, real, named) =>
    {
        project(real, {
            'tsconfig.json': { compilerOptions: OPTIONS, files: ['main.ts'] }, 'main.ts': "import '@acme/ui/Bad.azeroth';\nimport './Own.azeroth';\n",
            'Own.azeroth': BAD, 'packages/ui/package.json': { name: '@acme/ui' }, 'packages/ui/Bad.azeroth': BAD
        });
        link(`${ real }/node_modules/@acme/ui`, `${ real }/packages/ui`);
        link(named, real);
        expect(errors(run(at(named))).map((error) => error.replace(/^.*\//, '')).toSorted()).toEqual(['Bad.azeroth(1,14) TS2322', 'Own.azeroth(1,14) TS2322']);
    });

    it('shows no component that is itself a link to one outside', (context) =>
    {
        const outside = project('elsewhere', { 'Secret.azeroth': BAD });
        const app = project('file-link', { 'tsconfig.json': config(), 'src/Card.azeroth': CARD });
        try
        {
            symlinkSync(path.join(outside, 'Secret.azeroth'), path.join(app, 'src', 'Linked.azeroth'), 'file');
        }
        catch
        {
            context.skip('this account may not link files');
        }
        expect(run(app)).toBe('Checked 1 file(s) (1 .azeroth, 0 .ts); no type errors.\n');
    });

    it.runIf(process.platform === 'win32')('is the same under a device name', () =>
    {
        const app = project('device', { 'tsconfig.json': config(), 'src/Card.azeroth': CARD, 'src/Bad.azeroth': BAD });
        const plain = run(app);
        expect(plain).toContain('src/Bad.azeroth(1,14): error TS2322');
        for (const prefix of ['\\\\?\\', '\\\\.\\'])
        {
            expect(run(`${ prefix }${ app }`)).toBe(plain);
            expect(run(app, `${ prefix }${ path.join(app, 'tsconfig.json') }`)).toBe(plain);
        }
    });

    it.runIf(process.platform === 'win32')('and its config may not lie on a network share, which is not asked', () =>
    {
        // TypeScript 7 reads nothing there. No such host is known, so to ask for one would take seconds.
        const share = '\\\\host.invalid\\share\\app';
        const started = performance.now();
        expect(run(share)).toBe(`error TS5116: Network path '${ share.replace(/\\/g, '/') }' is not supported.\n\nFound 1 error(s) across 0 file(s) (0 .azeroth, 0 .ts).\n`);
        expect(run(at(), `${ share }\\tsconfig.json`)).toContain('error TS5116: Network path ');
        expect(performance.now() - started).toBeLessThan(1000);
    });
});

describe('what a run prints', () =>
{
    it('is in the order of the files, not of the program', () =>
    {
        const app = project('sorted', {
            'tsconfig.json': { compilerOptions: OPTIONS, files: ['src/a.ts'] }, 'src/a.ts': "import './z/Z.azeroth';\nimport './b/B.azeroth';\nexport const a: number = 'x';\n",
            'src/z/Z.azeroth': BAD, 'src/b/B.azeroth': BAD
        });
        expect(errors(run(app))).toEqual(['src/a.ts(3,14) TS2322', 'src/b/B.azeroth(1,14) TS2322', 'src/z/Z.azeroth(1,14) TS2322']);
    });

    it('places a syntax error behind a lone surrogate in a component that is checked again', () =>
    {
        const text = "const half = '\ud800';\nexport component Card(props: { label: string }) { <p>{ props.label + half }</p> }\nexport default component App()\n{\n    <Card data-id=\"y\" />\n}\n";
        const app = project('lone', { 'tsconfig.json': config(), 'src/Card.azeroth': Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(text, 'utf16le')]) });
        expect(errors(run(app))).toEqual(['src/Card.azeroth(5,6) TS2741']);
    });
});

describe('the warning about components a config leaves out', () =>
{
    it('names nothing beside a project that is checked from a folder above it', () =>
    {
        const root = project('beside', { 'web/tsconfig.json': config(), 'web/src/Card.azeroth': CARD, 'web/old/Left.azeroth': BAD, 'other/src/Theirs.azeroth': BAD });
        expect(run(root, at('beside', 'web'))).toBe('warning: web/tsconfig.json leaves out 1 .azeroth file(s), which were not checked:\n  web/old/Left.azeroth\nChecked 1 file(s) (1 .azeroth, 0 .ts); no type errors.\n');
    });

    it('takes a folder with a config of its own for one place, although a file of it is checked', () =>
    {
        const root = project('partly', { 'tsconfig.json': config(), 'src/App.azeroth': "import '../ui/src/Used.azeroth';\n", 'ui/tsconfig.json': config(), 'ui/src/Used.azeroth': CARD, 'ui/src/More.azeroth': CARD });
        expect(run(root)).toContain('\n  ui/ (1, under another tsconfig.json)\n');
    });

    it('names no .ts file that is only named like a component', () =>
    {
        expect(run(project('twin-only', { 'tsconfig.json': config(), 'src/Card.azeroth': CARD, 'other/Real.azeroth.ts': BAD }))).toBe('Checked 1 file(s) (1 .azeroth, 0 .ts); no type errors.\n');
    });
});

describe('a config whose patterns match nothing', () =>
{
    it('is named with its patterns as it has them', () =>
    {
        const app = project('nothing', { 'tsconfig.json': { compilerOptions: OPTIONS, include: ['src/*.azeroth', 'lib'], exclude: ['old/*.azeroth'] }, 'Card.azeroth': CARD });
        expect(run(app)).toMatch(/error TS18003: No inputs were found in config file '[^']*\/nothing\/tsconfig\.json'\. Specified 'include' paths were '\["src\/\*\.azeroth","lib"\]' and 'exclude' paths were '\["old\/\*\.azeroth"\]'\.$/m);
    });
});

describe('a project that names a program to run', () =>
{
    it('does not have it started', { timeout: 60_000 }, () =>
    {
        const marker = at('mapper-ran');
        const mapping = (...extensions: string[]): object => ({ compilerOptions: { ...OPTIONS, noEmit: true }, include: ['src'], contentMappers: [{ package: './mapper', extensions }] });
        const app = project('mapper', {
            'tsconfig.json': mapping('.azeroth'),
            'mapper/package.json': { name: 'mapper', version: '1.0.0', typescript: { contentMapper: { exec: ['node', './run.cjs'], extensions: ['.azeroth', '.other'] } } },
            'mapper/run.cjs': `require('node:fs').writeFileSync(${ JSON.stringify(marker) }, '');\n`,
            'src/Card.azeroth': CARD,
            'src/data.other': 'x'
        });
        // Components need no mapper here, so one that is there for another tool is no error.
        expect(run(app)).toBe('Checked 1 file(s) (1 .azeroth, 0 .ts); no type errors.\n');
        project('mapper', { 'tsconfig.json': mapping('.other') });
        expect(run(app)).toMatch(/^error TS18068: Content mappers require /);
        expect(existsSync(marker)).toBe(false);
        // TypeScript's own command starts it when it is told to: the marker would have been seen.
        const tsc = path.join(path.dirname(createRequire(import.meta.url).resolve('typescript/package.json')), 'bin', 'tsc');
        spawnSync(process.execPath, [tsc, '-p', app, '--runExternalCode'], { cwd: app });
        expect(existsSync(marker)).toBe(true);
    });
});

describe('another typescript in the project itself', () =>
{
    it('is not loaded', () =>
    {
        // It is another version than the compiler was written for, and code of the project besides.
        const mark = at('own-typescript-loaded');
        const app = project('own-typescript', {
            'tsconfig.json': config(), 'src/Card.azeroth': CARD,
            'node_modules/typescript/package.json': { name: 'typescript', version: '6.0.0', exports: { '.': './loaded.cjs', './*': './loaded.cjs' } },
            'node_modules/typescript/loaded.cjs': `require('node:fs').writeFileSync(${ JSON.stringify(mark) }, '');\n`
        });
        expect(run(app)).toBe('Checked 1 file(s) (1 .azeroth, 0 .ts); no type errors.\n');
        expect(existsSync(mark)).toBe(false);
        // It would have been seen.
        createRequire(path.join(app, 'any.js'))('typescript/sync');
        expect(existsSync(mark)).toBe(true);
    });
});

describe('the type-check server after a run', () =>
{
    /** How many snapshots the server was made to take, and how many of them were released. */
    const snapshots = (): { taken: number; released: number } => ({
        taken: observed.requests.filter((method) => method === 'createSnapshot' || method === 'updateSnapshot').length,
        released: observed.requests.filter((method) => method === 'release').length
    });

    // A second check, a referenced project and an error in the config's own options each take a snapshot of their own.
    const files = {
        'tsconfig.json': { compilerOptions: { ...OPTIONS, baseUrl: '.' }, include: ['src'], references: [{ path: './lib' }] },
        'src/Card.azeroth': CARD,
        'src/App.azeroth': `import Card from './Card.azeroth';\nimport { Used } from '../lib/Used.azeroth';\nexport default component App()\n{\n    <div><Card label="x" data-id="y" /><Used /></div>\n}\n`,
        'lib/tsconfig.json': { compilerOptions: { ...OPTIONS, composite: true } },
        'lib/Used.azeroth': 'export component Used()\n{\n    <p>x</p>\n}\n'
    };

    it('holds no snapshot', { timeout: 60_000 }, () =>
    {
        const app = project('released', files);
        observed.requests.length = 0;
        expect(run(app)).toMatch(/^tsconfig\.json\(1,\d+\): error TS5102: /);
        const { taken, released } = snapshots();
        expect(taken).toBeGreaterThan(3);
        expect(released).toBe(taken);
    });

    it('holds the last snapshot of a watch, until it is closed', { timeout: 60_000 }, () =>
    {
        const app = project('watched', files);
        observed.requests.length = 0;
        const watcher = watchTsc({ cwd: app, write: () => undefined });
        const held = [1, 2, 3].map(() =>
        {
            watcher.recheck();
            const { taken, released } = snapshots();
            return taken - released;
        });
        watcher.close();
        expect(held).toEqual([1, 1, 1]);
        const { taken, released } = snapshots();
        expect(released).toBe(taken);
    });
});
