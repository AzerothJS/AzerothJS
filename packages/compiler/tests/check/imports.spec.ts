// @vitest-environment node
//
// How TypeScript finds a component that a file imports. It is shown one under names of the check's own, and what some of them
// hold is a re-export: whichever stands between the two, a wrong import is an error where tsc makes it one.
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { at, config, errors, link, project, run } from './projects.ts';

const NODE = { module: 'nodenext', moduleResolution: 'nodenext' };
const named = (name: string): string => `export component ${ name }(props: { count: number })\n{\n    <p>{ props.count }</p>\n}\n`;
const COUNTED = named('Card').replace('export', 'export default');
/** Wrong in its argument, where the component's type is known. */
const use = (from: string): string => `import Card from '${ from }';\nexport const card = Card({ count: 'x' });\n`;

/** The ways TypeScript can look for a component, and the files that make it. */
const WAYS: [way: string, options: object, files: Record<string, object>][] = [
    ['as a bundler does', {}, {}],
    ['as a bundler does, in a package that exports its files', {}, { 'package.json': { name: 'app', exports: { './*': './src/*' } } }],
    ['as Node does, from an ES module', NODE, { 'package.json': { type: 'module' } }],
    ['as Node does, from a CommonJS module', NODE, { 'package.json': { name: 'app' } }],
    ['as Node 16 does', { module: 'node16', moduleResolution: 'node16' }, { 'package.json': { type: 'module' } }],
    ['as Node does by the module kind alone', { module: 'node20', moduleResolution: undefined }, { 'package.json': { type: 'module' } }]
];

