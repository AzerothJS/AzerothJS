// @vitest-environment happy-dom
//
// Markup kept in a constant belongs to the component that made it. Taken off the page it lives on, and put back it is
// what it would be had it stayed: its handlers run, its lists and branches are there and up to date.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compile, mainOf, MODES, open } from './page.ts';

const hook: { turn?: () => void; add?: () => void; end?: () => void } = {};

const app = (kept: string, place: string): string => `import { Dynamic, ErrorBoundary, For, Match, Portal, RouterProvider, Show, Suspense, Switch, Transition, TransitionGroup, createMemoryHistory, createRouter } from 'azerothjs';
import type { MountNode } from 'azerothjs';

component Card(props: { n: number; add: () => void })
{
    <button onClick={ props.add }>{ props.n }</button>
}

component Branch(props: { n: number })
{
    <Show when={ props.n > 0 }><b>{ props.n }</b></Show>
}

component Frame(props: { children?: MountNode })
{
    <div>{ props.children }</div>
}

function late(n: number): string
{
    if (n > 1)
    {
        throw new Error('late');
    }
    return String(n);
}

component Page()
{
    state on = true;
    state n = 1;
    derived list = Array.from({ length: n }, (_, i) => i + 1);
    const router = createRouter({ routes: [], history: createMemoryHistory('/') });
    const view = ${ kept };
    void [list, router];
    hook.turn = () => on = !on;
    hook.add = () => n++;

    <main>${ place }</main>
}

export default component App()
{
    state open = true;
    hook.end = () => open = false;

    <div><Show when={ open }><Page /></Show></div>
}
`;

const inMain = (html: string): string => mainOf(/<main>.*<\/main>/s.exec(html)?.[0] ?? '');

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

const PLACES: Array<[string, string, (html: string) => string, string]> = [
    ['a hole', '{ on ? view : null }', (html) => html, ''],
    ['a hole beside text', 'x{ on ? view : null }y', (html) => `x${ html }y`, 'xy'],
    ['a Show', '<Show when={ on }>{ view }</Show>', (html) => html, ''],
    ['the markup of a Show', '<Show when={ on }><section>{ view }</section></Show>', (html) => `<section>${ html }</section>`, ''],
    ['a fallback', '<Show when={ !on } fallback={ view }>{ null }</Show>', (html) => html, ''],
    ['a Match', '<Switch fallback={ null }><Match when={ on }>{ view }</Match></Switch>', (html) => html, ''],
    ['a Dynamic', '<Dynamic component={ on ? \'section\' : \'nav\' }>{ on ? view : null }</Dynamic>', (html) => `<section>${ html }</section>`, '<nav></nav>'],
    ['a list', '{ on ? [view, \'!\'] : [] }', (html) => `${ html }!`, ''],
    ['a component', '<Frame>{ on ? view : null }</Frame>', (html) => `<div>${ html }</div>`, '<div></div>']
];

