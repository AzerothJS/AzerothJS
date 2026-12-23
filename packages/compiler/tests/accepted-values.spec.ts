// @vitest-environment node
//
// Values that work and that the types once refused: a ref box made for a wider element. The build's type check and
// azeroth check say the same of each, and still name the wrong ones.
import { beforeAll, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { typeCheckModuleTS } from '../src/typecheck-ts.ts';
import { OnDisk } from './check/on-disk.ts';

const HEAD = `import { createRef } from 'azerothjs';
import type { Ref } from 'azerothjs';

declare const either: Ref | ((element: HTMLElement) => void);
declare const mixed: Ref | Ref<HTMLInputElement>;
declare const nothing: unknown;
`;
const app = (body: string, markup: string): string => `${ HEAD }export default component App(props: { box?: Ref; held: { box: Ref } })\n{\n    ${ body }\n\n    <main>${ markup }</main>\n}\n`;
const button = (value: string): string => `<button ref={ ${ value } }>x</button>`;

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
