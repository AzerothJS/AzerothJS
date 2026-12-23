// @vitest-environment node
//
// What a component returns. TypeScript would infer it from all its root holds, and give up where that is the component again,
// or a route that loads it. The projection makes the root's call a statement of its own, so the type is the root's alone.
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { config, errors, project, run } from './projects.ts';

const PATHS = { paths: { azerothjs: [fileURLToPath(new URL('../../../azerothjs/src/index.ts', import.meta.url)).replace(/\\/g, '/')] } };
const AZEROTH = config(PATHS);
const ITEM = 'interface Item { id: number; name: string; children: Item[] }\n';
const tree = (body: string, params = 'props: { node: Item }'): string => `${ ITEM }export default component Tree(${ params })\n{\n    ${ body }\n}\n`;
const AGAIN = '{ props.node.children.map((child) => <Tree node={ child } />) }';
const PANEL = 'export default component Panel(props: { title?: unknown; children?: unknown })\n{\n    <section>{ String(props.title) }</section>\n}\n';
const BESIDE = {
    'src/Panel.azeroth': PANEL,
    'src/box.ts': 'export const Box = (props: { children?: unknown }): HTMLElement => props.children as HTMLElement;\nexport { default as Panel } from \'./Panel.azeroth\';\n'
};

/** The errors of one component beside others. */
const check = (name: string, text: string, files: Record<string, string> = {}): string[] => errors(run(project(name.replace(/\W+/g, '-'), { 'tsconfig.json': AZEROTH, 'src/Tree.azeroth': text, ...BESIDE, ...files })));

describe('a component that renders itself', () =>
{
    it.each([
        ['in a hole', tree(`<li>{ props.node.name }${ AGAIN }</li>`)],
        ['in a Show', tree('<li><Show when={ props.node.children[0] } let={ child }><Tree node={ child } /></Show></li>')],
        ['below a Show', tree('<Show when={ props.node.children[0] } let={ child }><ul><Tree node={ child } /></ul></Show>')],
        ['below a list', tree('<For each={ props.node.children } key={ (item) => item.id } let={ child }><li><Tree node={ child } /></li></For>')],
        ['with its props taken apart', tree('<li>{ node.name }{ node.children.map((child) => <Tree node={ child } />) }</li>', '{ node }: { node: Item }')],
        ['in a fragment', tree(`<><b>{ props.node.name }</b><ul>${ AGAIN }</ul></>`)],
        ['below another component', `import Panel from './Panel.azeroth';\n${ tree(`<Panel title={ props.node.name }>${ AGAIN }</Panel>`) }`],
        ['below a function of a .ts file', `import { Box } from './box';\n${ tree(`<Box>${ AGAIN }</Box>`) }`],
        ['through a helper that returns by itself', tree('const rows = () => { return props.node.children.map((child) => <Tree node={ child } />); };\n    <li>{ rows() }</li>')],
        ['in a prop of a built-in root', tree(`<Show when={ props.node.id > 1 } fallback=${ AGAIN }><b>x</b></Show>`)],
        ['in a prop of a component root', `import Panel from './Panel.azeroth';\n${ tree(`<Panel title=${ AGAIN } />`) }`],
        ['in a prop of one imported without its ending', `import Panel from './Panel';\n${ tree(`<Panel title=${ AGAIN } />`) }`],
        ['in a prop of one that a .ts file passes on', `import { Panel } from './box';\n${ tree(`<Panel title=${ AGAIN } />`) }`],
        ['in a prop of one of a namespace', `import * as Ui from './box';\n${ tree(`<Ui.Panel title=${ AGAIN } />`) }`],
        ['after an early return', tree(`if (props.node.id === 0) { return null; }\n    <li>${ AGAIN }</li>`)],
        ['with a cleanup in a condition', tree(`if (props.node.id > 0) { effect { const timer = setTimeout(() => {}); return () => clearTimeout(timer); } }\n    <li>${ AGAIN }</li>`)],
        ['with names of components in its comments', tree(`// Show the children.\n    <Show when={ props.node.id > 1 } fallback=${ AGAIN }><b>x</b></Show>`, 'props: { /** Show this one. */ node: Item }')]
    ])('has a type: %s', (what, text) =>
    {
        expect(check(`itself ${ what }`, text)).toEqual([]);
        // The props are still checked where it does.
        expect(check(`itself wrong ${ what }`, text.replace('<Tree node={ child } />', '<Tree node={ 5 } />')).map((error) => error.replace(/^.* /, ''))).toEqual(['TS2322']);
    });

    it('has one where two render each other', () =>
    {
        const part = (own: string, other: string): string => `import ${ other } from './${ other }.azeroth';\nexport default component ${ own }(props: { depth: number })\n{\n    <div><Show when={ props.depth > 0 }><${ other } depth={ props.depth - 1 } /></Show></div>\n}\n`;
        expect(errors(run(project('each-other', { 'tsconfig.json': AZEROTH, 'src/A.azeroth': part('A', 'B'), 'src/B.azeroth': part('B', 'A') })))).toEqual([]);
    });

    it('has none where it is its own root, or two are each other\'s, which would never end', () =>
    {
        expect(check('own root', tree('<Tree node={ props.node } />'))).toEqual([]);
        const ring = 'component B(props: { n: number })\n{\n    <Tree n={ props.n } />\n}\nexport default component Tree(props: { n: number })\n{\n    <B n={ props.n } />\n}\n';
        expect(check('ring', ring)).toEqual(['src/Tree.azeroth(1,11) TS7023', 'src/Tree.azeroth(5,26) TS7023']);
    });
});

