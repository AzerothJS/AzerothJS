// @vitest-environment happy-dom
//
// Markup kept in a constant and shown later. While a page is taken over, markup is only made to adopt what the server
// wrote; shown after that, it is the node it adopted, or one built then, as on a page the browser rendered.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hydrate, renderToString } from 'azerothjs';
import { compile, mainOf, MODES, open } from './page.ts';

const hook: { turn?: () => void; add?: () => void; log: string[] } = { log: [] };

const app = (markup: string): string => `import { createContext, Dynamic, For, Match, Portal, provideContext, Show, Suspense, Switch, Transition, TransitionGroup, useContext } from 'azerothjs';
import type { MountNode } from 'azerothjs';

const Theme = createContext('none');

component Box(props: { inner: MountNode })
{
    <u>{ props.inner }</u>
}

component Keeps(props: { inner: MountNode })
{
    const inner = props.inner;
    <u>{ inner }</u>
}

component KeepsBeside(props: { inner: MountNode })
{
    const inner = props.inner;
    <u>x{ inner }y</u>
}

component Frame(props: { make: () => HTMLElement })
{
    const Made = props.make;
    <u><Made /></u>
}

/** Makes markup under a context of its own, for somebody else to show. */
component Maker(props: { give: (made: HTMLElement) => void })
{
    provideContext(Theme, 'light');
    props.give(<Show when={ true }><Themed /></Show>);
    <i>x</i>
}

component Counter()
{
    state n = 0;
    const theme = useContext(Theme);
    hook.add = () => n++;
    hook.log.push('+');
    dispose
    {
        hook.log.push('-');
    }

    <b class={ theme }>{ n }</b>
}

component Themed()
{
    const theme = useContext(Theme);
    <b>{ theme }</b>
}

component Inner(props: { on: boolean })
{
    derived on = props.on;
    const view = <Counter />;
    const plain = <b>held</b>;
    const nested = <section><i>a</i>{ plain }</section>;
    const several = <><b>one</b><i>two</i></>;
    const branch = <Show when={ true }><b>branch</b></Show>;
    const late = <Show when={ true }><Themed /></Show>;
    const list = <For each={ [1, 2] } key={ (n) => n } let={ n }><li>{ n }</li></For>;
    const rows: Record<string, HTMLElement> = { a: <li>a</li>, b: <li>b</li> };
    let made: HTMLElement | null = null;
    void [view, plain, nested, several, branch, late, list, rows, made];

    <main>${ markup }</main>
}

export default component App()
{
    provideContext(Theme, 'dark');
    state on = false;
    hook.turn = () => on = !on;

    <div><Inner on={ on } /></div>
}
`;

const inMain = (html: string): string => mainOf(/<main>.*<\/main>/s.exec(html)?.[0] ?? '');

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() =>
{
    hook.log = [];
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() =>
{
    warn.mockRestore();
    document.body.replaceChildren();
});

