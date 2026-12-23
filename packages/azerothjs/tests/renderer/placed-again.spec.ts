// @vitest-environment happy-dom
//
// Control flow that a program keeps, written by hand: placing it again moves it, like an element.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    createMemoryHistory, createRoot, createRouter, createSignal, For, h, hydrate, render, renderToString, Routes, Show, Transition, TransitionGroup
} from 'azerothjs';
import type { MountNode } from 'azerothjs';
import { settled } from '../support/panels.ts';

let root: HTMLElement;

beforeEach(() =>
{
    root = document.body.appendChild(document.createElement('div'));
});
afterEach(() =>
{
    render(() => h('i', {}), root);
    document.body.replaceChildren();
});

const shown = (): string => root.innerHTML.replace(/<!--.*?-->/g, '');

describe('control flow that is kept', () =>
{
    it('is in one place at a time, the last it was put in, like an element', () =>
    {
        const twice = (kept: MountNode): string =>
        {
            render(() => h('main', {}, h('p', {}, 'a', kept, 'z'), h('b', {}, kept)), root);
            return shown();
        };
        expect(createRoot(() => twice(h('i', {}, 'x')))).toBe('<main><p>az</p><b><i>x</i></b></main>');
        expect(createRoot(() => twice(Show({ when: () => true, children: () => h('i', {}, 'x') })))).toBe('<main><p>az</p><b><i>x</i></b></main>');
    });

    it('comes back to a container that showed something else, up to date', () =>
    {
        const [list, setList] = createSignal([1]);
        const kept = createRoot(() => For({ each: list, key: (i) => i, children: (i) => h('b', {}, i) }));
        render(() => kept, root);
        expect(shown()).toBe('<b>1</b>');
        render(() => h('i', {}, 'else'), root);
        setList([1, 2]);
        expect(shown()).toBe('<i>else</i>');
        render(() => kept, root);
        expect(shown()).toBe('<b>1</b><b>2</b>');
        setList([2, 3]);
        expect(shown()).toBe('<b>2</b><b>3</b>');
    });

    it.each(['render', 'hydrate'])('comes back to a branch that holds nothing else, after %s', (mode) =>
    {
        const [on, setOn] = createSignal(true);
        const [text, setText] = createSignal('x');
        const app = (): HTMLElement =>
        {
            const kept = Show({ when: () => true, children: () => h('b', {}, () => text()) });
            return h('main', {}, Show({ when: on, children: () => kept }));
        };
        if (mode === 'hydrate')
        {
            root.innerHTML = renderToString(app);
            hydrate(app, root);
        }
        else
        {
            render(app, root);
        }
        for (const next of ['y', 'z'])
        {
            setOn(false);
            setText(next);
            expect(shown()).toBe('<main></main>');
            setOn(true);
            expect(shown()).toBe(`<main><b>${ next }</b></main>`);
        }
    });

    it('stays where it is while it is the value again', () =>
    {
        const [n, setN] = createSignal(1);
        const kept = createRoot(() => Show({ when: () => true, children: () => h('input', {}) }));
        render(() => h('main', {}, () => (n() > 0 ? kept : null)), root);
        const input = root.querySelector('input')!;
        input.focus();
        setN(2);
        expect([root.querySelector('input') === input, document.activeElement === input]).toEqual([true, true]);
    });

    it.each<[string, (a: MountNode, b: MountNode) => MountNode, string]>([
        ['another one', (_a, b) => b, '<b>b</b>'],
        ['more than it', (a) => [a, 'x'] as unknown as MountNode, '<b>a</b>x']
    ])('takes turns with %s', (_what, other, html) =>
    {
        const [on, setOn] = createSignal(true);
        const [a, b] = ['a', 'b'].map((name) => createRoot(() => Show({ when: () => true, children: () => h('b', {}, name) }))) as [MountNode, MountNode];
        render(() => h('main', {}, () => (on() ? a : other(a, b))), root);
        for (let i = 0; i < 2; i++)
        {
            expect(shown()).toBe('<main><b>a</b></main>');
            setOn(false);
            expect(shown()).toBe(`<main>${ html }</main>`);
            setOn(true);
        }
    });

    it('is not put back in pieces after other code emptied the element around it', () =>
    {
        const [on, setOn] = createSignal(true);
        const kept = createRoot(() => Show({ when: () => true, children: () => h('b', {}, 'x') }));
        render(() => h('main', {}, () => (on() ? h('p', {}, kept) : null)), root);
        root.querySelector('p')!.replaceChildren();
        setOn(false);
        setOn(true);
        expect(root.innerHTML).toBe('<main><p></p></main>');
    });

    it('is not put back in pieces after other code took it apart', () =>
    {
        const [on, setOn] = createSignal(true);
        const kept = createRoot(() => Show({ when: () => true, children: () => h('b', {}, 'x') }));
        render(() => h('main', {}, () => (on() ? h('p', {}, kept) : null), h('u', {})), root);
        root.querySelector('u')!.append(root.querySelector('p')!.firstChild!, h('i', {}));
        setOn(false);
        setOn(true);
        expect(shown()).toBe('<main><p></p><u><i></i></u></main>');
    });

    it('leaves what stands around it when it is taken out', () =>
    {
        const [on, setOn] = createSignal(true);
        const [text, setText] = createSignal('x');
        const kept = createRoot(() => Show({ when: () => true, children: () => h('b', {}, () => text()) }));
        const other = createRoot(() => Show({ when: () => true, children: () => h('i', {}, () => text()) }));
        render(() => h('main', {}, 'a', () => (on() ? [kept, '-', other] : 'none'), 'z'), root);
        expect(shown()).toBe('<main>a<b>x</b>-<i>x</i>z</main>');
        setOn(false);
        setText('y');
        expect(shown()).toBe('<main>anonez</main>');
        setOn(true);
        expect(shown()).toBe('<main>a<b>y</b>-<i>y</i>z</main>');
    });

    it('holds nothing else when it is off the page', () =>
    {
        const [on, setOn] = createSignal(true);
        const kept = createRoot(() => Show({ when: () => true, children: () => h('b', {}) }));
        const [before, after] = [h('i', {}), h('u', {})];
        render(() => h('main', {}, () => (on() ? [before, kept, after] : null)), root);
        const inside = root.querySelector('b');
        setOn(false);
        expect([before.parentNode, after.parentNode, inside?.parentNode?.childNodes.length]).toEqual([null, null, 3]);
    });
});