describe('a page that reads the route which loads it', () =>
{
    const routes = (how: string): string => `import { defineRoute } from 'azerothjs';\n${ how.startsWith('component') ? "import User from './pages/User.azeroth';\n" : '' }export const userRoute = defineRoute('/users/:id', { ${ how }, loader: async ({ params }): Promise<{ id: string; name: string }> => ({ id: params.id, name: 'Ada' }) });\n`;
    const LAZY = "lazy: () => import('./pages/User.azeroth')";

    it.each([
        ['an element', LAZY, '', '<article><h1>{ user.data()?.name }</h1></article>'],
        ['an element, and the route names it directly', 'component: User', '', '<article><h1>{ user.data()?.name }</h1></article>'],
        ['a component given what the loader gives', LAZY, "import Panel from '../Panel.azeroth';", '<Panel title={ user.data()?.name } />'],
        ['one imported without its ending', LAZY, "import Panel from '../Panel';", '<Panel title={ user.data()?.name }><b>x</b></Panel>']
    ])('knows what its loader gives, when its root is %s', (what, how, more, root) =>
    {
        const files = (body: string): Record<string, string | object> => ({
            ...BESIDE, 'tsconfig.json': AZEROTH, 'src/routes.ts': routes(how),
            'src/pages/User.azeroth': `import { useLoader } from 'azerothjs';\nimport { userRoute } from '../routes';\n${ more }\nexport default component User()\n{\n    const user = useLoader(userRoute);\n    ${ body }\n}\n`.replace('{\n    const user = useLoader(userRoute);\n', '{ const user = useLoader(userRoute);\n')
        });
        const name = what.replace(/\W+/g, '-');
        expect(errors(run(project(`route-${ name }`, files(root))))).toEqual([]);
        expect(errors(run(project(`route-wrong-${ name }`, files(root.replace('.name', '.nam')))))).toEqual(['src/pages/User.azeroth(6,33) TS2551']);
    });
});