describe.each(MODES)('markup held in a constant, shown after %s', (mode) =>
{
    const place = '<span style="display: none;" data-azeroth-portal=""></span>';
    const LATER: Array<[string, string, string, string]> = [
        ['by a hole', '{ on ? plain : null }', '', '<b>held</b>'],
        ['by a hole beside others', '<i>x</i>{ on ? plain : null }<i>y</i>', '<i>x</i><i>y</i>', '<i>x</i><b>held</b><i>y</i>'],
        ['by a Show', '<Show when={ on }>{ plain }</Show>', '', '<b>held</b>'],
        ['in the markup of a Show', '<Show when={ on }><p>{ plain }</p></Show>', '', '<p><b>held</b></p>'],
        ['beside others in a Show', '<Show when={ on }><i>x</i>{ plain }</Show>', '', '<i>x</i><b>held</b>'],
        ['as a fallback', '<Show when={ !on } fallback={ plain }><i>first</i></Show>', '<i>first</i>', '<b>held</b>'],
        ['by a Match', '<Switch fallback={ <i>first</i> }><Match when={ on }>{ plain }</Match></Switch>', '<i>first</i>', '<b>held</b>'],
        ['in a list', '{ on ? [plain, \'text\'] : [] }', '', '<b>held</b>text'],
        ['through a prop', '<Show when={ on }><Box inner={ plain } /></Show>', '', '<u><b>held</b></u>'],
        ['kept by a component made later', '<Show when={ on }><Keeps inner={ plain } /></Show>', '', '<u><b>held</b></u>'],
        ['kept beside text by one', '<Show when={ on }><KeepsBeside inner={ plain } /></Show>', '', '<u>x<b>held</b>y</u>'],
        ['answered by a component', '<Show when={ on }><Frame make={ () => plain } /></Show>', '', '<u><b>held</b></u>'],
        ['made under another context', '<Maker give={ (node) => made = node } />{ on ? made : null }', '<i>x</i>', '<i>x</i><b>light</b>'],
        ['with markup in it', '{ on ? nested : null }', '', '<section><i>a</i><b>held</b></section>'],
        ['of several roots', '{ on ? several : null }', '', '<b>one</b><i>two</i>'],
        ['a branch', '{ on ? branch : null }', '', '<b>branch</b>'],
        ['a list of rows', '<ul>{ on ? list : null }</ul>', '<ul></ul>', '<ul><li>1</li><li>2</li></ul>'],
        ['a component, with its context', '{ on ? view : null }', '', '<b class="dark">0</b>'],
        ['a component in a branch, with its context', '{ on ? late : null }', '', '<b>dark</b>'],
        ['by a Transition', '<Transition when={ on }>{ () => plain }</Transition>', '', '<b>held</b>'],
        ['as the rows of a group', '<ul><TransitionGroup each={ on ? [\'a\'] : [] } key={ (k) => k }>{ (k: string) => rows[k]! }</TransitionGroup></ul>', '<ul></ul>', '<ul><li>a</li></ul>'],
        ['by a Portal', '<Show when={ on }><Portal>{ () => plain }</Portal></Show>', '', place]
    ];

    it.each(LATER)('is the element: %s', (_how, markup, first, second) =>
    {
        const { host, served } = open(compile(app(markup), { hook }), mode);
        expect([inMain(served), inMain(host.innerHTML)]).toEqual([first, first]);
        hook.turn?.();
        expect(inMain(host.innerHTML)).toBe(second);
        expect(document.body.innerHTML).not.toContain('[object');
        expect(warn.mock.calls).toEqual([]);
    });

    it('is one element, taken out and put back', () =>
    {
        const { host } = open(compile(app('{ on ? null : view }'), { hook }), mode);
        const counter = host.querySelector('b');
        hook.add?.();
        hook.turn?.();
        expect(inMain(host.innerHTML)).toBe('');
        hook.add?.();
        hook.turn?.();
        expect(inMain(host.innerHTML)).toBe('<b class="dark">2</b>');
        expect(host.querySelector('b')).toBe(counter);
    });

    it('is built once, and lives as long as the component that holds it', () =>
    {
        const App = compile(app('{ on ? view : null }'), { hook });
        const host = document.createElement('div');
        document.body.append(host);
        if (mode === 'hydrate')
        {
            host.innerHTML = renderToString(() => App());
        }
        hook.log = [];
        const { host: page } = mode === 'hydrate' ? { host } : open(App, mode);
        if (mode === 'hydrate')
        {
            hydrate(() => App(), host);
        }
        else
        {
            hook.log = hook.log.slice(-1);
        }
        expect(hook.log).toEqual(['+']);
        hook.turn?.();
        const counter = page.querySelector('b');
        hook.add?.();
        hook.turn?.();
        hook.turn?.();
        expect(inMain(page.innerHTML)).toBe('<b class="dark">1</b>');
        expect(page.querySelector('b')).toBe(counter);
        expect(hook.log).toEqual(['+']);
    });
});

it.each([
    ['an element', '<b>x</b>'],
    ['a component', '<Counter />'],
    ['several roots', '<><b>x</b><i>y</i></>'],
    ['a branch', '<Show when={ true }><b>x</b></Show>'],
    ['a list', '<For each={ [1] } key={ (n) => n } let={ n }><b>{ n }</b></For>']
])('shows %s a second time as a page the browser rendered does', (_what, markup) =>
{
    const html = MODES.map((mode) =>
    {
        const { host } = open(compile(app(`{ on ? null : again }`).replace('    let made:', `    const again = ${ markup };\n    let made:`), { hook }), mode);
        const seen = [inMain(host.innerHTML)];
        for (const _ of [1, 2, 3, 4])
        {
            hook.turn?.();
            seen.push(inMain(host.innerHTML));
        }
        return seen;
    });
    expect(html[1]).toEqual(html[0]);
});
