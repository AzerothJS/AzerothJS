// @vitest-environment happy-dom
//
// A hole that answers text beside another hole is taken over from the served page as it is.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compile, mainOf, MODES, open } from './page.ts';

const hook: { write?: (text: string) => void } = {};

const app = (markup: string): string => `import { createMemoryHistory, createRouter, RouterProvider } from 'azerothjs';

component Only(props: { children?: unknown })
{
    <>{ props.children }</>
}

export default component App()
{
    state text = 'one';
    const router = createRouter({ routes: [], history: createMemoryHistory('/') });
    hook.write = (next: string) => text = next;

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
    warn.mockRestore();
    document.body.replaceChildren();
});

const PLACES: Array<[string, (hole: string) => string, (html: string) => string]> = [
    ['an element', (hole) => `<p>${ hole }</p>`, (html) => `<p>${ html }</p>`],
    ['an element with others', (hole) => `<p><i>x</i>${ hole }<i>y</i></p>`, (html) => `<p><i>x</i>${ html }<i>y</i></p>`],
    ['Show', (hole) => `<Show when={ true }>${ hole }</Show>`, (html) => html],
    ['Match', (hole) => `<Switch fallback={ null }><Match when={ true }>${ hole }</Match></Switch>`, (html) => html],
    ['Suspense', (hole) => `<Suspense on={ [] } fallback={ null }>${ hole }</Suspense>`, (html) => html],
    ['ErrorBoundary', (hole) => `<ErrorBoundary fallback={ null }>${ hole }</ErrorBoundary>`, (html) => html],
    ['RouterProvider', (hole) => `<RouterProvider router={ router }>${ hole }</RouterProvider>`, (html) => html]
];

const SHAPES: Array<[string, string, string, string]> = [
    ['before one', 'Hi { text === \'one\' && <b>you</b> }', 'Hi <b>you</b>', 'Hi '],
    ['after one', '{ text === \'one\' && <b>you</b> } there', '<b>you</b> there', ' there'],
    ['on both sides', 'a{ text }b{ text }c', 'aonebonec', 'atwobtwoc'],
    ['empty text and numbers', '{ \'\' }{ text }{ 0 }', 'one0', 'two0'],
    ['a component of a hole', 'n:<Only>{ text }</Only>', 'n:one', 'n:two'],
    ['a component of a choice', 'n:<Only>{ text === \'one\' && <b>you</b> }</Only>', 'n:<b>you</b>', 'n:'],
    ['with an element', '{ 1 }{ 2 } { text }<input />', '12 one<input>', '12 two<input>']
];

describe.each(PLACES)('text beside a hole, in a hole in %s', (_place, around, html) =>
{
    it.each(MODES.flatMap((mode) => SHAPES.map((shape) => [mode, ...shape] as const)))('shows after %s: %s', (mode, _where, inside, first, second) =>
    {
        const { host, served, write } = { ...open(compile(app(around(`{ router ? <>${ inside }</> : null }`)), { hook }), mode), write: (text: string) => hook.write?.(text) };
        const input = host.querySelector('input');
        expect([mainOf(served), mainOf(host.innerHTML)]).toEqual([html(first), html(first)]);
        write('two');
        expect(mainOf(host.innerHTML)).toBe(html(second));
        expect(host.querySelector('input')).toBe(input);
        expect(warn.mock.calls).toEqual([]);
    });
});

it('corrects the text of a list of values alone', () =>
{
    let n = 0;
    const { host, served } = open(compile(app('<p>{ [text, next(), \'\', null, \'x\'] }</p>'), { hook, next: () => n++ }), 'hydrate');
    expect([mainOf(served), mainOf(host.innerHTML)]).toEqual(['<p>one0x</p>', '<p>one1x</p>']);
    hook.write?.('two');
    expect(mainOf(host.innerHTML)).toBe('<p>two2x</p>');
    expect(warn.mock.calls).toEqual([]);
});

it('builds a list anew that holds some other object', () =>
{
    const { host, served } = open(compile(app('<p>{ router ? [new Date(0).getTime(), new URL(\'http://a/\'), <Only>{ text }</Only>] : null }</p>'), { hook }), 'hydrate');
    expect([mainOf(served), mainOf(host.innerHTML)]).toEqual(Array(2).fill('<p>0http://a/one</p>'));
    hook.write?.('two');
    expect(mainOf(host.innerHTML)).toBe('<p>0http://a/two</p>');
    expect(warn.mock.calls).toEqual([]);
});