describe('what a component returns, for who calls it', () =>
{
    const LIB = `export type Picked<V> = HTMLElement & { value: V };
export function Choice<V extends string>(props: { value: V; onPick: (value: V) => void }): Picked<V> { return props as never; }
export function Button(props: { href: string }): HTMLAnchorElement;
export function Button(props: { onClick: () => void }): HTMLButtonElement;
export function Button(props: object): HTMLElement { return props as never; }
export function Box<K extends keyof HTMLElementTagNameMap>(props: { as: K }): HTMLElementTagNameMap[K] { return props as never; }
export const resize = (size: 'small' | 'large'): void => void size;
`;
    const PICK = "import { Choice } from './lib';\nexport { Button, Box } from './lib';\nexport default component Pick<V extends string>(props: { value: V; onPick: (value: V) => void })\n{\n    <Choice value={ props.value } onPick={ props.onPick } />\n}\n";
    const SAME = 'type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;\n';

    it.each([
        ['an element', tree('<li>x</li>'), 'HTMLElement'],
        ['an element of a drawing', tree('<svg><circle /></svg>'), 'HTMLElement'],
        ['a built-in', tree('<Show when={ true }><b>x</b></Show>'), 'MountNode'],
        ['a fragment of text and an element', tree('<>a<b>x</b></>'), '(string | HTMLElement)[]'],
        ['a fragment with a hole', tree('<><b>x</b>{ props.node.id }</>'), '(number | HTMLElement)[]'],
        ['an element or an early return', tree('if (props.node.id === 0) { return null; }\n    <li>x</li>'), 'HTMLElement | null'],
        ['nothing', tree('const n = props.node.id;'), 'void'],
        ['a component', `import Panel from './Panel.azeroth';\n${ tree('<Panel><b>x</b></Panel>') }`, 'HTMLElement'],
        ['a component given a callback', `import Panel from './Panel.azeroth';\n${ tree('<Panel>{ (n: number) => <b>{ n }</b> }</Panel>') }`, 'HTMLElement'],
        ['a component of its own', `import Panel from './Panel.azeroth';\n${ tree('const Row = props.node.id > 1 ? Panel : () => null;\n    <Row />') }`, 'HTMLElement | null'],
        ['a component it is given', tree('<As />', '{ as: As }: { node: Item; as: () => HTMLCanvasElement }'), 'HTMLCanvasElement'],
        ['one that hides an import of its name', `import Panel from './Panel.azeroth';\n${ tree('if (props.node.id > 1) { var Panel = () => null; } else { var Panel = () => null; }\n    <Panel />') }`, 'null'],
        ['a function by the overload its props choose', `import { Button } from './lib';\n${ tree('<Button href="/" />') }`, 'HTMLAnchorElement'],
        ['a function by a prop it is given', `import { Box } from './lib';\n${ tree('<Box as="canvas" />') }`, 'HTMLCanvasElement'],
        ['a function that has a built-in\'s name', `import { Button as Show } from './lib';\n${ tree('<Show href="/" />') }`, 'HTMLAnchorElement'],
        ['the same through a .azeroth file', `import { Box } from './Pick.azeroth';\n${ tree('<Box as="canvas" />') }`, 'HTMLCanvasElement'],
        ['an overload through a .azeroth file', `import { Button } from './Pick.azeroth';\n${ tree('<Button href="/" />') }`, 'HTMLAnchorElement'],
        ['a generic component, whose callback takes what it is given', `import Pick from './Pick.azeroth';\nimport { resize } from './lib';\n${ tree('<Pick value="small" onPick={ (size) => resize(size) } />') }`, "Picked<'small'>"],
        ['an element, beside a type called ReturnType', `interface ReturnType { box: number }\n${ tree('<li>{ props.r.box }</li>', 'props: { node: Item; r: ReturnType }') }`, 'HTMLElement']
    ])('is the type of its root: %s', (what, text, type) =>
    {
        const use = (expected: string): Record<string, string> => ({
            'src/lib.ts': LIB, 'src/Pick.azeroth': PICK,
            'src/use.ts': `import Tree from './Tree.azeroth';\nimport type { MountNode } from 'azerothjs';\nimport type { Picked } from './lib';\n${ SAME }export type Used = MountNode | Picked<string>;\nexport const same: Same<ReturnType<typeof Tree>, ${ expected }> = true;\n`
        });
        expect(check(`returns ${ what }`, text, use(type))).toEqual([]);
        expect(check(`returns another than ${ what }`, text, use('Date'))).toEqual(['src/use.ts(6,14) TS2322']);
    });

    it('is known of an element and a built-in where nothing has to have a type', () =>
    {
        const files = (root: string, type: string): Record<string, string | object> => ({
            'tsconfig.json': config({ ...PATHS, noImplicitAny: false }), 'src/Tree.azeroth': tree(root),
            'src/use.ts': `import Tree from './Tree.azeroth';\nimport type { MountNode } from 'azerothjs';\n${ SAME }export type Used = MountNode;\nexport const same: Same<ReturnType<typeof Tree>, ${ type }> = true;\n`
        });
        expect(errors(run(project('loose-element', files(`<li>${ AGAIN }</li>`, 'HTMLElement'))))).toEqual([]);
        expect(errors(run(project('loose-built-in', files(`<Show when={ true }>${ AGAIN }</Show>`, 'MountNode'))))).toEqual([]);
    });
});
