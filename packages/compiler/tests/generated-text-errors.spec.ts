// @vitest-environment node
//
// TypeScript places some errors on text the projection writes itself: the quoted key of a kebab-case prop, the keys and
// the write-back of a `bind:`, the `children` key of a render callback, the parentheses around a source or a value. The
// projection records what each stands for, so the build's type check and azeroth check report an error that covers one
// exactly at the author's text. Any other error on generated text is the projection's own.
import { beforeAll, describe, it, expect } from 'vitest';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { AzerothChecker } from '../src/check/checker.ts';
import { CodeMapping, type MappingSegment } from '../src/mapping.ts';
import { generateVirtualCode, UNCHECKED_KEY } from '../src/project.ts';
import { typeCheckModuleTS } from '../src/typecheck-ts.ts';

const HEAD = `interface One { a: string }
declare const id: number;
declare const wrong: ((n: number) => void) | undefined;
declare const same: () => boolean;
component Card(props: { a?: number, 'data-size'?: 'small' | 'large', 'aria-owner'?: string, 'data-one'?: One }) { <p>x</p> }
component Must(props: { a?: number, 'data-size': 'small' | 'large' }) { <p>x</p> }
component Field(props: { label?: string, value: string, onInput: (event: string) => void }) { <p>x</p> }
component Deaf(props: { label?: string, value: string }) { <p>x</p> }
component Numb(props: { label?: string, value: string, onInput: (event: number) => void }) { <p>x</p> }
component Bare(props: { a: number }) { <p>x</p> }
component Rows(props: { children: (n: number) => string, a?: number }) { <p>x</p> }
component Text(props: { value: string | number, onInput: (text: string) => void }) { <p>x</p> }
component Maybe(props: { value?: string | null, onInput: (text: string) => void }) { <p>x</p> }
component Late(props: { value: string, onInput?: (text: string) => void | Promise<void> }) { <p>x</p> }
component Veto(props: { value: string, onInput?: (text: string) => boolean }) { <p>x</p> }
component List<T>(props: { value: T, options: T[], onInput: (value: T) => void }) { <p>x</p> }
component Moved(props: { value: string, onInput: (event: Event) => void }) { <p>x</p> }
component Sparse(props: { a?: number, [at: number]: Date }) { <p>x</p> }
component Group(props: { value?: number | null, onInput: (value: number) => void }) { <p>x</p> }
component Odd(props: { checked: boolean, onChange: (text: string) => void }) { <p>x</p> }
declare function Sized(props: { 'data-size': 'small' }): HTMLElement;
declare function Sized(props: { 'data-size': 'large' }): HTMLElement;
declare function Either(props: { text: string }): HTMLElement;
declare function Either(props: { count: number }): HTMLElement;
const spin = () => <p>wait</p>;
const log = (text: string): void => { void text; };
declare const given: ((text: string) => void) | undefined;
`;
const BODY = "state name = ''; state on = false; void on; state count = 0; state size: 'small' | 'large' = 'small'; void size; form login = { age: 1, email: '', group: null }; state picked = null; state later with { name: 'later' }; form items[] = { qty: 1 }; void name; void count; void login; void items;";
const app = (markup: string, script = ''): string => `${ HEAD }export component App { ${ BODY } ${ script } ${ markup } }\n`;

const here = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.join(here, 'check', 'diagnostics', 'fixtures', 'Generated.azeroth');
const service = new AzerothChecker(path.dirname(FILE), fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)));

/** What the build's check reports: each finding's class and the text it is reported over. */
const build = (source: string): string[] => typeCheckModuleTS(source, { fileName: FILE }).map((each) => `${ each.code.slice('azeroth/'.length) } ${ source.slice(each.start, each.end) }`);

/** The text each error of azeroth check is reported over; hints about unused names aside. */
function check(source: string): string[]
{
    const uri = pathToFileURL(FILE).href;
    service.didChange(uri, source);
    const lines = source.split('\n');
    const offset = ({ line, character }: { line: number; character: number }): number => lines.slice(0, line).reduce((sum, each) => sum + each.length + 1, character);
    return service.getDiagnostics(uri).filter((each) => typeof each.code === 'number' && each.code !== 6133 && each.code !== 6196).map((each) => source.slice(offset(each.range.start), offset(each.range.end)));
}

// The first checks start TypeScript, which takes longer than a row may on a loaded machine.
beforeAll(() => void [build(app('<p>x</p>')), check(app('<p>x</p>'))], 60_000);

