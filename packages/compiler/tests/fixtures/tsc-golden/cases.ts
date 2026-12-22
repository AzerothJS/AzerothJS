// The small projects of azeroth-tsc's golden, as data: the files of each, the command line of one run and the folder it
// starts in. An id names what the project is about.

/** A file's text, a text saved as UTF-16, or the folder of the project a link leads to. */
export type Content = string | { utf16: string } | { link: string };

export interface Case
{
    files: Record<string, Content>;
    /** The command line. `{dir}` stands for the project's folder. */
    args?: string[];
    /** The folder the run starts in, below the project's. */
    cwd?: string;
}

const STRICT = { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', lib: ['ES2022', 'DOM', 'DOM.Iterable'], strict: true, noEmit: true, skipLibCheck: true };

/** A tsconfig that takes in src, with other members or options on top. */
const config = (members: object = {}, options: object = {}): string => JSON.stringify({ compilerOptions: { ...STRICT, ...options }, include: ['src'], ...members });
const json = (value: unknown): string => JSON.stringify(value);

const CARD = 'export default component Card(props: { label: string; count?: number })\n{\n    <p>{ props.label }</p>\n}\n';
const APP = "import Card from './Card.azeroth';\nexport default component App()\n{\n    <Card label=\"x\" />\n}\n";
const WRONG_APP = "import Card from './Card.azeroth';\nexport default component App()\n{\n    <Card label={ 1 } />\n}\n";
const BAD = "export const wrong: number = 'x';\nexport default component Bad()\n{\n    <p>x</p>\n}\n";
const BAD_TS = "export const plain: number = 'x';\n";
const VITE = { 'node_modules/vite/package.json': '{ "name": "vite", "version": "8.0.0", "exports": { "./client": { "types": "./client.d.ts" } } }', 'node_modules/vite/client.d.ts': 'interface ImportMeta { readonly env: { MODE: string } }\n' };
const THING = { 'node_modules/@types/thing/index.d.ts': 'declare const GLOBAL_NUMBER: number;\n', 'node_modules/@types/thing/package.json': '{ "name": "@types/thing", "version": "1.0.0", "types": "index.d.ts" }' };

/** Two components that agree, one with an error of its own, and a .ts file with one. */
const BASE: Record<string, Content> = { 'src/Card.azeroth': CARD, 'src/App.azeroth': APP, 'src/Bad.azeroth': BAD, 'src/plain.ts': BAD_TS, 'src/main.ts': "import App from './App.azeroth';\nexport const app = App();\n" };
const under = (folder: string, files: Record<string, Content>): Record<string, Content> => Object.fromEntries(Object.entries(files).map(([name, content]) => [`${ folder }/${ name }`, content]));

export const cases: Record<string, Case> = {
    // How a run is named: -p, the folder and where it starts.
    'run:no-arguments': { files: { ...BASE, 'tsconfig.json': config() } },
    'run:p-bare-name': { files: { ...BASE, 'tsconfig.json': config() }, args: ['-p', 'tsconfig.json'] },
    'run:p-dot-slash': { files: { ...BASE, 'tsconfig.json': config() }, args: ['-p', './tsconfig.json'] },
    'run:p-absolute': { files: { ...BASE, 'tsconfig.json': config() }, args: ['-p', '{dir}/tsconfig.json'] },
    'run:p-folder': { files: { ...BASE, 'tsconfig.json': config() }, args: ['-p', '.'] },
    'run:p-missing': { files: { ...BASE, 'tsconfig.json': config() }, args: ['-p', 'missing.json'] },
    'run:p-folder-without-config': { files: { ...BASE, 'tsconfig.json': config(), 'empty/note.txt': 'x' }, args: ['-p', 'empty'] },
    'run:p-no-value': { files: { ...BASE, 'tsconfig.json': config() }, args: ['-p'] },
    'run:project-equals': { files: { ...BASE, 'tsconfig.json': config() }, args: ['--project=./tsconfig.json'] },
    'run:folder': { files: under('app', { ...BASE, 'tsconfig.json': config() }), args: ['app'] },
    'run:folder-and-p': { files: under('app', { ...BASE, 'tsconfig.json': config() }), args: ['app', '-p', 'app/tsconfig.json'] },
    'run:from-a-subfolder': { files: { ...BASE, 'tsconfig.json': config() }, cwd: 'src' },
    'run:config-in-its-own-folder': { files: { ...BASE, 'configs/app.json': config({ include: ['../src'] }) }, args: ['-p', 'configs/app.json'] },
    'run:config-beside-the-checked-folder': { files: { ...under('app', BASE), 'configs/app.json': config({ include: ['../app/src'] }) }, args: ['app', '-p', 'configs/app.json'] },
    'run:config-elsewhere-without-include': { files: { ...under('app', BASE), 'configs/app.json': json({ compilerOptions: STRICT }) }, args: ['app', '-p', 'configs/app.json'] },
    'run:one-config-above-the-packages': { files: { 'tsconfig.json': config({ include: ['packages/*/src'] }), 'packages/ui/src/Card.azeroth': CARD, 'packages/ui/src/App.azeroth': APP, 'packages/web/src/Other.azeroth': BAD }, cwd: 'packages/ui' },
    'run:below-node-modules': { files: under('node_modules/app', { ...BASE, 'tsconfig.json': config() }), cwd: 'node_modules/app' },
    'run:unknown-flag': { files: { ...BASE, 'tsconfig.json': config() }, args: ['--bogus'] },
    'run:mistyped-flag': { files: { ...BASE, 'tsconfig.json': config() }, args: ['--projct', 'tsconfig.json'] },
    'run:missing-folder': { files: { ...BASE, 'tsconfig.json': config() }, args: ['nowhere'] },
    'run:file-for-a-folder': { files: { ...BASE, 'tsconfig.json': config() }, args: ['tsconfig.json'] },

    // The config itself.
    'config:none': { files: BASE },
    'config:none-clean': { files: { 'src/Card.azeroth': CARD, 'src/App.azeroth': APP } },
    'config:none-and-no-component': { files: { 'src/plain.ts': BAD_TS } },
    'config:none-above-packages': { files: { 'packages/ui/tsconfig.json': config(), 'packages/ui/src/Card.azeroth': CARD, 'packages/ui/dist/Old.azeroth': BAD, 'packages/server/tsconfig.json': config({}, { types: ['node'] }), 'packages/server/src/main.ts': 'export const port = Number(process.env.PORT);\n' } },
    'config:extends': { files: { ...BASE, 'tsconfig.json': json({ extends: './configs/base.json', include: ['src'] }), 'configs/base.json': json({ compilerOptions: STRICT }) } },
    'config:extends-include': { files: { ...BASE, 'tsconfig.json': json({ extends: './configs/base.json' }), 'configs/base.json': json({ compilerOptions: STRICT, include: ['../src'] }) } },
    'config:extends-several': { files: { ...BASE, 'tsconfig.json': json({ extends: ['./configs/a.json', './configs/b.json'], include: ['src'] }), 'configs/a.json': json({ compilerOptions: { ...STRICT, strict: false } }), 'configs/b.json': json({ compilerOptions: { strict: true } }) } },
    'config:extends-package': { files: { ...BASE, 'tsconfig.json': json({ extends: 'shared-config/base.json', include: ['src'] }), 'node_modules/shared-config/package.json': '{ "name": "shared-config", "version": "1.0.0" }', 'node_modules/shared-config/base.json': json({ compilerOptions: STRICT }) } },
    'config:extends-missing': { files: { ...BASE, 'tsconfig.json': json({ extends: './nowhere.json', compilerOptions: STRICT, include: ['src'] }) } },
    'config:extends-a-component': { files: { ...under('app', { 'src/Card.azeroth': CARD, 'tsconfig.json': json({ extends: '../Secret.azeroth', compilerOptions: STRICT, include: ['src'] }) }), 'Secret.azeroth': BAD }, cwd: 'app' },
    'config:extends-a-missing-component': { files: under('app', { 'src/Card.azeroth': CARD, 'tsconfig.json': json({ extends: '../Secret.azeroth', compilerOptions: STRICT, include: ['src'] }) }), cwd: 'app' },
    'config:unknown-option': { files: { ...BASE, 'tsconfig.json': config({}, { stricct: true }) } },
    'config:unknown-option-clean-code': { files: { 'src/Card.azeroth': CARD, 'src/App.azeroth': APP, 'tsconfig.json': config({}, { stricct: true }) } },
    'config:broken-value': { files: { ...BASE, 'tsconfig.json': '{ "compilerOptions": { "strict": tru }, "include": ["src"] }' } },
    'config:broken-brace': { files: { ...BASE, 'tsconfig.json': '{ "compilerOptions": { "strict": true }, "include": ["src"]' } },
    'config:bad-value': { files: { ...BASE, 'tsconfig.json': config({}, { target: 'es1999' }) } },
    'config:comments-and-commas': { files: { ...BASE, 'tsconfig.json': '{\n    // strict\n    "compilerOptions": { "strict": true, "moduleResolution": "bundler", "module": "esnext", },\n    "include": ["src"],\n}' } },
    'config:empty-file': { files: { ...BASE, 'tsconfig.json': '' } },
    'config:declaration-map-alone': { files: { 'src/Card.azeroth': CARD, 'tsconfig.json': json({ compilerOptions: { ...STRICT, declarationMap: true }, include: ['src'] }) } },
    'config:removed-base-url': { files: { ...BASE, 'tsconfig.json': config({}, { baseUrl: '.', paths: { '@/*': ['src/*'] } }) } },
    'config:removed-target': { files: { ...BASE, 'tsconfig.json': config({}, { target: 'ES5' }) } },
    'config:removed-resolution': { files: { ...BASE, 'tsconfig.json': config({}, { module: 'commonjs', moduleResolution: 'node10' }) } },
    'config:deprecated-interop': { files: { ...BASE, 'tsconfig.json': config({}, { esModuleInterop: false }) } },
    'config:removed-others': { files: { 'src/Card.azeroth': CARD, 'tsconfig.json': config({}, { module: 'amd', alwaysStrict: false, downlevelIteration: true }) } },
    'config:content-mapper': { files: { 'src/Card.azeroth': CARD, 'mapper/package.json': '{ "name": "mapper", "version": "1.0.0" }', 'tsconfig.json': config({ contentMappers: [{ package: './mapper' }] }) } },
    'config:composite': { files: { ...BASE, 'tsconfig.json': config({}, { composite: true, noEmit: false, outDir: 'dist' }) } },
    'config:references': { files: { ...BASE, 'tsconfig.json': config({ references: [{ path: './lib' }] }), 'lib/tsconfig.json': config({ include: ['*.ts'] }, { composite: true, noEmit: false, outDir: 'out' }), 'lib/value.ts': 'export const value = 1;\n' } },
    'config:reference-missing': { files: { 'src/Card.azeroth': CARD, 'tsconfig.json': config({ references: [{ path: './lib' }] }) } },
    'config:reference-not-composite': { files: { 'src/Card.azeroth': CARD, 'tsconfig.json': config({ references: [{ path: './lib' }] }), 'lib/tsconfig.json': config({ include: ['*.ts'] }, { noEmit: false, outDir: 'out' }), 'lib/value.ts': 'export const value = 1;\n' } },
    'config:reference-without-emit': { files: { 'src/Card.azeroth': CARD, 'tsconfig.json': config({ references: [{ path: './lib' }] }), 'lib/tsconfig.json': config({ include: ['*.ts'] }, { composite: true }), 'lib/value.ts': 'export const value = 1;\n' } },
    'config:solution': { files: { ...under('app', { ...BASE, 'tsconfig.json': config({}, { composite: true }) }), 'tsconfig.json': json({ files: [], references: [{ path: './app' }] }) } },
    'config:solution-of-two': { files: { 'tsconfig.json': json({ files: [], references: [{ path: './tsconfig.app.json' }, { path: './tsconfig.node.json' }] }), 'tsconfig.app.json': config(), 'tsconfig.node.json': config({ include: ['vite.config.ts', 'src/plain.ts'] }), 'vite.config.ts': 'export default {};\n', 'src/Card.azeroth': CARD, 'src/App.azeroth': WRONG_APP, 'src/plain.ts': BAD_TS } },
    'config:solution-nested': { files: { 'tsconfig.json': json({ files: [], references: [{ path: './packages' }] }), 'packages/tsconfig.json': json({ files: [], references: [{ path: './ui' }, { path: '..' }] }), 'packages/ui/tsconfig.json': config(), 'packages/ui/src/Bad.azeroth': BAD } },
    'config:solution-reference-missing': { files: { 'tsconfig.json': json({ files: [], references: [{ path: './app' }, { path: './gone' }] }), 'app/tsconfig.json': config(), 'app/src/Card.azeroth': CARD } },
    'config:library-and-its-user': { files: {
        'ui/tsconfig.json': config({}, { composite: true, noEmit: false, emitDeclarationOnly: true, outDir: 'dist' }),
        'ui/src/Card.azeroth': CARD,
        'ui/src/index.ts': "export { default as Card } from './Card.azeroth';\n",
        'web/tsconfig.json': config({ references: [{ path: '../ui' }] }, { composite: true, noEmit: false, emitDeclarationOnly: true, outDir: 'dist' }),
        'web/src/Page.azeroth': "import { Card } from '../../ui/src/index.ts';\nexport default component Page()\n{\n    <Card label=\"x\" />\n}\n"
    }, args: ['-p', 'web'] },
    'config:library-with-an-error': { files: {
        'ui/tsconfig.json': config({}, { composite: true, noEmit: false, emitDeclarationOnly: true, outDir: 'dist' }),
        'ui/src/Bad.azeroth': BAD,
        'ui/src/index.ts': "export { default as Bad } from './Bad.azeroth';\nexport const other: number = 'x';\n",
        'web/tsconfig.json': config({ references: [{ path: '../ui' }] }, { composite: true, noEmit: false, emitDeclarationOnly: true, outDir: 'dist' }),
        'web/src/Page.azeroth': "import { Bad } from '../../ui/src/index.ts';\nexport default component Page()\n{\n    <Bad />\n}\n"
    }, args: ['-p', 'web'] },
    'config:library-barrel-in-a-module-package': { files: {
        'package.json': '{ "name": "all", "private": true, "type": "module" }',
        'ui/tsconfig.json': config({}, { composite: true, noEmit: false, emitDeclarationOnly: true, outDir: 'dist', module: 'NodeNext', moduleResolution: 'NodeNext' }),
        'ui/src/Card.azeroth': CARD,
        'ui/src/index.ts': "export { default as Card } from './Card.azeroth';\n",
        'web/tsconfig.json': config({ references: [{ path: '../ui' }] }, { composite: true, noEmit: false, emitDeclarationOnly: true, outDir: 'dist', module: 'NodeNext', moduleResolution: 'NodeNext' }),
        'web/src/Page.azeroth': "import { Card } from '../../ui/src/index.ts';\nexport default component Page()\n{\n    <Card label={ 1 } />\n}\n"
    }, args: ['-p', 'web'] },

    // What a config takes in.
    'files:no-include': { files: { ...BASE, 'tsconfig.json': json({ compilerOptions: STRICT }) } },
    'files:include-ts-pattern': { files: { ...BASE, 'tsconfig.json': config({ include: ['src/**/*.ts'] }) } },
    'files:include-azeroth-pattern': { files: { ...BASE, 'tsconfig.json': config({ include: ['src/**/*.azeroth'] }) } },
    'files:include-both-patterns': { files: { ...BASE, 'tsconfig.json': config({ include: ['src/**/*.azeroth', 'src/**/*.ts'] }) } },
    'files:azeroth-pattern-from-a-base': { files: { ...BASE, 'more/Bad.azeroth': BAD, 'tsconfig.json': json({ extends: './configs/base.json' }), 'configs/base.json': json({ compilerOptions: STRICT, include: ['../src/**/*.azeroth', '${configDir}/more/*.azeroth'], exclude: ['../src/Bad.azeroth'] }) } },
    'files:include-one-file': { files: { ...BASE, 'tsconfig.json': config({ include: ['src/main.ts'] }) } },
    'files:files-main': { files: { ...BASE, 'tsconfig.json': json({ compilerOptions: STRICT, files: ['src/main.ts'] }) } },
    'files:files-component': { files: { ...BASE, 'tsconfig.json': json({ compilerOptions: STRICT, files: ['src/App.azeroth'] }) } },
    'files:files-missing': { files: { ...BASE, 'tsconfig.json': json({ compilerOptions: STRICT, files: ['src/main.ts', 'src/Gone.azeroth'] }) } },
    'files:files-empty': { files: { 'src/Card.azeroth': CARD, 'tsconfig.json': json({ compilerOptions: STRICT, files: [] }) } },
    'files:exclude-folder': { files: { ...BASE, 'src/old/Old.azeroth': BAD, 'src/old/old.ts': BAD_TS, 'tsconfig.json': config({ exclude: ['src/old'] }) } },
    'files:exclude-azeroth-pattern': { files: { ...BASE, 'tsconfig.json': config({ exclude: ['src/**/Bad.azeroth'] }) } },
    'files:excluded-but-imported': { files: { 'src/main.ts': "import Bad from '../old/Bad.azeroth';\nimport { plain } from '../old/plain';\nexport const all = [Bad, plain];\n", 'old/Bad.azeroth': BAD, 'old/plain.ts': BAD_TS, 'tsconfig.json': config() } },
    'files:outside-include': { files: { 'src/Card.azeroth': CARD, 'stories/Card.stories.azeroth': BAD, 'tests/card.ts': BAD_TS, 'tsconfig.json': config() } },
    'files:forgotten-beside-the-config-folder': { files: { 'configs/app.json': config({ include: ['../src'] }), 'src/Card.azeroth': CARD, 'app/Forgotten.azeroth': BAD }, args: ['-p', 'configs/app.json'] },
    'files:many-outside-include': { files: {
        'src/Card.azeroth': CARD, 'src/deep/Bad.azeroth': BAD, 'src/deep/Card.azeroth': CARD, 'tsconfig.json': config({ exclude: ['src/deep/Bad.azeroth'] }),
        'packages/ui/tsconfig.json': config(), 'packages/ui/src/A.azeroth': CARD, 'packages/ui/src/B.azeroth': CARD,
        ...Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((name) => [`more/${ name }.azeroth`, CARD])),
        ...Object.fromEntries(['i', 'j', 'k', 'l', 'm', 'n', 'o', 'p'].map((name) => [`${ name }/One.azeroth`, CARD]))
    } },
    'files:dot-folder': { files: { 'src/Card.azeroth': CARD, 'src/.hidden/Bad.azeroth': BAD, 'src/.hidden/bad.ts': BAD_TS, 'tsconfig.json': config() } },
    'files:dist-and-node-modules': { files: { 'src/Card.azeroth': CARD, 'dist/Bad.azeroth': BAD, 'src/dist/Bad.azeroth': BAD, 'src/node_modules/x/Bad.azeroth': BAD, 'tsconfig.json': config() } },
    'files:nothing-matches': { files: { 'lib/Card.azeroth': CARD, 'tsconfig.json': config() } },
    'files:only-components': { files: { 'src/Card.azeroth': CARD, 'src/Bad.azeroth': BAD, 'tsconfig.json': config() } },
    'files:config-dir-variable': { files: { ...BASE, 'tsconfig.json': json({ extends: './configs/base.json' }), 'configs/base.json': json({ compilerOptions: STRICT, include: ['${configDir}/src'] }) } },
    'files:tsx-mts-cts': { files: { 'src/Card.azeroth': CARD, 'src/a.tsx': "export const a: number = 'x';\n", 'src/b.mts': "export const b: number = 'x';\n", 'src/c.cts': "export const c: number = 'x';\n", 'tsconfig.json': config({}, { jsx: 'preserve' }) } },
    'files:other-half': { files: { 'app/src/client.ts': "import type { Api } from '../../server/src/api';\nexport const path: keyof Api = 'users';\n", 'app/src/Card.azeroth': CARD, 'app/tsconfig.json': config(), 'server/src/api.ts': "import { readFileSync } from 'node:fs';\nexport interface Api { users: string }\nexport const text = readFileSync('x');\n", 'server/tsconfig.json': config({}, { types: ['node'] }) }, cwd: 'app' },
    'files:server-in-the-package': { files: { 'src/List.azeroth': "import type { Row } from '../server/rows.ts';\nexport default component List(props: { rows: Row[] })\n{\n    <p>{ props.rows.length }</p>\n}\n", 'server/rows.ts': "import { readFileSync } from 'node:fs';\nexport interface Row { id: number }\nexport const load = (): Row[] => JSON.parse(readFileSync('x', 'utf8')) as Row[];\n", 'tsconfig.json': config({}, { allowImportingTsExtensions: true }) } },
    'files:include-outside': { files: { 'app/src/use.ts': "import { shared } from '../../shared/src/value';\nexport const s: string = shared;\n", 'app/src/Card.azeroth': CARD, 'app/tsconfig.json': config({ include: ['src', '../shared/src'] }), 'shared/src/value.ts': "export const shared: number = 'x';\n", 'shared/src/Out.azeroth': BAD }, cwd: 'app' },
    'files:include-outside-pattern': { files: { ...under('app', { 'src/Card.azeroth': CARD, 'tsconfig.json': config({ include: ['src', '../outside/**/*.azeroth'] }) }), 'outside/deep/Bad.azeroth': BAD }, cwd: 'app' },
    'files:outside-component-named': { files: { ...under('app', { 'src/Card.azeroth': CARD, 'tsconfig.json': json({ compilerOptions: STRICT, include: ['src'], files: ['../Out.azeroth.ts'] }) }), 'Out.azeroth': BAD }, cwd: 'app' },
    'files:json': { files: { 'src/Card.azeroth': "import data from './data.json';\nexport default component Card()\n{\n    const n: string = data.n;\n    <p>{ n }</p>\n}\n", 'src/data.json': '{ "n": 1 }', 'tsconfig.json': config({}, { resolveJsonModule: true }) } },

    // JavaScript.
    'javascript:not-asked-for': { files: { 'src/Card.azeroth': CARD, 'src/use.ts': "import old from './old.js';\nexport const o = old(1);\n", 'src/old.js': 'export default function old(a) { return a.b; }\nold(1, 2, 3);\n', 'tsconfig.json': config() } },
    'javascript:script-beside-the-project': { files: { 'public/legacy.js': 'var settings = { theme: 1 };\n', 'src/Use.azeroth': 'export default component Use()\n{\n    <p>{ settings.theme }</p>\n}\n', 'tsconfig.json': json({ compilerOptions: STRICT }) } },
    'javascript:tool-config-outside-root-dir': { files: { 'eslint.config.js': 'export default [];\n', 'src/Card.azeroth': CARD, 'src/App.azeroth': APP, 'tsconfig.json': json({ compilerOptions: { ...STRICT, rootDir: 'src' } }) } },
    'javascript:allowed': { files: { 'src/Card.azeroth': CARD, 'src/cut.js': 'export const n = ;\n', 'src/typed.js': 'export const t: number = 1;\n', 'src/asked.js': '// @ts-check\n/** @type {number} */\nexport const c = "x";\n', 'src/loose.js': '/** @type {number} */\nexport const l = "x";\n', 'tsconfig.json': config({}, { allowJs: true }) } },
    'javascript:checked': { files: { 'src/Card.azeroth': CARD, 'src/old.js': '/** @type {number} */\nexport const n = "x";\n', 'tsconfig.json': config({}, { allowJs: true, checkJs: true }) } },

    // Resolution between .ts files, components and packages.
    'resolve:alias': { files: { ...BASE, 'src/alias.ts': "import Card from '@/Card.azeroth';\nimport Again from '@/Card';\nimport Exact from 'card';\nexport const all = [Card({ label: 1 }), Again({ label: 2 }), Exact({ label: 3 })];\n", 'tsconfig.json': config({}, { paths: { '@/*': ['./src/*'], card: ['./src/Card.azeroth'] } }) } },
    'resolve:alias-in-a-component': { files: { 'src/Card.azeroth': CARD, 'src/App.azeroth': "import Card from '@/Card.azeroth';\nexport default component App()\n{\n    <Card label={ 1 } />\n}\n", 'tsconfig.json': config({}, { paths: { '@/*': ['./src/*'] } }) } },
    'resolve:extensionless': { files: { 'src/Card.azeroth': CARD, 'src/use.ts': "import Card from './Card';\nexport const c = Card({ label: 1 });\n", 'src/App.azeroth': "import Card from './Card';\nexport default component App()\n{\n    <Card label={ 1 } />\n}\n", 'tsconfig.json': config() } },
    'resolve:extensionless-without-exports': { files: { 'src/Setup.azeroth': 'component Setup()\n{\n    <p>x</p>\n}\n', 'src/main.ts': "import { Setup } from './Setup';\nexport const s = Setup;\n", 'tsconfig.json': config() } },
    'resolve:real-ts-wins': { files: { 'src/Card.azeroth': CARD, 'src/Card.ts': 'export default function Card(n: number): number { return n; }\n', 'src/use.ts': "import Card from './Card';\nexport const c = Card('x');\n", 'tsconfig.json': config() } },
    'resolve:missing-component': { files: { 'src/use.ts': "import Gone from './Gone.azeroth';\nimport { nope } from './Card.azeroth';\nexport const all = [Gone, nope];\n", 'src/Card.azeroth': CARD, 'src/App.azeroth': "import Gone from './Gone.azeroth';\nexport default component App()\n{\n    <Gone />\n}\n", 'tsconfig.json': config() } },
    'resolve:types-both-ways': { files: { 'src/model.ts': "import type { Props } from './Card.azeroth';\nexport interface User { name: string }\nexport const props: Props = { user: { name: 1 } };\n", 'src/Card.azeroth': "import type { User } from './model';\nexport interface Props { user: User }\nexport default component Card(props: Props)\n{\n    <p>{ props.user.nme }</p>\n}\n", 'tsconfig.json': config() } },
    'resolve:package-component': { files: { 'src/App.azeroth': "import Kit from 'kit/Kit.azeroth';\nexport default component App()\n{\n    <Kit size=\"big\" />\n}\n", 'node_modules/kit/package.json': '{ "name": "kit", "version": "1.0.0" }', 'node_modules/kit/Kit.azeroth': "export const inner: number = 'x';\nexport default component Kit(props: { size: number })\n{\n    <p>{ props.size }</p>\n}\n", 'tsconfig.json': config() } },
    'resolve:package-exports': { files: { 'src/App.azeroth': "import Kit from 'kit/Kit.azeroth';\nexport default component App()\n{\n    <Kit size=\"big\" />\n}\n", 'node_modules/kit/package.json': '{ "name": "kit", "version": "1.0.0", "type": "module", "exports": { "./*": "./src/*" } }', 'node_modules/kit/src/Kit.azeroth': 'export default component Kit(props: { size: number })\n{\n    <p>{ props.size }</p>\n}\n', 'tsconfig.json': config() } },
    'resolve:package-imports': { files: { 'package.json': '{ "name": "own", "private": true, "type": "module", "imports": { "#ui/*": "./src/*" } }', 'src/Card.azeroth': CARD, 'src/App.azeroth': "import Card from '#ui/Card.azeroth';\nexport default component App()\n{\n    <Card label={ 1 } />\n}\n", 'tsconfig.json': config() } },
    'resolve:declaration-beside': { files: { 'src/Card.azeroth': CARD, 'src/Card.azeroth.d.ts': 'declare const Card: (props: { other: boolean }) => HTMLElement;\nexport default Card;\n', 'src/use.ts': "import Card from './Card.azeroth';\nexport const c = Card({ label: 1 });\n", 'tsconfig.json': config() } },
    'resolve:declaration-of-the-extension-beside': { files: { 'src/Card.azeroth': CARD, 'src/Card.d.azeroth.ts': 'declare const Card: (props: { other: boolean }) => HTMLElement;\nexport default Card;\n', 'src/use.ts': "import Card from './Card.azeroth';\nexport const c = Card({ label: 1 });\n", 'tsconfig.json': config() } },
    'resolve:shim': { files: { 'src/Card.azeroth': CARD, 'src/shim.d.ts': "declare module '*.azeroth' { const component: (props: Record<string, unknown>) => HTMLElement; export default component; }\n", 'src/use.ts': "import Card from './Card.azeroth';\nexport const c = Card({ label: 1 });\n", 'tsconfig.json': config() } },

    // Links.
    'links:package-component': { files: { 'packages/ui/package.json': '{ "name": "@acme/ui", "version": "1.0.0", "type": "module" }', 'packages/ui/src/Bad.azeroth': BAD, 'node_modules/@acme/ui': { link: 'packages/ui' }, 'apps/web/src/Page.azeroth': "import Bad from '@acme/ui/src/Bad.azeroth';\nexport default component Page()\n{\n    <Bad />\n}\n", 'tsconfig.json': config({ include: ['apps/*/src'] }) } },
    'links:package-module-loaded-once': { files: {
        'packages/ui/package.json': '{ "name": "@acme/ui", "version": "1.0.0", "type": "module" }',
        'packages/ui/src/model.ts': 'export class Model { #secret = 1; read(): number { return this.#secret; } }\n',
        'packages/ui/src/List.azeroth': "import { Model } from './model';\nexport default component List(props: { model: Model })\n{\n    <p>{ props.model.read() }</p>\n}\n",
        'node_modules/@acme/ui': { link: 'packages/ui' },
        'apps/web/src/Page.azeroth': "import List from '@acme/ui/src/List.azeroth';\nimport { Model } from '../../../packages/ui/src/model';\nexport default component Page()\n{\n    <List model={ new Model() } />\n}\n",
        'tsconfig.json': config({ include: ['apps/*/src'] })
    } },
    'links:folder-in-src': { files: { 'shared/a.ts': BAD_TS, 'shared/Bad.azeroth': BAD, 'src/Card.azeroth': CARD, 'src/shared': { link: 'shared' }, 'tsconfig.json': config() } },
    'links:folder-from-outside': { files: { 'outside/a.ts': BAD_TS, 'outside/Bad.azeroth': BAD, 'app/src/Card.azeroth': CARD, 'app/src/outside': { link: 'outside' }, 'app/tsconfig.json': config() }, cwd: 'app' },
    'links:loop': { files: { 'src/Bad.azeroth': BAD, 'src/a/loop': { link: 'src' }, 'src/b/loop': { link: 'src' }, 'tsconfig.json': config() } },

    // Types, libraries and Vite's globals.
    'types:global-declarations': { files: { 'src/globals.d.ts': "interface Window { shop: { open(): void } }\ndeclare const VERSION: string;\ninterface HTMLElementTagNameMap { 'x-widget': HTMLElement & { spin(): void } }\n", 'src/App.azeroth': 'export default component App()\n{\n    window.shop.close();\n    const v: number = VERSION;\n    <x-widget ref={ (element) => element.spin(v) } />\n}\n', 'tsconfig.json': config() } },
    'types:broken-declaration-file': { files: { 'src/env.d.ts': 'interface Env { a: ; }\n', 'src/Card.azeroth': CARD, 'tsconfig.json': config() } },
    'types:named-package': { files: { ...THING, 'src/use.ts': 'export const n: string = GLOBAL_NUMBER;\n', 'tsconfig.json': config({}, { types: ['thing'] }) } },
    'types:unnamed-package': { files: { ...THING, 'src/use.ts': 'export const n: string = GLOBAL_NUMBER;\n', 'tsconfig.json': config() } },
    'types:missing-package': { files: { 'src/Card.azeroth': CARD, 'tsconfig.json': config({}, { types: ['not-installed'] }) } },
    'types:no-dom': { files: { 'src/Card.azeroth': CARD, 'src/use.ts': 'export const d = document;\n', 'tsconfig.json': config({}, { lib: ['ES2022'] }) } },
    'types:contract-names': { files: { 'src/use.ts': "export const save: AzerothHandler<'onClick'> = 5;\n", 'src/Card.azeroth': CARD, 'tsconfig.json': config() } },
    'types:contract-name-in-props': { files: { 'src/Search.azeroth': "export default component Search(props: { box?: AzerothRef<'input'> })\n{\n    <p>{ String(props.box) }</p>\n}\n", 'tsconfig.json': config() } },
    'vite:installed': { files: { ...VITE, 'src/App.azeroth': "import logo from './logo.png';\nimport text from './note.txt?raw';\nexport default component App()\n{\n    const mode: number = import.meta.env.MODE;\n    <img src={ logo } alt={ text } title={ String(mode) } />\n}\n", 'node_modules/vite/client.d.ts': "interface ImportMeta { readonly env: { MODE: string } }\ndeclare module '*.png' { const src: string; export default src; }\ndeclare module '*?raw' { const text: string; export default text; }\n", 'tsconfig.json': config() } },
    'vite:installed-with-other-types': { files: { ...VITE, ...THING, 'src/App.azeroth': 'export default component App()\n{\n    const mode: number = import.meta.env.MODE;\n    <p>{ mode + GLOBAL_NUMBER }</p>\n}\n', 'tsconfig.json': config({}, { types: ['thing'] }) } },
    'vite:named': { files: { ...VITE, 'src/App.azeroth': 'export default component App()\n{\n    const mode: number = import.meta.env.MODE;\n    <p>{ mode }</p>\n}\n', 'tsconfig.json': config({}, { types: ['vite/client'] }) } },
    'vite:type-roots': { files: { ...VITE, 'typings/shop/index.d.ts': 'declare const SHOP: { name: string };\n', 'src/App.azeroth': 'export default component App()\n{\n    <p>{ import.meta.env.MODE }</p>\n}\n', 'tsconfig.json': config({}, { typeRoots: ['./typings'] }) } },
    'vite:without-config': { files: { ...VITE, 'src/App.azeroth': 'export default component App()\n{\n    <p>{ import.meta.env.MODE }</p>\n}\n' } },
    'vite:not-installed': { files: { 'src/App.azeroth': 'export default component App()\n{\n    const mode: number = import.meta.env.MODE;\n    <p>{ mode }</p>\n}\n', 'tsconfig.json': config() } },

    // Options that change what is an error.
    'options:not-strict': { files: { 'src/a.ts': 'export function f(a) { return a; }\nexport const n: number = null;\n', 'src/App.azeroth': 'export default component App()\n{\n    const f = (a) => a;\n    const n: number = null;\n    <p>{ f(n) }</p>\n}\n', 'tsconfig.json': config({}, { strict: false }) } },
    'options:nothing-but-strict': { files: { ...BASE, 'src/dom.ts': 'export const d: number = document.title;\nexport const last = [1].findLast((x) => x > 0);\n', 'tsconfig.json': json({ compilerOptions: { strict: true }, include: ['src'] }) } },
    'options:old-target-without-lib': { files: { 'src/a.ts': 'export const last = [1].findLast((x) => x > 0);\nexport const d: number = document.title;\n', 'src/Card.azeroth': CARD, 'tsconfig.json': json({ compilerOptions: { strict: true, target: 'ES2020', module: 'ESNext', moduleResolution: 'bundler' }, include: ['src'] }) } },
    'options:node-next': { files: { 'src/main.ts': "import Card from './Card.azeroth';\nimport { b } from './b.js';\nexport const c = Card({ label: b });\n", 'src/b.ts': 'export const b = 1;\n', 'src/Card.azeroth': CARD, 'package.json': '{ "name": "nn", "private": true, "type": "module" }', 'tsconfig.json': json({ compilerOptions: { strict: true, target: 'ES2022', module: 'NodeNext', lib: ['ES2022', 'DOM'], noEmit: true }, include: ['src'] }) } },
    'options:node-next-commonjs': { files: { 'src/Card.azeroth': CARD, 'src/App.azeroth': APP, 'package.json': '{ "name": "nn", "private": true }', 'tsconfig.json': json({ compilerOptions: { strict: true, module: 'NodeNext', noEmit: true, skipLibCheck: true }, include: ['src'] }) } },
    'options:node-next-module': { files: { 'src/main.ts': "import Card from './Card.azeroth';\nimport { b } from './b.js';\nimport { c } from './b';\nexport const all = [Card({ label: b }), c];\n", 'src/b.ts': 'export const b = 1;\nexport const c = 2;\n', 'src/Card.azeroth': CARD, 'src/App.azeroth': WRONG_APP, 'package.json': '{ "name": "nn", "private": true, "type": "module" }', 'tsconfig.json': json({ compilerOptions: { strict: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', lib: ['ES2022', 'DOM'], noEmit: true }, include: ['src'] }) } },
    'options:no-library': { files: { 'src/n.ts': 'export const n: number = 1;\n', 'src/Card.azeroth': CARD, 'tsconfig.json': config({}, { lib: [] }) } },
    'options:lib-check': { files: { 'src/globals.d.ts': 'declare const twice: Missing;\n', 'src/a.ts': 'export const a: number = twice;\n', 'src/Card.azeroth': CARD, 'tsconfig.json': config({}, { skipLibCheck: false }) } },
    'options:unused': { files: { 'src/a.ts': 'const unused = 1;\nexport {};\n', 'src/App.azeroth': "import { x } from './b';\nexport default component App(props: { a: string })\n{\n    const unused = 1;\n    state count = 0;\n    <p>x</p>\n}\n", 'src/b.ts': 'export const x = 1;\n', 'tsconfig.json': config({}, { noUnusedLocals: true, noUnusedParameters: true }) } },
    'options:exact-optional': { files: { 'src/Card.azeroth': CARD, 'src/App.azeroth': "import Card from './Card.azeroth';\nexport default component App()\n{\n    <Card label=\"x\" count={ undefined } />\n}\n", 'tsconfig.json': config({}, { exactOptionalPropertyTypes: true }) } },
    'options:exact-optional-alone': { files: { 'src/A.azeroth': 'component Badge(props: { label?: string })\n{\n    <p>{ props.label }</p>\n}\nexport default component A()\n{\n    <Badge label={ undefined } />\n}\n', 'tsconfig.json': config({}, { exactOptionalPropertyTypes: true }) } },
    'options:verbatim': { files: { 'src/t.ts': 'export interface T { a: string }\n', 'src/a.ts': "import { T } from './t';\nexport const t: T = { a: 1 };\n", 'src/App.azeroth': "import { T } from './t';\nexport default component App()\n{\n    const t: T = { a: 1 };\n    <p>{ t.a }</p>\n}\n", 'tsconfig.json': config({}, { verbatimModuleSyntax: true, isolatedModules: true }) } },
    'options:isolated-declarations': { files: { ...BASE, 'src/f.ts': 'export const f = () => ({ a: 1 });\n', 'tsconfig.json': config({}, { isolatedDeclarations: true, declaration: true }) } },
    'options:declaration': { files: { 'src/make.ts': 'export function make() { return class { private secret = 1; read() { return this.secret; } }; }\n', 'src/Made.azeroth': `export function made() { return class { private secret = 1; read() { return this.secret; } }; }\n${ CARD }`, 'tsconfig.json': config({}, { declaration: true }) } },
    'options:declaration-beside-an-error': { files: { 'src/make.ts': 'export function make() { return class { private secret = 1; read() { return this.secret; } }; }\n', 'src/Bad.azeroth': BAD, 'tsconfig.json': config({}, { declaration: true }) } },

    // What a component reports.
    'component:markup-error': { files: { 'src/Open.azeroth': "export const n: number = 'x';\nexport default component Open()\n{\n    <div><p>x</div>\n}\n", 'src/use.ts': "import Open from './Open.azeroth';\nexport const o: string = Open();\n", 'tsconfig.json': config() } },
    'component:nested-markup-error': { files: { 'src/Hole.azeroth': "export const n: number = 'x';\nexport default component Hole(props: { ok: boolean })\n{\n    <div>{ props.ok ? <p>x</b> : null }</div>\n}\n", 'src/plain.ts': BAD_TS, 'tsconfig.json': config() } },
    'component:deep-markup': { files: { 'src/Tower.azeroth': `export default component Tower()\n{\n    <p>${ '{ <i>'.repeat(600) }x${ '</i> }'.repeat(600) }</p>\n}\n`, 'src/use.ts': "import Tower from './Tower.azeroth';\nexport const t: number = Tower();\n", 'src/plain.ts': BAD_TS, 'tsconfig.json': config() } },
    'component:warnings-only': { files: { 'src/Warn.azeroth': 'export default component Warn()\n{\n    effect { void 0; }\n    <p>{1}</p>\n}\n', 'tsconfig.json': config() } },
    'component:lint-errors': { files: { 'src/Lint.azeroth': 'export default component Lint()\n{\n    <p class="a" class="b" onclick={ () => 1 }>x</p>\n}\n', 'tsconfig.json': config() } },
    'component:semantic-errors': { files: { 'src/Set.azeroth': "export default component Set()\n{\n    state n = 0 with { nmae: 'n' };\n    derived twice = n * 2;\n    twice = 4;\n    <button onClick={ n++ }>{ twice }</button>\n}\n", 'tsconfig.json': config() } },
    'component:handler-and-ref': { files: { 'src/Host.azeroth': 'export default component Host()\n{\n    state n = 0;\n    <button onClick={ n } ref={ 5 }>x</button>\n}\n', 'tsconfig.json': config() } },
    'component:handler-and-ref-in-a-branch': { files: { 'src/Host.azeroth': 'declare const ok: boolean;\nexport default component Host()\n{\n    <button onClick={ ok ? { handleEvent: 1 } : null } ref={ ok ? { now: null } : null }>x</button>\n}\n', 'tsconfig.json': config() } },
    'component:props': { files: { 'src/Six.azeroth': 'export component Six(props: { a: string; b: string; c: string; d: string; e: string; f: string }) { <p>x</p> }\nexport component Two(props: { a: string; b: number }) { <p>x</p> }\nexport default component App()\n{\n    <div>\n        <Six />\n        <Two />\n        <Two a="x" />\n        <Two a="x" b="y" />\n        <Two a="x" b={ 1 } c={ 2 } />\n        <Two a="x" bb={ 1 } />\n    </div>\n}\n', 'tsconfig.json': config() } },
    'component:nothing-in-common': { files: { 'src/A.azeroth': 'component Badge(props: { label?: string; size?: number }) { <p>{ props.label }</p> }\nconst other = { colour: 1 };\nexport default component A()\n{\n    <Badge { ...other } />\n}\n', 'tsconfig.json': config() } },
    'component:overloaded-callee': { files: { 'src/pick.ts': 'export function Pick(props: { a: string }): HTMLElement;\nexport function Pick(props: { b: number }): HTMLElement;\nexport function Pick(props: object): HTMLElement { return document.createElement(String(props)); }\n', 'src/A.azeroth': "import { Pick } from './pick';\nexport default component A()\n{\n    <Pick />\n}\n", 'tsconfig.json': config() } },
    'component:spread-of-a-number': { files: { 'src/A.azeroth': 'component Badge(props: { label?: string }) { <p>{ props.label }</p> }\nconst five = 5;\nexport default component A()\n{\n    <Badge { ...five } />\n}\n', 'tsconfig.json': config() } },
    'component:kebab-names': { files: { 'src/Card.azeroth': "export component Card(props: { label: string; 'data-size'?: 'small' }) { <p>{ props.label }</p> }\nexport default component App()\n{\n    <div>\n        <Card label=\"x\" data-id=\"y\" />\n        <Card label=\"x\" data-size=\"smal\" />\n    </div>\n}\n", 'tsconfig.json': config() } },
    'component:error-behind-a-kebab-name': { files: { 'src/Card.azeroth': 'export component Card(props: { label: string; count?: number }) { <p>{ props.label }</p> }\nexport default component App()\n{\n    <div>\n        <Card data-id="y" aria-label="z" />\n        <Card data-id="y" label="x" cuont={ 1 } />\n    </div>\n}\n', 'tsconfig.json': config() } },
    'component:value-projected-twice': { files: { 'src/Sign.azeroth': "import { createForm } from 'azerothjs';\nconst missing = createForm;\nexport default component Sign()\n{\n    form login = { email: nowhere, age: 1 };\n    <p>{ String(missing) }{ login.email }</p>\n}\n", 'tsconfig.json': config() } },
    'component:long-chain': { files: { 'src/Deep.azeroth': 'interface A { a: { b: { c: { d: string } } } }\nexport default component Deep()\n{\n    const value = { a: { b: { c: { d: 1 } } } };\n    const typed: A = value;\n    <p>{ typed.a.b.c.d }</p>\n}\n', 'src/deep.ts': 'interface A { a: { b: { c: { d: string } } } }\nconst value = { a: { b: { c: { d: 1 } } } };\nexport const typed: A = value;\n', 'tsconfig.json': config() } },
    'component:overload': { files: { 'src/Pick.azeroth': 'function pick(a: string): void;\nfunction pick(a: number, b: number): void;\nfunction pick(a: unknown): void { void a; }\nexport default component Pick()\n{\n    pick(true);\n    <p>x</p>\n}\n', 'tsconfig.json': config() } },
    'component:satisfies': { files: { 'src/Sat.azeroth': 'interface Six { a: string; b: string; c: string; d: string; e: string; f: string }\nconst six = {} satisfies Six;\nconst one = { a: 1 } satisfies { a: string };\nexport default component Sat()\n{\n    <p>{ String([six, one]) }</p>\n}\n', 'tsconfig.json': config() } },
    'component:syntax': { files: { 'src/Cut.azeroth': 'export default component Cut()\n{\n    const a = (1 + ;\n    <p>{ a }</p>\n}\n', 'src/cut.ts': 'export const a = (1 + ;\n', 'tsconfig.json': config() } },
    'component:unterminated-comment': { files: { 'src/A.azeroth': `${ CARD }/* open\n`, 'tsconfig.json': config() } },
    'component:unterminated-template': { files: { 'src/A.azeroth': `${ CARD }export const text = \`open;\n`, 'tsconfig.json': config() } },
    'component:unclosed-brace': { files: { 'src/A.azeroth': `${ CARD }export function late()\n{\n    return 1;\n`, 'tsconfig.json': config() } },
    'component:two-scripts': { files: { 'src/A.azeroth': 'component Panel()\n{\n    <button onClick={ 5 }>x</button>\n}\n', 'src/B.azeroth': 'component Panel()\n{\n    <button onClick={ 6 }>x</button>\n}\n', 'tsconfig.json': config() } },
    'component:empty-files': { files: { 'src/Empty.azeroth': '', 'src/Comment.azeroth': '// nothing yet\n', 'src/use.ts': "import * as empty from './Empty.azeroth';\nexport const e = empty;\n", 'tsconfig.json': config() } },
    'component:style-section': { files: { 'src/Css.azeroth': 'style\n{\n    .card { color: red; }\n}\nexport default component Css()\n{\n    <p class="card">x</p>\n}\n', 'tsconfig.json': config() } },

    // These report only when the libraries and the azerothjs types they name are read.
    'canary:azerothjs': { files: { 'src/List.azeroth': "import { For } from 'azerothjs';\nexport default component List()\n{\n    const el: string = <p>x</p>;\n    <For each={ [1] }>{ (item) => <p>{ item().toFixed() + el }</p> }</For>\n}\n", 'tsconfig.json': config({}, { paths: { azerothjs: ['{azerothjs}'] } }) } },
    'canary:lib-dom': { files: { 'src/Dom.azeroth': 'export default component Dom()\n{\n    <button onClick={ (e: KeyboardEvent) => e.key }>x</button>\n}\n', 'tsconfig.json': config() } },

    // Texts and names.
    'text:byte-order-mark': { files: { 'src/Mark.azeroth': `\ufeff${ BAD }`, 'src/mark.ts': `\ufeff${ BAD_TS }`, 'tsconfig.json': config() } },
    'text:crlf': { files: { 'src/Crlf.azeroth': `import type { X } from './x';\r\nexport const a: X = 1;\r\n${ BAD.replace(/\n/g, '\r\n') }`, 'src/x.ts': 'export type X = string;\r\nexport const y: X = 1;\r\n', 'tsconfig.json': config() } },
    'text:carriage-return': { files: { 'src/Cr.azeroth': `const a = 1;\r${ BAD }`, 'src/cr.ts': `const a = 1;\r${ BAD_TS }`, 'tsconfig.json': config() } },
    'text:line-separator': { files: { 'src/Ls.azeroth': `const a = 1;\u2028${ BAD }`, 'src/ls.ts': `const a = 1;\u2028${ BAD_TS }`, 'tsconfig.json': config() } },
    'text:utf-16': { files: { 'src/Wide.azeroth': { utf16: BAD }, 'src/wide.ts': { utf16: BAD_TS }, 'tsconfig.json': config() } },
    'text:astral': { files: { 'src/Party.azeroth': "export const a = '\u{1F389}'; export const wrong: number = 'x';\nexport default component Party()\n{\n    <p>x</p>\n}\n", 'src/party.ts': "export const a = '\u{1F389}'; export const wrong: number = 'x';\n", 'tsconfig.json': config() } },
    'text:lone-surrogate': { files: { 'src/Half.azeroth': { utf16: "export const half: 'a' = '\ud800';\nexport default component Half()\n{\n    <p>x</p>\n}\n" }, 'tsconfig.json': config() } },
    'names:route-parameters': { files: { 'src/routes/[id].page.azeroth': BAD, 'src/routes/(shop)/index.page.azeroth': BAD, 'src/routes/a b.azeroth': BAD, 'src/routes/100%.azeroth': BAD, 'src/routes/c#.azeroth': BAD, 'src/routes/\u06a9\u0627\u0631\u062a.azeroth': BAD, 'tsconfig.json': config() } },
    'names:declaration-like': { files: { 'src/Card.d.azeroth': BAD, 'src/use.ts': "import Card from './Card.d.azeroth';\nexport const c = Card;\n", 'tsconfig.json': config() } },
    'names:declaration-in-the-middle': { files: { 'src/Bad.d.x.azeroth': 'export default component Bad()\n{\n    <div><p>x</div>\n}\n', 'tsconfig.json': config() } },
    'names:real-twin': { files: { 'src/Card.azeroth': BAD, 'src/Card.azeroth.ts': "export const real: number = 'x';\n", 'src/use.ts': "import { real } from './Card.azeroth';\nexport const r: string = real;\n", 'tsconfig.json': config() } },
    'names:minified': { files: { 'src/Card.min.azeroth': BAD, 'src/lib.min.ts': BAD_TS, 'tsconfig.json': config() } }
};