it('lets go of a list that is not kept, so one row of it holds no other', () =>
{
    const [on, setOn] = createSignal(true);
    render(() => h('main', {}, () => (on() ? For({ each: () => [1, 2, 3], key: (i) => i, children: (i) => h('b', {}, i) }) : null)), root);
    const rows = Array.from(root.querySelectorAll('b'));
    setOn(false);
    expect(rows.map((row) => row.parentNode)).toEqual([null, null, null]);
});

it.each(['elsewhere', 'off the page'])('is the page it should be when it was put %s while its code was on the way', async (where) =>
{
    const [count, setCount] = createSignal(0);
    const page = (): HTMLElement => h('b', { onClick: () => setCount((n) => n + 1) }, () => count());
    let load!: (code: unknown) => void;
    const code = new Promise((resolve) => load = resolve);
    const [at, setAt] = createSignal('here');
    let served = true;
    const app = (): HTMLElement =>
    {
        const router = createRouter({ history: createMemoryHistory('/'), routes: [{ path: '/', ...(served ? { component: page } : { lazy: (() => code) as never }) }] });
        const kept = Routes({ router });
        return h('main', {}, h('ul', {}, () => (at() === 'here' ? kept : null)), h('ol', {}, () => (at() === 'elsewhere' ? kept : null)));
    };
    root.innerHTML = renderToString(app);
    served = false;
    hydrate(app, root);
    setAt(where);
    load({ default: page });
    await settled();
    root.querySelector('b')?.click();
    expect(shown()).toBe(where === 'elsewhere' ? '<main><ul></ul><ol><b>1</b></ol></main>' : '<main><ul></ul><ol></ol></main>');
    setAt('here');
    const before = count();
    root.querySelector('b')?.click();
    expect(shown()).toBe(`<main><ul><b>${ before + 1 }</b></ul><ol></ol></main>`);
});

it.each<[string, (on: () => boolean, kept: () => HTMLElement) => MountNode]>([
    ['Transition', (on, kept) => Transition({ when: on, name: 'fade', duration: 1, children: kept })],
    ['TransitionGroup', (on, kept) => TransitionGroup({ each: () => (on() ? [1] : []), key: (i) => i, name: 'fade', duration: 1, children: kept })]
])('is as it was after a %s has taken it off, to be shown again', async (_which, place) =>
{
    const [on, setOn] = createSignal(true);
    const kept = createRoot(() => h('b', { class: 'own' }, 'x'));
    render(() => h('main', {}, place(on, () => kept) as HTMLElement), root);
    setOn(false);
    expect(kept.className).toContain('fade-leave');
    await vi.waitFor(() => expect(kept.isConnected).toBe(false));
    expect([kept.className, kept.getAttributeNames()]).toEqual(['own', ['class']]);
});

it('comes into a list from the end of the same element', () =>
{
    const [on, setOn] = createSignal(false);
    const kept = createRoot(() => h('b', {}, 'x'));
    render(() => h('main', {}, () => (on() ? [kept] : 'none'), h('hr', {}), kept), root);
    expect(shown()).toBe('<main>none<hr><b>x</b></main>');
    setOn(true);
    expect(shown()).toBe('<main><b>x</b><hr></main>');
});

it('leaves nothing behind of a list of which one item cannot be shown', () =>
{
    const [list, setList] = createSignal<unknown[]>([]);
    render(() => h('main', {}, () => list() as never, h('hr', {})), root);
    // Nothing turns such an object into text.
    expect(() => setList([h('b', {}), Object.create(null)])).toThrow(TypeError);
    setList(['x']);
    expect(shown()).toBe('<main>x<hr></main>');
});
