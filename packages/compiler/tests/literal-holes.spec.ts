// @vitest-environment happy-dom
//
// A hole that holds a literal is baked into the template as text. The browser joins it with the text beside it, so what
// is bound after it has to be found all the same.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compile, mainOf, MODES, open } from './page.ts';

const hook: { add?: () => void } = {};

const app = (markup: string): string => `import { For, Show } from 'azerothjs';

component Card(props: { n: number })
{
    <u>{ props.n }</u>
}

export default component App()
{
    state a = 1;
    state b = 2;
    hook.add = () => { a++; b++; };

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

describe.each(MODES)('a literal hole after %s', (mode) =>
{
    it.each<[string, string, (a: number, b: number) => string]>([
        ['between two holes', '<p>{ a }|{ 1 }|{ b }</p>', (a, b) => `<p>${ a }|1|${ b }</p>`],
        ['before one', '<p>x{ 1 }y{ b }</p>', (_a, b) => `<p>x1y${ b }</p>`],
        ['of text', '<p>{ a } { "x" } { b }</p>', (a, b) => `<p>${ a } x ${ b }</p>`],
        ['with words around it', '<p>x { 1 } y { b } z</p>', (_a, b) => `<p>x 1 y ${ b } z</p>`],
        ['with characters of markup', '<p>x{ "<b>&" }y{ b }</p>', (_a, b) => `<p>x&lt;b&gt;&amp;y${ b }</p>`],
        ['that is empty', '<p>x{ "" }y{ b }</p>', (_a, b) => `<p>xy${ b }</p>`],
        ['that is empty and alone', '<p>{ "" }<i>{ b }</i></p>', (_a, b) => `<p><i>${ b }</i></p>`],
        ['beside another', '<p>x{ 1 }{ 2 }y{ b }</p>', (_a, b) => `<p>x12y${ b }</p>`],
        ['before an element that is bound', '<p>x{ 1 }<i title={ a }>{ b }</i>y</p>', (a, b) => `<p>x1<i title="${ a }">${ b }</i>y</p>`],
        ['before a component', '<p>x{ 1 }y<Card n={ b } /></p>', (_a, b) => `<p>x1y<u>${ b }</u></p>`],
        ['before a branch', '<p>x{ 1 }<Show when={ a > 0 }><i>{ b }</i></Show></p>', (_a, b) => `<p>x1<i>${ b }</i></p>`],
        ['in elements within each other', '<div>x{ 1 }y<p>u{ 2 }v{ b }</p>w{ 3 }z{ a }</div>', (a, b) => `<div>x1y<p>u2v${ b }</p>w3z${ a }</div>`],
        ['on lines of their own', '<p>\n x\n { 1 }\n y\n { b }\n</p>', (_a, b) => `<p> x 1 y ${ b }</p>`],
        ['in a branch', '{ a > 0 ? <p>x{ 1 }y{ b }</p> : null }', (_a, b) => `<p>x1y${ b }</p>`],
        ['in a row', '<For each={ [1] } key={ (k) => k } let={ k }><p>x{ 1 }y{ b }{ k }</p></For>', (_a, b) => `<p>x1y${ b }1</p>`],
        ['in a cell', '<table><tbody><tr><td>x{ 1 }y{ b }</td></tr></tbody></table>', (_a, b) => `<table><tbody><tr><td>x1y${ b }</td></tr></tbody></table>`]
    ])('leaves what follows it where it is: %s', (_what, markup, html) =>
    {
        const { host, served } = open(compile(app(markup), { hook }), mode);
        expect([mainOf(served), mainOf(host.innerHTML)]).toEqual([html(1, 2), html(1, 2)]);
        hook.add?.();
        expect(mainOf(host.innerHTML)).toBe(html(2, 3));
    });
});