describe('an error on text the projection wrote', () =>
{
    // [what, the markup, the build's findings, azeroth check's places]; the first attribute and a later one alike.
    it.each<[string, string, string[], string[]]>([
        ['a wrong literal for a kebab-case prop', '<Card a={ 1 } data-size="smal" />', ['prop-type data-size'], ['data-size']],
        ['the same as the first attribute', '<Card data-size="smal" a={ 1 } />', ['prop-type data-size'], ['data-size']],
        ['a wrong expression for a kebab-case prop', '<Card a={ 1 } data-size={ id } />', ['prop-type data-size'], ['data-size']],
        ['a member a kebab-case prop lacks', '<Card a={ 1 } data-one={ {} } />', ['prop-type data-one'], ['data-one']],
        ['a missing kebab-case prop', '<Must a={ 1 } />', ['prop-missing <Must'], ['M']],
        ['a bound value of another type', '<Field label="a" bind:value={ count } />', ['prop-type bind:value', 'prop-type count'], ['bind:value', 'count']],
        ['a misspelled bound prop', '<Field label="a" bind:vaule={ name } />', ['prop-type bind:vaule'], ['bind:vaule']],
        ['a bound prop the component does not declare', '<Field value="x" bind:nope={ name } />', ['prop-type bind:nope'], ['bind:nope']],
        ['an undeclared name without a hyphen', '<Card a={ 1 } on:click={ log } />', ['prop-type on:click'], ['on:click']],
        ['a class directive, which a component ignores', '<Card class:active={ on } data-id="x" />', ['prop-type class:active'], ['class:active']],
        ['a binding a component has no callback for', '<Deaf label="a" bind:value={ name } />', ['prop-type bind:value'], ['bind:value']],
        ['a callback that takes another type', '<Numb label="a" bind:value={ name } />', ['prop-type name'], ['name']],
        ['a render callback for a component without children', '<Bare a={ 1 }>{ (n: number) => <p>{ n }</p> }</Bare>', ['prop-type (n: number) => <p>{ n }</p>'], ['(n: number) => <p>{ n }</p>']],
        ['a render callback of another type', '<Rows a={ 1 }>{ (n: string) => n }</Rows>', ['prop-type (n: string) => n'], ['(n: string) => n']],
        ['a wrong handler before a binding of its callback', '<Field onInput={ (n: number) => n } bind:value={ name } />', ['prop-type onInput'], ['onInput']],
        ['the same after it', '<Field bind:value={ name } onInput={ (n: number) => n } />', ['prop-type onInput'], ['onInput']],
        ['a wrong binding beside a right handler', '<Numb onInput={ (n) => n } bind:value={ name } />', ['prop-type name'], ['name']],
        ['a handler called in place of given', '<Field bind:value={ name } onInput={ log(name) } />', ['prop-type onInput'], ['onInput']],
        ['a number that a condition may give', '<Field bind:value={ name } onInput={ count && log } />', ['prop-type onInput'], ['onInput']],
        ['an optional handler of another type', '<Field bind:value={ name } onInput={ wrong } />', ['prop-type onInput'], ['onInput']],
        ['the same before it', '<Numb bind:value={ name } onInput={ (n) => n } />', ['prop-type name'], ['name']],
        ['a wrong binding of checked beside one', '<Odd bind:checked={ on } onChange={ log } />', ['prop-type on'], ['on']],
        ['a wrong call in the body of a handler beside a binding', '<Field bind:value={ name } onInput={ (text) => { Math.abs(text); } } />', ['prop-type text'], ['text']],
        ['a value given an event', '<Moved bind:value={ name } />', ['prop-type name'], ['name']],
        ['a bound value before a comment', '<Moved bind:value={ name // note\n } />', ['prop-type name // note\n'], ['name // note\n']],
        ['a state given text for a number', '<Text bind:value={ count } />', ['prop-type count'], ['count']],
        ['a field given a number for text', '<Numb bind:value={ login.email } />', ['prop-type login.email'], ['login.email']],
        ['a wrong prop of a component with overloads', '<Either txt="x" />', ['prop-type txt'], ['txt']],
        ['a wrong value for a kebab-case prop of one', '<Sized data-size="smal" />', ['prop-type data-size'], ['data-size']],
        ['a wrong prop of one beside an undeclared name', '<Either data-id="x" txt="x" />', ['prop-type txt'], []],
        ['a wrong assertion of the author\'s, which is left to azeroth check', '<Card a={ Number(count as boolean) } />', [], ['count as boolean']],
        // TypeScript stops at the first undeclared name. The build looks again without those that are allowed.
        ['a prop missing beside an undeclared name', '<Must data-id="x" a={ 1 } />', ['prop-missing <Must'], []],
        ['a prop misspelled beside two', '<Bare data-id="x" data-of="y" b={ 1 } />', ['prop-type b'], []],
        ['a prop missing beside a name of three letters', '<Must a-b="x" a={ 1 } />', ['prop-missing <Must'], []]
    ])('is reported where that text stands for something: %s', (_what, markup, built, checked) =>
    {
        const source = app(markup);
        expect(build(source)).toEqual(built);
        expect(check(source)).toEqual(checked);
    });

    it.each([
        ['an undeclared kebab-case name, as in JSX', '<Card a={ 1 } data-id="x" aria-label="y" />'],
        ['the same with no other attribute', '<Card data-id={ id } />'],
        ['the same on a component with overloads', '<Either data-id="x" text="x" />'],
        ['the same on one that declares numbered props', '<Sparse data-id="x" a={ 1 } />'],
        ['a right binding', '<Field label="a" bind:value={ name } />'],
        ['a right callback', '<Rows a={ 1 }>{ (n) => n.toFixed() }</Rows>'],
        ['the author\'s own handler before a binding of its callback', '<Field onInput={ log } bind:value={ name } />'],
        ['the same after it', '<Field bind:value={ name } onInput={ (text) => log(text.trim()) } />'],
        ['a binding after a spread', '<Field { ...{ label: \'a\' } } bind:value={ name } />'],
        ['a callback that may answer a promise', '<Late bind:value={ name } />'],
        ['a callback that has to answer', '<Veto bind:value={ name } />'],
        ['text for one of the names a state takes', '<Field bind:value={ size } />'],
        ['a list of those names', '<List bind:value={ size } options={ [\'small\', \'large\'] } />'],
        ['a state that starts as null', '<Maybe bind:value={ picked } />'],
        ['a state that starts without a value', '<Maybe bind:value={ later } />'],
        ['a field that starts as null', '<Group bind:value={ login.group } />'],
        ['text for a number of a form', '<Text bind:value={ login.age } onInput={ log } />'],
        ['text for a number of a form\'s row', '<For each={ items.rows() } key={ (row) => row.key } let={ row }><Text bind:value={ row.qty } /></For>'],
        ['an optional handler beside a binding', '<Field bind:value={ name } onInput={ given } />'],
        ['a condition for one', '<Field onInput={ count > 1 && log } bind:value={ name } />'],
        ['a target that is no name, which has a finding of its own', '<Field bind:value={ (name as string) } />'],
        ['a fallback in place', '<Suspense on={ [] } fallback={ <p>wait</p> }><p>x</p></Suspense>'],
        ['a fallback by name', '<Suspense on={ [] } fallback={ spin }><p>x</p></Suspense>'],
        ['no fallback', '<Suspense on={ [] } fallback={ null }><p>x</p></Suspense>'],
        ['a condition that is a function, in a hole', '<div>{ name && <Show when={ () => count > 1 }><p>x</p></Show> }</div>']
    ])('is none: %s', (_what, markup) =>
    {
        expect([build(app(markup)), check(app(markup))]).toEqual([[], []]);
    });

    it.each([
        ['the source of a resource', 'resource r = async (n: number) => n with { source: name }; void r;', 'name'],
        ['a selector whose values its own equals does not take', 'selector s = name with { equals: (a: number, b: number) => a === b }; void s;', 'name'],
        ['the value of a form', 'form f = 5; void f;', '5']
    ])('is reported by azeroth check in the script too: %s', (_what, script, over) =>
    {
        const source = app('<p>x</p>', script);
        expect(build(source)).toEqual([]);
        expect(check(source)).toEqual([over]);
    });

    it.each([
        ['typed', '([n, text]: [number, string]) => Promise.resolve(text + n)'],
        ['untyped', '([n, text]) => Promise.resolve(text.trim() + n.toFixed())']
    ])('is none for a pair of the right types as a source: %s', (_what, fetcher) =>
    {
        expect(check(app('<p>x</p>', `resource r = ${ fetcher } with { source: [count, name] }; void r;`))).toEqual([]);
    });
});