describe.each(WAYS)('a component looked for %s', (way, options, files) =>
{
    const name = way.replace(/\W+/g, '-');

    it('has the types it is written with', () =>
    {
        const app = project(`typed-${ name }`, { ...files, 'tsconfig.json': config(options), 'src/Card.azeroth': COUNTED, 'src/use.ts': use('./Card.azeroth') });
        expect(errors(run(app))).toEqual(['src/use.ts(2,28) TS2322']);
    });

    it('is named by itself in a message', () =>
    {
        const app = project(`message-${ name }`, { ...files, 'tsconfig.json': config(options), 'src/Card.azeroth': COUNTED, 'src/use.ts': "import * as all from './Card.azeroth';\nexport const wrong: number = all;\n" });
        expect(run(app)).toMatch(/typeof import\("[^"]*\/src\/Card\.azeroth"\)/);
    });

    it('has a default export only where it is written', () =>
    {
        const app = project(`default-${ name }`, {
            ...files,
            'tsconfig.json': config(options),
            'src/Home.azeroth': named('Home'),
            'src/index.ts': "export { default as Home } from './Home.azeroth';\n",
            'src/routes.ts': "import Home from './Home.azeroth';\nexport const routes = [{ path: '/', component: Home as unknown }];\n"
        });
        const printed = run(app);
        expect(errors(printed).map((error) => error.replace(/ TS\d+$/, ''))).toEqual(['src/index.ts(1,10)', 'src/routes.ts(1,8)']);
        // Whatever the file was found by, the message names the one there is.
        expect(printed).toMatch(/Home\.azeroth"/);
        expect(printed).not.toContain('.d.azeroth');
    });

    it('goes through a barrel with others', () =>
    {
        const app = project(`barrel-${ name }`, {
            ...files,
            'tsconfig.json': config(options),
            'src/A.azeroth': named('A'),
            'src/B.azeroth': named('B'),
            'src/index.ts': "export * from './A.azeroth';\nexport * from './B.azeroth';\n",
            'src/use.ts': "import * as all from './index.ts';\nexport const both: { A: unknown; B: unknown } = all;\nexport const names: 'A' | 'B' = null as unknown as keyof typeof all;\n"
        });
        expect(run(app)).toBe('Checked 4 file(s) (2 .azeroth, 2 .ts); no type errors.\n');
    });

    it('is the component where somebody wrote a declaration beside it', () =>
    {
        const app = project(`declared-${ name }`, {
            ...files,
            'tsconfig.json': config(options),
            'src/Card.azeroth': COUNTED,
            'src/Card.d.azeroth.ts': 'declare const Card: (props: { count: string }) => unknown;\nexport default Card;\n',
            'src/use.ts': use('./Card.azeroth')
        });
        const printed = run(app);
        expect(errors(printed)).toEqual(['src/use.ts(2,28) TS2322']);
        expect(printed).toContain('across 2 file(s) (1 .azeroth, 1 .ts)');
    });

    it('leaves a declaration alone that has no component beside it', () =>
    {
        const app = project(`lone-${ name }`, {
            ...files,
            'tsconfig.json': config(options),
            'src/Card.azeroth': COUNTED,
            'src/Other.d.azeroth.ts': 'export {};\ndeclare global { interface Window { lone: number } }\n',
            'src/use.ts': 'export const lone: number = window.lone;\n'
        });
        expect(errors(run(app))).toEqual([]);
    });

    it('is not found under a name TypeScript takes for a declaration file\'s', () =>
    {
        const app = project(`declaration-${ name }`, { ...files, 'tsconfig.json': config(options, { include: undefined, files: ['src/use.ts'] }), 'src/Card.d.azeroth': COUNTED, 'src/use.ts': use('./Card.d.azeroth') });
        expect(errors(run(app))).toEqual(['src/use.ts(1,18) TS2307']);
    });
});

describe('a component imported in another case than its own', () =>
{
    const MISSING = /^src\/use\.ts\(1,22\) TS2307$/;
    const files = (from: string): Record<string, string> => ({
        'src/card.azeroth': named('Card'),
        'src/parts/row.azeroth': named('Card'),
        'src/use.ts': `import { Card } from '${ from }';\nexport const card = Card;\n`
    });

    // The one import that names the file: with no other spelling beside it, nothing but this error says so.
    it.each([
        ['its name', './Card.azeroth', {}, /^src\/use\.ts\(1,22\) TS(?:1149|1261)$/],
        ['a folder\'s name', './Parts/row.azeroth', {}, /^src\/use\.ts\(1,22\) TS(?:1149|1261)$/],
        ['its name without the ending', './Card', {}, MISSING],
        ['its name, looked for as Node does', './Card.azeroth', NODE, MISSING]
    ])('is an error at the import: %s', (what, from, options, error) =>
    {
        const app = project(`case-${ what.replace(/\W+/g, '-') }`, { 'package.json': { type: 'module' }, 'tsconfig.json': config(options), ...files(from) });
        // Where names differ by case there is no such file.
        expect(errors(run(app))).toEqual([expect.stringMatching(existsSync(at('').toUpperCase()) ? error : MISSING)]);
    });

    it('is an error in the folder of a config that is named from elsewhere', () =>
    {
        const here = project('case-elsewhere/here', { 'note.txt': 'x' });
        const other = project('case-elsewhere/other', { 'tsconfig.json': config(), ...files('./Card') });
        expect(errors(run(here, other))).toEqual(['../other/src/use.ts(1,22) TS2307']);
    });

    it('is found where the config allows it', (context) =>
    {
        context.skip(!existsSync(at('').toUpperCase()), 'names differ by case here');
        for (const [name, from, options] of [['name', './Card.azeroth', {}], ['bare', './Card', {}], ['node', './Card.azeroth', NODE]] as const)
        {
            const app = project(`any-case-${ name }`, { 'package.json': { type: 'module' }, 'tsconfig.json': config({ ...options, forceConsistentCasingInFileNames: false }), ...files(from) });
            expect(errors(run(app)), name).toEqual([]);
        }
    });
});

describe('a checked directory named in another case than its own', () =>
{
    it('holds the same components', (context) =>
    {
        context.skip(!existsSync(at('').toUpperCase()), 'names differ by case here');
        const app = project('spelled', { 'tsconfig.json': config(), 'src/Card.azeroth': COUNTED, 'src/use.ts': use('./Card') });
        expect(errors(run(app.toUpperCase()))).toEqual(['src/use.ts(2,28) TS2322']);
    });
});

describe('an error TypeScript places where a component is imported', () =>
{
    it.each([
        ['bundler', {}, {}],
        ['preserve', { module: 'preserve', moduleResolution: undefined }, {}],
        ['a package that exports its files', {}, { 'package.json': { name: 'app', exports: { './*': './src/*' } } }]
    ])('is printed for one outside the project\'s root directory: %s', (kind, options, files) =>
    {
        const app = project(`root-dir-${ kind.replace(/\W+/g, '-') }`, { ...files, 'tsconfig.json': config({ ...options, rootDir: './src', declaration: true, outDir: './dist' }), 'more/Card.azeroth': COUNTED, 'src/App.azeroth': "import Card from '../more/Card.azeroth';\nexport default component App()\n{\n    <Card count={ 1 } />\n}\n" });
        expect(errors(run(app))).toEqual(['src/App.azeroth(1,18) TS6059']);
    });
});

describe('a component a manifest leads to', () =>
{
    // TypeScript finds the target of an entry only as a declaration of an arbitrary extension.
    it.each([
        ['an entry of `imports`', { name: 'app', imports: { '#card': './src/Card.azeroth' } }, '#card'],
        ['one with conditions', { name: 'app', imports: { '#card': { browser: './src/None.azeroth', default: './src/Card.azeroth' } } }, '#card'],
        ['a pattern of `exports`', { name: 'app', exports: { './*': './src/*' } }, 'app/Card.azeroth'],
        ['a folder of `exports`', { name: 'app', exports: { './': './src/' } }, 'app/Card.azeroth'],
        ['a pattern that adds the ending', { name: 'app', exports: { './*': './src/*.azeroth' } }, 'app/Card'],
        ['a pattern for components alone', { name: 'app', exports: { './*': './dist/*.js', './*.azeroth': './src/*.azeroth' } }, 'app/Card.azeroth'],
        ['a folder that a list leads to after a file', { name: 'app', exports: { './': ['./src/None.azeroth', './src/'] } }, 'app/Card.azeroth'],
        ['a pattern whose first condition leads nowhere', { name: 'app', imports: { '#ui/*': { types: './types/*.d.ts', default: ['./none/*', './src/*'] } } }, '#ui/Card.azeroth'],
        ['a pattern with an ending of its own', { name: 'app', exports: { './*.js': './src/*' } }, 'app/Card.azeroth.js'],
        ['a pattern that ends in a dot', { name: 'app', exports: { './Card.*': './src/Card.*' } }, 'app/Card.azeroth'],
        ['a pattern that ends within the ending', { name: 'app', exports: { './Card.az*.js': './src/Card.az*' } }, 'app/Card.azeroth.js'],
        ['a pattern before a folder of the same name', { name: 'app', exports: { './*': './src/*', './': './none/' } }, 'app/Card.azeroth'],
        ['an entry that names a package', { name: 'app', imports: { '#card': 'app/Card.azeroth' }, exports: { './Card.azeroth': './src/Card.azeroth' } }, '#card'],
        ['a pattern that names a package', { name: 'app', imports: { '#ui/*': 'app/*' }, exports: { './*.azeroth': './src/*.azeroth' } }, '#ui/Card.azeroth']
    ])('is found through %s', (what, manifest, from) =>
    {
        const app = project(`manifest-${ what.replace(/\W+/g, '-') }`, {
            'package.json': manifest,
            'tsconfig.json': config(),
            'src/Card.azeroth': COUNTED,
            'src/use.ts': use(from)
        });
        expect(errors(run(app))).toEqual(['src/use.ts(2,28) TS2322']);
    });

    it.each([
        ['a pattern that leads to a folder', { './*': './src/' }, 'app/Card.azeroth'],
        ['a folder that leads to a file', { './': './src/Card.azeroth' }, 'app/Card.azeroth'],
        ['an entry for a component its package keeps', { './*': './src/*', './Card.azeroth': null }, '#card']
    ])('is not found where TypeScript finds nothing: %s', (what, exports, from) =>
    {
        const app = project(`manifest-${ what.replace(/\W+/g, '-') }`, { 'package.json': { name: 'app', exports, imports: { '#card': 'app/Card.azeroth' } }, 'tsconfig.json': config(), 'src/Card.azeroth': COUNTED, 'src/use.ts': use(from) });
        expect(errors(run(app))).toEqual(['src/use.ts(1,18) TS2307']);
    });

    const DECLARED = 'declare const Card: (props: { count: boolean }) => unknown;\nexport default Card;\n';
    const AS_DECLARED = "src/use.ts(2,28): error TS2322: Type 'string' is not assignable to type 'boolean'";

    it.each([
        ['declaration', './types/*.d.ts', 'types/Card.azeroth.d.ts'],
        ['folder of declarations', './types/*', 'types/Card.d.azeroth.ts']
    ])('gives way to a %s that a condition names for it', (what, types, file) =>
    {
        const app = project(`manifest-${ what.replace(/\W+/g, '-') }`, {
            'package.json': { name: 'app', exports: { './*': { types, default: './src/*' } } },
            'tsconfig.json': config(),
            [file]: DECLARED,
            'src/Card.azeroth': COUNTED,
            'src/use.ts': use('app/Card.azeroth')
        });
        expect(run(app)).toContain(AS_DECLARED);
    });

    it('is typed by the declaration somebody wrote beside it where it cannot be read', () =>
    {
        const ui = { 'node_modules/ui/package.json': { name: 'ui', exports: { './*': './src/*' } }, 'node_modules/ui/src/Card.azeroth': COUNTED, 'node_modules/ui/src/Card.d.azeroth.ts': DECLARED };
        project('hoisted', { ...ui, 'app/tsconfig.json': config(), 'app/src/use.ts': use('ui/Card.azeroth') });
        expect(run(at('hoisted', 'app'))).toContain(AS_DECLARED);
        // In the checked directory it is read.
        expect(run(project('installed', { ...ui, 'tsconfig.json': config(), 'src/use.ts': use('ui/Card.azeroth') }))).toContain("src/use.ts(2,28): error TS2322: Type 'string' is not assignable to type 'number'");
    });

    it('is found where the folder that is exported is a link', () =>
    {
        project('linked-export', { 'app/tsconfig.json': config(), 'app/src/use.ts': use('ui/Card.azeroth'), 'app/ui/package.json': { name: 'ui', exports: { './*': './src/*' } }, 'app/design/Card.azeroth': COUNTED });
        link('linked-export/app/ui/src', 'linked-export/app/design');
        link('linked-export/app/node_modules/ui', 'linked-export/app/ui');
        expect(errors(run(at('linked-export', 'app')))).toEqual(['src/use.ts(2,28) TS2322']);
    });

    it('is found below a manifest that says nothing of it', () =>
    {
        project('nested', { 'app/tsconfig.json': config(), 'app/src/use.ts': use('ui/Card.azeroth'), 'app/ui/package.json': { name: 'ui', exports: { './*': './src/*' } }, 'app/ui/src/package.json': { type: 'module' }, 'app/ui/src/Card.azeroth': COUNTED });
        link('nested/app/node_modules/ui', 'nested/app/ui');
        expect(errors(run(at('nested', 'app')))).toEqual(['src/use.ts(2,28) TS2322']);
    });
});

describe('a file without an import or an export', () =>
{
    const files = { 'src/script.azeroth': 'const n: number = 1;\n', 'src/use.ts': "import * as all from './script.azeroth';\nexport const used = all;\n" };

    it('is a module where the config makes every file one', () =>
    {
        expect(errors(run(project('script', { 'tsconfig.json': config(), ...files })))).toEqual(['src/use.ts(1,22) TS2306']);
        expect(errors(run(project('script-forced', { 'tsconfig.json': config({ moduleDetection: 'force' }), ...files })))).toEqual([]);
    });
});

describe('a component outside the checked directory', () =>
{
    it('is typed by the declaration somebody wrote beside it', () =>
    {
        project('beside', { 'app/tsconfig.json': config(), 'app/src/use.ts': use('../../outside/Card.azeroth'), 'outside/Card.azeroth': COUNTED, 'outside/Card.d.azeroth.ts': 'declare const Card: (props: { count: boolean }) => unknown;\nexport default Card;\n' });
        const printed = run(at('beside', 'app'));
        expect(errors(printed)).toEqual(['src/use.ts(2,28) TS2322']);
        expect(printed).toContain("not assignable to type 'boolean'");
    });
});
