// @vitest-environment happy-dom
//
// Where the focus is after a navigation: on what the arriving content marks, also inside the pages that arrive with a
// layout, and never taken from what the page or the application focuses itself.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemoryHistory, createRouter, h, onMount, Outlet, render, Routes } from 'azerothjs';
import type { MountNode, Route, Router } from 'azerothjs';
import { settled } from '../support/panels.ts';

type Layout = (props: { children?: MountNode | undefined }) => MountNode;

const marked = (name: string): HTMLElement => h('b', { 'data-route-focus': '' }, name);
const box: Layout = (props) => h('section', {}, h('i', {}, 'box'), Outlet({ children: props.children }));
const bare: Layout = (props) => [h('i', {}, 'bare'), Outlet({ children: props.children })];
const heading: Layout = (props) => h('section', {}, marked('heading'), Outlet({ children: props.children }));

/** A page that focuses its own input once it is on the page. */
function form(): HTMLElement
{
    let input!: HTMLInputElement;
    onMount(() => input.focus());
    return h('form', {}, marked('title'), h('input', { ref: (el: HTMLElement) => input = el as HTMLInputElement, 'aria-label': 'own' }));
}

const page = (): HTMLElement => h('p', {}, 'text ', marked('page'));
const under = (path: string, component: Layout): Route => ({
    path, component, children: [{ path: 'page', component: page }, { path: 'form', component: form }, { path: 'plain', component: () => h('p', {}, 'plain') }]
});
const routes: Route[] = [
    { path: '/', component: () => h('p', {}, h('button', {}, 'old')) },
    { path: '/page', component: page },
    { path: '/form', component: form },
    under('/box', box), under('/bare', bare), under('/heading', heading),
    { path: '/deep', component: box, children: [under('bare', bare)] }
];

let root: HTMLElement;
let outside: HTMLElement;
let router: Router;

beforeEach(() =>
{
    root = document.body.appendChild(document.createElement('div'));
    outside = document.body.appendChild(h('button', {}, 'outside'));
});
afterEach(() =>
{
    render(() => h('i', {}), root);
    document.body.replaceChildren();
});

function open(options: { focus?: boolean; transition?: string } = {}): void
{
    const { transition, ...rest } = options;
    render(() =>
    {
        router = createRouter({ routes, history: createMemoryHistory('/'), ...rest });
        return h('main', {}, Routes({ router, transition, fallback: () => h('p', {}, 'text ', marked('nobody')) }));
    }, root);
}

const focused = (): string => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent ?? '';

describe('the focus after a navigation', () =>
{
    it.each([
        ['a page', '/page', 'page'],
        ['a page in a layout that arrives with it', '/box/page', 'page'],
        ['the same without an element around it', '/bare/page', 'page'],
        ['a page in two of them', '/deep/bare/page', 'page'],
        ['the layout, before its page', '/heading/page', 'heading'],
        ['the not-found UI', '/nowhere', 'nobody'],
        ['nothing, so the first element', '/box/plain', 'boxplain']
    ])('is on what is marked by %s', async (_who, to, name) =>
    {
        for (const start of [outside, () => root.querySelector('button')])
        {
            open();
            (typeof start === 'function' ? start() : start)?.focus();
            await router.navigate(to);
            await settled();
            expect(focused()).toBe(name);
        }
    });

    it('goes to the page alone when its layout stays', async () =>
    {
        open();
        await router.navigate('/heading/plain');
        await router.navigate('/heading/page');
        await settled();
        expect(focused()).toBe('page');
    });

    it.each(['/form', '/box/form', '/bare/form', '/deep/bare/form', '/heading/form'])('stays where the page puts it itself: %s', async (to) =>
    {
        open();
        outside.focus();
        await router.navigate(to);
        await settled();
        expect(focused()).toBe('own');
    });

    it('stays where the application puts it as it navigates', async () =>
    {
        open();
        const field = document.body.appendChild(h('input', { 'aria-label': 'search' }));
        void router.navigate('/box/page');
        field.focus();
        await settled();
        expect(focused()).toBe('search');
    });

    it.each(['/box/page', '/page'])('is on the page when what was clicked goes away with the navigation: %s', async (to) =>
    {
        open();
        const link = document.body.appendChild(h('button', {}, 'a menu that closes'));
        link.focus();
        void router.navigate(to);
        link.remove();
        expect(document.activeElement).not.toBe(link);
        await settled();
        expect(focused()).toBe('page');
    });

    it('is there when navigate returns, for a page with nothing below it', () =>
    {
        open();
        void router.navigate('/page');
        expect(focused()).toBe('page');
        void router.navigate('/nowhere');
        expect(focused()).toBe('nobody');
    });

    it('is on the last page of two navigations in a row', async () =>
    {
        open();
        void router.navigate('/page');
        void router.navigate('/heading/page');
        await settled();
        expect(focused()).toBe('heading');
    });

    it('is on what arrives while the page before it is still leaving', async () =>
    {
        open({ transition: 'fade' });
        await router.navigate('/heading/plain');
        await router.navigate('/bare/page');
        await settled();
        expect(root.textContent).toContain('heading');
        expect(focused()).toBe('page');
    });

    it('is left alone when the router is told to', async () =>
    {
        open({ focus: false });
        outside.focus();
        await router.navigate('/box/page');
        await settled();
        expect(focused()).toBe('outside');
    });
});