describe('a quoted name', () =>
{
    it.each(['a-b', 'a-', 'data-id'])('leaves room for the key the build writes over it: %s', (name) =>
    {
        const { code } = generateVirtualCode(app(`<Must ${ name }="x" />`));
        const start = code.indexOf(`'${ name }'`);
        expect(code.slice(start + Math.max(UNCHECKED_KEY.length, name.length + 2))).toMatch(/^: 'x'/);
    });
});

describe('CodeMapping.standInAt', () =>
{
    const at = (generatedStart: number, generatedEnd: number, sourceStart: number, sourceEnd: number, kind: MappingSegment['kind']): MappingSegment => ({ generatedStart, generatedEnd, sourceStart, sourceEnd, kind });
    // Generated: a quoted key at 7-13, a value in parentheses at 15-22 with its text at 16-21.
    const [key, value] = [at(7, 13, 106, 110, 'name'), at(15, 22, 120, 125, 'attribute')];
    const mapping = new CodeMapping([at(16, 21, 120, 125, 'attribute')], [key, value]);

    it('answers for exactly the text that stands for something', () =>
    {
        expect([mapping.standInAt(7, 13), mapping.standInAt(15, 22)]).toEqual([key, value]);
        for (const [start, end] of [[7, 12], [8, 13], [16, 21], [15, 21], [7, 22], [13, 15]] as const)
        {
            expect(mapping.standInAt(start, end), `${ start }-${ end }`).toBeNull();
        }
    });
});
