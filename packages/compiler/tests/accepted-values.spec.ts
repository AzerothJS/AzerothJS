// @vitest-environment node
//
// Values that work and that the types once refused: a ref box made for a wider element, and lists that are readonly or
// not there yet. The build's type check and azeroth check say the same of each, and still name the wrong ones.
import { beforeAll, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { typeCheckModuleTS } from '../src/typecheck-ts.ts';
import { OnDisk } from './check/on-disk.ts';

const HEAD = `import { createMemoryHistory, createRef, createResource, createRouter, Suspense, TransitionGroup, VirtualList } from 'azerothjs';
import type { Ref, Resource } from 'azerothjs';

interface Row { id: number; name: string }
declare const nullable: Row[] | null;
declare const optional: Row[] | undefined;
declare const frozen: readonly Row[];
declare const watched: readonly Resource<unknown>[];
declare const either: Ref | ((element: HTMLElement) => void);
declare const mixed: Ref | Ref<HTMLInputElement>;
declare const nothing: unknown;
`;
const app = (body: string, markup: string): string => `${ HEAD }export default component App(props: { box?: Ref; held: { box: Ref }; rows?: readonly Row[] })\n{\n    ${ body }\n\n    <main>${ markup }</main>\n}\n`;
const button = (value: string): string => `<button ref={ ${ value } }>x</button>`;
const list = (each: string): string => `<ul><For each={ ${ each } } key={ (item) => item.id } let={ item } index={ i }><li>{ i + 1 } { item.name }</li></For></ul>`;

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check', 'diagnostics', 'fixtures', 'Accepted.azeroth');
const project = new OnDisk();

const build = (source: string): string[] => typeCheckModuleTS(source, { fileName: FILE }).map((each) => `${ each.code.slice('azeroth/'.length) } ${ source.slice(each.start, each.end) }`);

/** The number and the text of each error of azeroth check; hints about unused names aside. */
function check(source: string): string[]
{
    const lines = source.split('\n');
    const offset = ({ line, character }: { line: number; character: number }): number => lines.slice(0, line).reduce((sum, each) => sum + each.length + 1, character);
    return project.check('Accepted.azeroth', source).filter((each) => typeof each.code === 'number' && ![6133, 6192, 6196].includes(each.code)).map((each) => `${ each.code } ${ source.slice(offset(each.range.start), offset(each.range.end)) }`);
}

// The first checks start TypeScript, which takes longer than a row may on a loaded machine.
beforeAll(() => void [build(app('', '')), check(app('', ''))], 60_000);

describe('a ref takes a box', () =>
{
    it.each([
        ['for every HTML element', 'const box = createRef();', button('box')],
        ['for every element', 'const box = createRef<Element>();', button('box')],
        ['for this element', 'const box = createRef<HTMLButtonElement>();', button('box')],
        ['of the type it is written with', 'const box: { current: HTMLElement | null } = { current: null };', button('box')],
        ['that is a prop and may be missing', '', button('props.box')],
        ['deeper in a prop', '', button('props.held.box')],
        ['in a state', 'state box = createRef();', button('box')],
        ['with a comment beside it', '', button('props.box /* of the page */')],
        ['or a callback', '', button('either')],
        ['for every SVG element', 'const box = createRef<SVGElement>();', '<svg><circle ref={ box } /></svg>']
    ])('%s', (_what, body, markup) =>
    {
        const source = app(body, markup);
        expect([build(source), check(source)]).toEqual([[], []]);
    });

    it.each([
        ['for a narrower element', 'const box = createRef<HTMLInputElement>();', 'box'],
        ['for another one', 'const box = createRef<SVGElement>();', 'box'],
        ['that may be for a narrower one', '', 'mixed'],
        ['of an unknown type', '', 'nothing'],
        ['that is a number', 'const box = 5;', 'box'],
        ['that is a word', '', 'true']
    ])('but not one %s', (_what, body, value) =>
    {
        const source = app(body, button(value));
        expect([build(source), check(source)]).toEqual([[`ref-type ${ value }`], [`1360 ${ value }`]]);
    });

    it.each([['name', 'missing', 2304, 'missing'], ['member', 'props.nope', 2339, 'nope']])('and an unknown %s is told once', (_what, value, code, over) =>
    {
        expect(check(app('', button(value)))).toEqual([`${ code } ${ over }`]);
    });
});

describe('a list takes rows', () =>
{
    it.each([
        ['of a resource that has not loaded', 'const rows = createResource(() => Promise.resolve([] as Row[]));', list('rows.data()')],
        ['that are null', '', list('nullable')],
        ['that are undefined', '', list('optional')],
        ['that are readonly', '', list('frozen')],
        ['of a prop that may be missing', '', list('props.rows')],
        ['from a getter', 'const get = () => frozen;', list('get')],
        ['from a getter that may have none', 'const get = () => nullable;', list('get')],
        ['in a TransitionGroup', '', '<ul><TransitionGroup each={ frozen } key={ (item) => item.id } name="x">{ (item) => <li>{ item.name }</li> }</TransitionGroup></ul>'],
        ['in a VirtualList', '', '<VirtualList each={ () => frozen } key={ (item) => item.id } itemHeight={ 20 } height={ 100 }>{ (item) => <p>{ item().name }</p> }</VirtualList>'],
        ['of resources to wait for', '', '<Suspense on={ watched } fallback={ null }><b>x</b></Suspense>'],
        ['of a router\'s loaders', "const router = createRouter({ routes: [], history: createMemoryHistory('/') });", '<Suspense on={ router.loaders } fallback={ null }><b>x</b></Suspense>']
    ])('%s', (_what, body, markup) =>
    {
        const source = app(body, markup);
        expect([build(source), check(source)]).toEqual([[], []]);
    });

    it.each([['a number', '5'], ['text', '\'ab\''], ['a row', 'frozen[0]!']])('but not %s', (_what, value) =>
    {
        const source = app('', list(value));
        expect(build(source)).toEqual(['prop-type each']);
        expect(check(source).some((each) => each.endsWith(` ${ value }`))).toBe(true);
    });

    it('and knows each row', () =>
    {
        for (const each of ['nullable', 'frozen', '() => nullable'])
        {
            expect(check(app('', list(each).replace('item.name', 'item.nope')))).toEqual(['2339 nope']);
        }
    });
});
