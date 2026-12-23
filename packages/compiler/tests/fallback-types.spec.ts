// @vitest-environment node
//
// A `fallback` in markup takes what its component renders there: the function itself, in place or by name, or what it
// would answer. The build's type check and azeroth check say the same of each value, at the author's text.
import { beforeAll, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { typeCheckModuleTS } from '../src/typecheck-ts.ts';
import { OnDisk } from './check/on-disk.ts';

const HEAD = `import { Routes } from 'azerothjs';
import type { Child } from 'azerothjs';

declare const flag: boolean;
declare const maybe: (() => HTMLElement) | undefined;
declare const given: { fallback?: Child; exact: Child };
const named = () => <b>named</b>;
const failed = (error: unknown, reset: () => void) => <button onClick={ reset }>{ String(error) }</button>;
const strict = (error: Error, reset: () => void) => <button onClick={ reset }>{ error.message }</button>;
const pick = (label: string) => (error: unknown) => <b>{ label }{ String(error) }</b>;
const held = { failed, text: 'text' };
component Plain() { <b>plain</b> }
component Titled(props: { title?: string }) { <b>{ props.title }</b> }
`;
const app = (markup: string): string => `${ HEAD }export component App { state label = 'one'; const view = <b>view</b>; <main>${ markup }{ label }{ view }</main> }\n`;

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check', 'diagnostics', 'fixtures', 'Fallback.azeroth');
const project = new OnDisk();

const build = (source: string): string[] => typeCheckModuleTS(source, { fileName: FILE }).map((each) => `${ each.code.slice('azeroth/'.length) } ${ source.slice(each.start, each.end) }`);

/** The text each error of azeroth check is reported over; hints about unused names aside. */
function check(source: string): string[]
{
    const lines = source.split('\n');
    const offset = ({ line, character }: { line: number; character: number }): number => lines.slice(0, line).reduce((sum, each) => sum + each.length + 1, character);
    return project.check('Fallback.azeroth', source).filter((each) => typeof each.code === 'number' && each.code !== 6133 && each.code !== 6196).map((each) => source.slice(offset(each.range.start), offset(each.range.end)));
}

const AROUND: Array<[string, (value: string) => string]> = [
    ['Show', (value) => `<Show when={ flag } fallback={ ${ value } }><i>x</i></Show>`],
    ['Switch', (value) => `<Switch fallback={ ${ value } }><Match when={ flag }><i>x</i></Match></Switch>`],
    ['Suspense', (value) => `<Suspense on={ [] } fallback={ ${ value } }><i>x</i></Suspense>`],
    ['ErrorBoundary', (value) => `<ErrorBoundary fallback={ ${ value } }><i>x</i></ErrorBoundary>`],
    ['Routes', (value) => `<Routes fallback={ ${ value } } />`]
];

// The first checks start TypeScript, which takes longer than a row may on a loaded machine.
beforeAll(() => void [build(app('<p>x</p>')), check(app('<p>x</p>'))], 60_000);

describe.each(AROUND)('the fallback of %s', (tag, around) =>
{
    it.each([
        ['an arrow', '() => <b>x</b>'],
        ['an arrow that answers text', '() => \'text\''],
        ['an arrow that answers nothing', '() => null'],
        ['an arrow that answers a function', '() => named'],
        ['markup', '<b>x</b>'],
        ['several roots', '<><b>x</b>text</>'],
        ['a function by name', 'named'],
        ['one that may be missing', 'maybe'],
        ['one of two', 'flag ? named : null'],
        ['markup or nothing', 'flag && <b>x</b>'],
        ['a component by name', 'Plain'],
        ['a component that needs no prop', 'Titled'],
        ['whatever a hole shows', 'given.exact'],
        ['a prop of such a type', 'given.fallback'],
        ['such a value or markup', 'given.fallback ?? <b>x</b>'],
        ['an element', 'view'],
        ['text', '\'text\''],
        ['text of a member', 'held.text'],
        ['a state', 'label'],
        ['a number', '404'],
        ['nothing', 'null'],
        ['a list', '[<b>x</b>, \'text\', named]']
    ])('may be %s', (_what, value) =>
    {
        const source = app(around(value));
        expect([build(source), check(source)]).toEqual([[], []]);
    });

    it.each([
        ['an object', '{ a: 1 }', 'a'],
        ['a promise', 'Promise.resolve(named)', 'Promise.resolve(named)'],
        ['a date', 'new Date(0)', 'new Date(0)'],
        ['true', 'true', 'true']
    ])('is not %s', (_what, value, over) =>
    {
        const source = app(around(value));
        expect([build(source), check(source)]).toEqual([[`prop-type ${ over }`], [over]]);
    });

    it('is no arrow that answers an object', () =>
    {
        const source = app(around('() => ({ a: 1 })'));
        expect(build(source)).toEqual(check(source).map((over) => `prop-type ${ over }`));
        expect(check(source)).toHaveLength(1);
    });

    it.each([
        ['by name', 'failed'],
        ['as a member', 'held.failed'],
        ['made by a call', 'pick(\'Oh\')'],
        ['one of two', 'flag ? failed : named']
    ])('takes the error and reset in an ErrorBoundary alone: %s', (_how, value) =>
    {
        const source = app(around(value));
        expect([build(source), check(source)]).toEqual(tag === 'ErrorBoundary' ? [[], []] : [[`prop-type ${ value }`], [value]]);
    });
});

it('says nothing of a fallback whose component has no type', () =>
{
    const source = app('<Routes fallback={ null } />').replace('from \'azerothjs\'', 'from \'not-installed\'');
    expect([build(source), check(source)]).toEqual([[], ['\'not-installed\'']]);
});

describe('the fallback of an ErrorBoundary', () =>
{
    const around = AROUND.find(([tag]) => tag === 'ErrorBoundary')![1];

    it.each([
        ['both', '(error, reset) => <button onClick={ () => reset() }>{ String(error) }</button>', '(error, reset) => <button onClick={ () => reset(1) }>{ String(error) }</button>', '1'],
        ['the error alone', '(error) => <pre>{ String(error) }</pre>', '(error) => <pre>{ error.stack }</pre>', 'error']
    ])('types the parameters of an arrow, also in a condition: %s', (_which, right, wrong, over) =>
    {
        for (const form of [(arrow: string) => arrow, (arrow: string) => `flag && (${ arrow })`, (arrow: string) => `flag ? ${ arrow } : null`])
        {
            expect([check(app(around(form(right)))), check(app(around(form(wrong))))]).toEqual([[], [over]]);
        }
    });

    it('is not a function by name that asks for a narrower error', () =>
    {
        const source = app(around('strict'));
        expect([build(source), check(source)]).toEqual([['prop-type strict'], ['strict']]);
    });
});
