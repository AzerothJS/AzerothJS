// @vitest-environment happy-dom
//
// What stands between the tags of a <Dynamic> is the content of what it renders: the `children` of a component, the
// content of an element. It follows its signals and moves on when the selection changes.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSignal, Dynamic, h, render, renderToString } from 'azerothjs';
import { compile, mainOf, MODES, open } from './page.ts';

const hook: { turn?: () => void; add?: () => void } = {};

const app = (markup: string): string => `import { createContext, Dynamic, For, provideContext, Show, useContext } from 'azerothjs';
import type { MountNode } from 'azerothjs';

const Theme = createContext('none');

component Card(props: { title?: string; children?: MountNode })
{
    <section><h2>{ props.title ?? 'untitled' }</h2>{ props.children }</section>
}

component Bare(props: { children?: MountNode })
{
    provideContext(Theme, 'dark');
    <>{ props.children }</>
}

component Rows(props: { children: (name: string) => HTMLElement })
{
    <ul><For each={ ['a', 'b'] } key={ (name) => name } let={ name }><li>{ props.children(name) }</li></For></ul>
}

component Reads(props: { children?: unknown })
{
    const { children } = props;
    const answer = typeof children === 'function' ? children('given') : 'none';
    <><u>{ typeof children + ' ' + typeof answer }</u>{ children }</>
}

component Silent()
{
    <i>silent</i>
}

component Take()
{
    const theme = useContext(Theme);
    <u>{ theme }</u>
}

export default component App()
{
    state on = true;
    state n = 1;
    hook.turn = () => on = !on;
    hook.add = () => n++;

    <main>${ markup }</main>
}
`;

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() =>
{
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() =>
{
    expect(warn.mock.calls).toEqual([]);
    warn.mockRestore();
    document.body.replaceChildren();
});

describe.each(MODES)('the children of a Dynamic after %s', (mode) =>
{
    it.each<[string, string, string]>([
        ['text for a component', '<Dynamic component={ Card }>text</Dynamic>', '<section><h2>untitled</h2>text</section>'],
        ['beside its props', '<Dynamic component={ Card } props={ { title: \'T\' } }><b>x</b></Dynamic>', '<section><h2>T</h2><b>x</b></section>'],
        ['beside live props', '<Dynamic component={ Card } props={ () => ({ title: `T${ n }` }) }>x</Dynamic>', '<section><h2>T1</h2>x</section>'],
        ['several for an element', '<Dynamic component={ \'section\' }><b>x</b> and { n }</Dynamic>', '<section><b>x</b> and 1</section>'],
        ['beside the attributes of an element', '<Dynamic component={ \'p\' } props={ { class: \'c\' } }>x</Dynamic>', '<p class="c">x</p>'],
        ['under what the component provides', '<Dynamic component={ Bare }><Take /></Dynamic>', '<u>dark</u>'],
        ['a function that the component calls', '<Dynamic component={ Rows }>{ (name: string) => <b>{ name }</b> }</Dynamic>', '<ul><li><b>a</b></li><li><b>b</b></li></ul>'],
        ['for a component that shows none', '<Dynamic component={ Silent }>x</Dynamic>', '<i>silent</i>'],
        ['none', '<Dynamic component={ Card } />', '<section><h2>untitled</h2></section>'],
        ['none, with children in the props', '<Dynamic component={ Card } props={ { children: \'y\' } } />', '<section><h2>untitled</h2>y</section>']
    ])('are shown: %s', (_what, markup, html) =>
    {
        const { host, served } = open(compile(app(markup), { hook }), mode);
        expect([mainOf(served), mainOf(host.innerHTML)]).toEqual([html, html]);
    });

    it.each(['text', '{ n }', '<i>x</i>', '<i>x</i><b>{ n }</b>', '{ on ? <i>x</i> : null }', '{ () => \'x\' }', '{ (given: string) => given }', '{ title }', '{ answer }'])('are what the component gets by its name: %s', (inside) =>
    {
        const [byName, through] = [`<Reads>${ inside }</Reads>`, `<Dynamic component={ Reads }>${ inside }</Dynamic>`].map((markup) =>
            mainOf(open(compile(app(markup), { hook, title: 'title', answer: () => 'answer' }), mode).host.innerHTML));
        expect(byName).toContain('<u>function');
        expect(through).toBe(byName);
    });

    it('follow their signals in place, and go to the next selection', () =>
    {
        const { host } = open(compile(app('<Dynamic component={ on ? Card : \'article\' }><input />{ n }</Dynamic>'), { hook }), mode);
        const input = host.querySelector('input');
        hook.add?.();
        expect(mainOf(host.innerHTML)).toBe('<section><h2>untitled</h2><input>2</section>');
        expect(host.querySelector('input')).toBe(input);
        hook.turn?.();
        hook.add?.();
        expect(mainOf(host.innerHTML)).toBe('<article><input>3</article>');
    });
});

it('go beside props of any kind, which stay what they are', () =>
{
    class Model
    {
        #title = 'private';
        public size = 1;
        public get title(): string
        {
            return this.#title;
        }
    }
    const Shows = (props: { title?: string; size?: number; children?: unknown }): HTMLElement =>
        h('b', {}, `${ props.title } ${ Object.keys(props).join() } ${ Object.keys({ ...props }).join() } ${ 'title' in props } `, props.children as string);
    for (const [props, seen] of [
        [new Model(), 'private size,children size,children true text'],
        [Object.freeze({ title: 'frozen', children: 'other' }), 'frozen title,children title,children true text'],
        [new Proxy({ title: '' }, { get: (_target, key) => (key === 'title' ? 'proxy' : undefined) }), 'proxy title,children title,children true text']
    ] as const)
    {
        expect(mainOf(renderToString(() => h('main', {}, Dynamic({ component: () => Shows, props: props as Record<string, unknown>, children: 'text' }))))).toBe(`<b>${ seen }</b>`);
    }
});

it.each(['br', 'img'])('may show nothing in a <%s>, which can hold nothing', (tag) =>
{
    const App = compile(app(`<Dynamic component={ '${ tag }' }>{ on ? null : 'x' }</Dynamic><Dynamic component={ 'p' } props={ { innerHTML: '<i>x</i>' } }>{ on ? null : 'x' }</Dynamic>`), { hook });
    for (const mode of MODES)
    {
        expect(mainOf(open(App, mode).host.innerHTML)).toBe(`<${ tag }><p><i>x</i></p>`);
    }
});

it('are read when the component reads them, for a call by hand', () =>
{
    const [text, setText] = createSignal('one');
    const Shows = (props: { title?: string; children?: unknown }): HTMLElement => h('b', { title: () => props.title }, () => props.children as string);
    const host = document.body.appendChild(document.createElement('div'));
    render(() => h('main', {}, Dynamic({ component: () => Shows, props: { get title() { return text(); } }, get children() { return text(); } })), host);
    setText('two');
    expect(mainOf(host.innerHTML)).toBe('<b title="two">two</b>');
});

it('refuses them for an element that can have none, as markup does', () =>
{
    expect(() => renderToString(() => compile(app('<Dynamic component={ \'br\' }>x</Dynamic>'), { hook })())).toThrow('br');
});
