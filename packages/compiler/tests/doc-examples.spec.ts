// @vitest-environment node
//
// The `.azeroth` examples printed in the shipped documentation. A guide's example is the first code a reader writes: each
// compiles, the build's check finds nothing in it, and azeroth-tsc finds nothing in all of them as one project.
//
// A complete module starts with the name of its file in a comment, such as `// counter.azeroth`, and holds a component. Any
// other block is a fragment of one, which cannot compile. The complete ones are listed here, so one that loses its name
// fails instead of going unchecked.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { generateModule } from '../src/codegen.ts';
import { typeCheckModuleTS } from '../src/typecheck-ts.ts';
import { runTsc } from '../src/check/tsc.ts';

const repository = fileURLToPath(new URL('../../../', import.meta.url));

interface DocExample
{
    /** The document, from the repository. */
    document: string;
    /** The file the example says it is. */
    name: string;
    source: string;
}

const LISTED = [
    'README.md counter.azeroth',
    'packages/azerothjs/README.md counter.azeroth',
    'packages/azerothjs/README.md todo-list.azeroth',
    'packages/azerothjs/docs/component.md app.azeroth',
    'packages/azerothjs/docs/component.md editor-page.azeroth',
    'packages/azerothjs/docs/component.md frame.azeroth',
    'packages/azerothjs/docs/form.md sign-in.azeroth',
    'packages/azerothjs/docs/form.md invoice.azeroth',
    'packages/azerothjs/docs/head.md ProfilePage.azeroth',
    'packages/azerothjs/docs/head.md Deferred.azeroth',
    'packages/azerothjs/docs/router.md app.azeroth',
    'packages/azerothjs/docs/router.md pages/users-layout.azeroth',
    'packages/azerothjs/docs/router.md pages/user-profile.azeroth',
    'packages/azerothjs/docs/router.md todo-page.azeroth',
    'packages/compiler/README.md greeting.azeroth',
    'packages/compiler/README.md card.azeroth'
];

/** The modules the examples of a document import and its text describes, as it describes them. */
const BESIDE: Record<string, string> = {
    'packages/azerothjs/docs/component.md editor.azeroth': 'export default component Editor(props: { name: string })\n{\n    <input value={ props.name } />\n}\n',
    'packages/azerothjs/docs/component.md risky-thing.azeroth': 'export default component RiskyThing\n{\n    <p>fine</p>\n}\n',
    'packages/azerothjs/docs/form.md session.ts': 'export const signIn = async (_values: { email: string; password: string }): Promise<void> => undefined;\n',
    'packages/azerothjs/docs/router.md routes.ts': `import { defineRoute, type Route } from 'azerothjs';
import { enumOf, number, object } from '@azerothjs/schema';

export const routes: Route[] = [];
export const userRoute = defineRoute('/users/:id', {
    lazy: () => import('./pages/user-profile.azeroth'),
    loader: async ({ params }): Promise<{ id: string; name: string }> => ({ id: params.id, name: 'Ada' }),
    search: object({ tab: enumOf(['posts', 'bio']).optional(), page: number({ coerce: true }).optional() })
});
`
};

/** The documents a package ships, and the repository's own. */
const documents = ['README.md', ...readdirSync(path.join(repository, 'packages')).flatMap((name) => ['', 'docs'].flatMap((folder) =>
{
    const from = path.posix.join('packages', name, folder);
    try
    {
        return readdirSync(path.join(repository, from)).filter((file) => file.endsWith('.md')).map((file) => path.posix.join(from, file));
    }
    catch
    {
        return [];
    }
}))];

const examples = documents.flatMap((document): DocExample[] =>
    [...readFileSync(path.join(repository, document), 'utf8').matchAll(/```azeroth\r?\n(\/\/ (\S+\.azeroth)\r?\n[^]*?)```/g)].map(([, source = '', name = '']) => ({ document, name, source })));

const called = ({ document, name }: DocExample): string => `${ document } ${ name }`;

let project: string;

beforeAll(() =>
{
    project = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'azeroth-docs-')));
    const source = (name: string): string[] => [path.join(repository, 'packages', name, 'src/index.ts').replace(/\\/g, '/')];
    for (const [at, text] of [...examples.map((example) => [called(example), example.source] as const), ...Object.entries(BESIDE)])
    {
        const file = path.join(project, at.replace('.md ', '/'));
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, text);
    }
    writeFileSync(path.join(project, 'tsconfig.json'), JSON.stringify({
        compilerOptions: { strict: true, target: 'es2022', module: 'esnext', moduleResolution: 'bundler', lib: ['es2022', 'dom', 'dom.iterable'], types: [], paths: { azerothjs: source('azerothjs'), '@azerothjs/schema': source('schema') } },
        include: ['**/*.azeroth']
    }));
});

afterAll(() =>
{
    rmSync(project, { recursive: true, force: true });
});

function check(): string
{
    let printed = '';
    runTsc({ cwd: project, write: (text) =>
    {
        printed += text;
    } });
    return printed;
}

describe('documented .azeroth examples', () =>
{
    it('are the ones that are listed, and no other block holds a whole component', () =>
    {
        expect(examples.map(called)).toEqual(LISTED);
        const nameless = documents.flatMap((document) => [...readFileSync(path.join(repository, document), 'utf8').matchAll(/```azeroth\r?\n([^]*?)```/g)]
            .filter(([, source = '']) => /^(?:export (?:default )?)?component\s+\w/m.test(source) && !/^\/\/ \S+\.azeroth\r?$/m.test(source.split('\n')[0] ?? ''))
            .map(([, source = '']) => `${ document }: ${ source.slice(0, 60) }`));
        expect(nameless).toEqual([]);
    });

    it.each(examples.map((example) => [called(example), example] as const))('build: %s', (_called, { document, name, source }) =>
    {
        expect(() => generateModule(source)).not.toThrow();
        // Named in the document's own folder, from which the types of azerothjs are found.
        expect(typeCheckModuleTS(source, { fileName: path.join(repository, path.dirname(document), name) })).toEqual([]);
    });

    it('type-check as one project', { timeout: 60_000 }, () =>
    {
        const components = examples.length + Object.keys(BESIDE).filter((name) => name.endsWith('.azeroth')).length;
        expect(check()).toBe(`Checked ${ components } file(s) (${ components } .azeroth, 0 .ts); no type errors.\n`);
    });

    it('are checked with the types they import', { timeout: 60_000 }, () =>
    {
        // A row's index is a number. The build's check, which reads attributes alone, says nothing of a hole.
        const list = path.join(project, 'packages/azerothjs/README/todo-list.azeroth');
        const wrong = readFileSync(list, 'utf8').replace('{ i + 1 }', '{ i() + 1 }');
        writeFileSync(list, wrong);
        expect(check()).toContain('packages/azerothjs/README/todo-list.azeroth(8,19): error TS2349');
        expect(typeCheckModuleTS(wrong, { fileName: path.join(repository, 'packages/azerothjs/todo-list.azeroth') })).toEqual([]);
    });
});