describe.each(MODES)('kept markup after %s', (mode) =>
{
    describe.each(PLACES)('in %s', (_place, place, around, empty) =>
    {
        it.each([
            ['an element', '<button onClick={ () => n++ }>{ n }</button>', (n: number) => `<button>${ n }</button>`],
            ['an element around it', '<div><button onClick={ () => n++ }>{ n }</button></div>', (n: number) => `<div><button>${ n }</button></div>`],
            ['a component', '<Card add={ () => n++ } n={ n } />', (n: number) => `<button>${ n }</button>`],
            ['a branch', '<Show when={ n > 0 }><button onClick={ () => n++ }>{ n }</button></Show>', (n: number) => `<button>${ n }</button>`]
        ])('goes on hearing clicks: %s', (_what, kept, html) =>
        {
            const { host } = open(compile(app(kept, place), { hook }), mode);
            for (const n of [1, 2, 3])
            {
                expect(inMain(host.innerHTML)).toBe(around(html(n)));
                host.querySelector('button')?.click();
                expect(inMain(host.innerHTML)).toBe(around(html(n + 1)));
                hook.turn?.();
                expect(inMain(host.innerHTML)).toBe(empty);
                hook.turn?.();
            }
        });

        it.each<[string, string, string[]]>([
            ['a For', '<For each={ list } key={ (i) => i } let={ i }><b>{ i }</b></For>', ['<b>1</b>', '<b>1</b><b>2</b>', '<b>1</b><b>2</b><b>3</b>']],
            ['a Show', '<Show when={ n % 2 === 1 } fallback={ <i>even</i> }><b>{ n }</b></Show>', ['<b>1</b>', '<i>even</i>', '<b>3</b>']],
            ['a Switch', '<Switch fallback={ <i>many</i> }><Match when={ n < 3 }><b>{ n }</b></Match></Switch>', ['<b>1</b>', '<b>2</b>', '<i>many</i>']],
            ['a Dynamic', '<Dynamic component={ n % 2 === 1 ? \'b\' : \'i\' }>{ n }</Dynamic>', ['<b>1</b>', '<i>2</i>', '<b>3</b>']],
            ['a Suspense', '<Suspense on={ [] } fallback={ null }><b>{ n }</b></Suspense>', ['<b>1</b>', '<b>2</b>', '<b>3</b>']],
            ['an ErrorBoundary', '<ErrorBoundary fallback={ (error) => <i>{ String(error) }</i> }><b>{ late(n) }</b></ErrorBoundary>', ['<b>1</b>', '<i>Error: late</i>', '<i>Error: late</i>']],
            ['a Transition', '<Transition when={ n !== 2 }><b>{ n }</b></Transition>', ['<b>1</b>', '', '<b>3</b>']],
            ['a component with such a root', '<Branch n={ n } />', ['<b>1</b>', '<b>2</b>', '<b>3</b>']],
            ['a RouterProvider', '<RouterProvider router={ router }>{ n % 2 === 1 ? <b>{ n }</b> : <i>even</i> }</RouterProvider>', ['<b>1</b>', '<i>even</i>', '<b>3</b>']],
            ['one in another', '<Show when={ true }><For each={ list } key={ (i) => i } let={ i }><b>{ i }</b></For></Show>', ['<b>1</b>', '<b>1</b><b>2</b>', '<b>1</b><b>2</b><b>3</b>']],
            ['several roots with one among them', '<><i>x</i><For each={ list } key={ (i) => i } let={ i }><b>{ i }</b></For><i>y</i></>', ['<i>x</i><b>1</b><i>y</i>', '<i>x</i><b>1</b><b>2</b><i>y</i>', '<i>x</i><b>1</b><b>2</b><b>3</b><i>y</i>']]
        ])('is there again and up to date: %s', (_what, kept, [first, second, third]) =>
        {
            const { host } = open(compile(app(kept, place), { hook }), mode);
            expect(inMain(host.innerHTML)).toBe(around(first!));
            hook.turn?.();
            expect(inMain(host.innerHTML)).toBe(empty);
            hook.add?.();
            expect(inMain(host.innerHTML)).toBe(empty);
            hook.turn?.();
            expect(inMain(host.innerHTML)).toBe(around(second!));
            hook.add?.();
            expect(inMain(host.innerHTML)).toBe(around(third!));
            hook.turn?.();
            hook.turn?.();
            expect(inMain(host.innerHTML)).toBe(around(third!));
        });
    });

    it.each([
        ['an element', '<b>{ n }</b>', (n: number) => `<b>${ n }</b>`],
        ['a branch', '<Show when={ n > 0 }><b>{ n }</b></Show>', (n: number) => `<b>${ n }</b>`],
        ['a list', '<For each={ list } key={ (i) => i } let={ i }><b>{ i }</b></For>', (n: number) => (n === 1 ? '<b>1</b>' : '<b>1</b><b>2</b>')],
        ['several roots', '<><Show when={ n > 0 }><b>{ n }</b></Show><i>y</i></>', (n: number) => `<b>${ n }</b><i>y</i>`]
    ])('moves between two places: %s', (_what, kept, html) =>
    {
        for (const [place, around] of [
            ['<ul>{ on ? view : null }</ul><ol>{ on ? null : view }</ol>', (one, two) => `<ul>${ one }</ul><ol>${ two }</ol>`],
            ['{ on ? view : null }<hr />{ on ? null : view }<hr />', (one, two) => `${ one }<hr>${ two }<hr>`],
            ['{ on ? null : view }<hr />{ on ? view : null }<hr />', (one, two) => `${ two }<hr>${ one }<hr>`],
            ['{ on ? [view, \'!\'] : [] }<hr />{ on ? [] : [\'?\', view] }<hr />', (one, two) => `${ one && `${ one }!` }<hr>${ two && `?${ two }` }<hr>`],
            ['<Frame>{ on ? view : null }<hr />{ on ? null : view }<hr /></Frame>', (one, two) => `<div>${ one }<hr>${ two }<hr></div>`],
            ['<Show when={ true }><ul>{ on ? null : view }</ul><ol>{ on ? view : null }</ol></Show>', (one, two) => `<ul>${ two }</ul><ol>${ one }</ol>`]
        ] satisfies Array<[string, (one: string, two: string) => string]>)
        {
            const { host } = open(compile(app(kept, place), { hook }), mode);
            const now = (): string => inMain(host.innerHTML);
            expect(now()).toBe(around(html(1), ''));
            hook.turn?.();
            expect(now()).toBe(around('', html(1)));
            hook.add?.();
            expect(now()).toBe(around('', html(2)));
            hook.turn?.();
            expect(now()).toBe(around(html(2), ''));
            hook.turn?.();
            expect(now()).toBe(around('', html(2)));
        }
    });

    describe.each<[string, (on: string) => string]>([
        ['a hole', (on) => `{ ${ on } ? view : null }`],
        ['a hole of a component', (on) => `<Frame>{ ${ on } ? view : null }</Frame>`],
        ['a Transition', (on) => `<Transition when={ ${ on } }>{ view }</Transition>`],
        ['a TransitionGroup', (on) => `<TransitionGroup each={ ${ on } ? [1] : [] } key={ (i: number) => i }>{ (i: number) => (void i, view) }</TransitionGroup>`],
        ['a Portal', (on) => `<Show when={ ${ on } }><Portal>{ view }</Portal></Show>`]
    ])('that takes turns, an element in %s', (_first, first) =>
    {
        it.each<[string, (on: string) => string]>([
            ['a hole', (on) => `{ ${ on } ? view : null }`],
            ['a Transition', (on) => `<Transition when={ ${ on } }>{ view }</Transition>`],
            ['a TransitionGroup', (on) => `<TransitionGroup each={ ${ on } ? [1] : [] } key={ (i: number) => i }>{ (i: number) => (void i, view) }</TransitionGroup>`],
            ['a Portal', (on) => `<Show when={ ${ on } }><Portal>{ view }</Portal></Show>`]
        ])('and in %s, is always there once', (_second, second) =>
        {
            open(compile(app('<b>{ n }</b>', `${ first('on') }<hr />${ second('!on') }`), { hook }), mode);
            for (let i = 0; i < 4; i++)
            {
                expect(document.querySelectorAll('b').length).toBe(1);
                hook.turn?.();
            }
        });
    });

    it.each([
        ['an element', '<button onClick={ () => n++ }>{ n }</button>', ''],
        ['a branch', '<Show when={ n > 0 }><button onClick={ () => n++ }>{ n }</button></Show>', ''],
        ['several roots', '<><button onClick={ () => n++ }>{ n }</button><i>y</i></>', '<i>y</i>']
    ])('stands in the last of two places that show it, or in both as it was served: %s', (_what, kept, rest) =>
    {
        const { host } = open(compile(app(kept, '{ view }<hr />{ view }<hr />{ on }'), { hook }), mode);
        for (const n of [1, 2, 3])
        {
            const html = `<button>${ n }</button>${ rest }`;
            expect(inMain(host.innerHTML)).toBe(`${ mode === 'render' ? '' : html }<hr>${ html }<hr>true`);
            const buttons = Array.from(host.querySelectorAll('button'));
            buttons[n % buttons.length]?.click();
        }
    });

    it('is a row of a table again', () =>
    {
        const { host } = open(compile(app('<For each={ list } key={ (i) => i } let={ i }><tr><td>{ i }</td></tr></For>',
            '<table><tbody>{ on ? view : null }</tbody></table>'), { hook }), mode);
        const row = (i: number): string => `<tr><td>${ i }</td></tr>`;
        expect(inMain(host.innerHTML)).toBe(`<table><tbody>${ row(1) }</tbody></table>`);
        hook.turn?.();
        hook.add?.();
        hook.turn?.();
        expect(inMain(host.innerHTML)).toBe(`<table><tbody>${ row(1) }${ row(2) }</tbody></table>`);
    });

    it('goes into the table when it holds a section of one', () =>
    {
        const { host } = open(compile(app('<For each={ list } key={ (i) => i } let={ i }><tbody><tr><td>{ i }</td></tr></tbody></For>',
            '<table>{ on ? view : null }</table>'), { hook }), mode);
        const row = (i: number): string => `<tbody><tr><td>${ i }</td></tr></tbody>`;
        expect(inMain(host.innerHTML)).toBe(`<table>${ row(1) }</table>`);
        hook.turn?.();
        hook.add?.();
        expect(inMain(host.innerHTML)).toBe('<table></table>');
        hook.turn?.();
        expect(inMain(host.innerHTML)).toBe(`<table>${ row(1) }${ row(2) }</table>`);
    });

    it('goes from one table to another as a section, after the rows of that one', () =>
    {
        const { host } = open(compile(app('<For each={ list } key={ (i) => i } let={ i }><tbody><tr><td>{ i }</td></tr></tbody></For>',
            '<table><tr><td>x</td></tr>{ on ? null : view }</table><table>{ on ? view : null }</table>'), { hook }), mode);
        const section = '<tbody><tr><td>1</td></tr></tbody>';
        hook.turn?.();
        const [one, two] = Array.from(host.querySelectorAll('table'));
        expect([one!.querySelectorAll('tbody tbody').length, two!.rows.length]).toEqual([0, 0]);
        expect(mainOf(one!.outerHTML)).toContain(section);
    });

    it.each([
        ['an element', '<p><input /></p>', '<p><input></p>'],
        ['several roots', '<><input /><b>x</b></>', '<input><b>x</b>'],
        ['a branch', '<Show when={ true }><input /></Show>', '<input>'],
        ['a list', '<For each={ [1] } key={ (i) => i } let={ i }><p><input />{ i }</p></For>', '<p><input>1</p>']
    ])('stays where it is, with what was typed, when its place runs again: %s', (_what, kept, html) =>
    {
        const { host } = open(compile(app(kept, '{ n > 0 ? view : null }'), { hook }), mode);
        const input = host.querySelector('input');
        input?.focus();
        hook.add?.();
        expect(inMain(host.innerHTML)).toBe(html);
        expect([host.querySelector('input') === input, document.activeElement === input]).toEqual([true, true]);
    });

    it('is deaf once the component that made it is gone', () =>
    {
        const { host } = open(compile(app('<button onClick={ () => n++ }>{ n }</button>', '{ on ? view : null }'), { hook }), mode);
        const button = host.querySelector('button')!;
        hook.turn?.();
        hook.turn?.();
        hook.end?.();
        document.body.append(button);
        button.click();
        expect(button.textContent).toBe('1');
    });
});
