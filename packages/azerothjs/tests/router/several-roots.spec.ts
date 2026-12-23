// @vitest-environment happy-dom
//
// A page, a layout, the not-found and the blocked UI that render several nodes, or text: they are mounted, adopted,
// left and entered again like one that renders a single element.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    createMemoryHistory, createRouter, createSignal, h, hydrate, onRootDispose, Outlet, render, renderToString, Routes, unauthorized
} from 'azerothjs';
import type { Child, MountNode, Route, Router } from 'azerothjs';
import { settled } from '../support/panels.ts';

type Mode = 'render' | 'hydrate';

let root: HTMLElement;
let router: Router;
let ended: string[];
let warn: ReturnType<typeof vi.spyOn>;
const [count, setCount] = createSignal(0);

beforeEach(() =>
{
    root = document.body.appendChild(document.createElement('div'));
    ended = [];
    setCount(0);
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() =>
{
    render(() => h('i', {}), root);
    root.remove();
    warn.mockRestore();
});

/** A page of several roots whose text follows a signal. */
const several = (name: string) => (): MountNode =>
{
    onRootDispose(() => ended.push(name));
    return [h('b', {}, name), ' has ', () => count(), h('i', {}, '!')];
};
const layout = (name: string) => (props: { children?: MountNode | undefined }): MountNode => [h('h2', {}, name), Outlet({ children: props.children })];

const TABLE: Route[] = [
    { path: '/one', component: () => h('p', {}, 'one') },
    { path: '/marked', component: () => ['text', h('b', {}, 'no'), h('div', {}, h('b', { 'data-route-focus': '' }, 'inner')), h('i', { 'data-route-focus': '' }, 'later')] },
    { path: '/root', component: () => [h('b', {}, 'no'), h('i', { 'data-route-focus': '' }, 'root')] },
    { path: '/single', component: () => h('section', { 'data-route-focus': '' }, 'single') },
    { path: '/words', component: () => ['only ', () => 'words'] },
    { path: '/pair', component: several('pair') },
    { path: '/a', component: layout('A'), children: [
        { path: 'x', component: several('x') },
        { path: 'y', component: () => h('p', {}, 'y') },
        { path: 'b', component: layout('B'), children: [{ path: 'z', component: several('z') }] }
    ] },
    { path: '/closed', component: () => h('p', {}, 'closed'), guard: () => unauthorized() }
];

interface Options
{
    transition?: string;
    fallback?: () => Child;
    blocked?: (state: { status: 401 | 403 }) => Child;
}

async function open(start: string, mode: Mode, options: Options = {}): Promise<void>
{
    const app = (): HTMLElement =>
    {
        router = createRouter({ history: createMemoryHistory(start), routes: TABLE });
        return h('main', {}, Routes({ router, ...options }));
    };
    if (mode === 'hydrate')
    {
        root.innerHTML = renderToString(app);
        ended = [];
        hydrate(app, root);
    }
    else
    {
        render(app, root);
    }
    await settled();
}

async function go(to: string): Promise<string>
{
    await router.navigate(to);
    await settled();
    return shown();
}

const shown = (): string => root.innerHTML.replace(/<!--.*?-->/g, '').replace(/ (?:tabindex|data-azeroth-route-focus-fallback)="[^"]*"/g, '').replace(/^<main>|<\/main>$/g, '');
const page = (name: string, n = 0): string => `<b>${ name }</b> has ${ n }<i>!</i>`;

describe.each<Mode>(['render', 'hydrate'])('content of several roots after %s', (mode) =>
{
    it('is a page: mounted at the start, left and entered again', async () =>
    {
        await open('/pair', mode);
        expect(shown()).toBe(page('pair'));
        setCount(1);
        expect(shown()).toBe(page('pair', 1));

        expect(await go('/one')).toBe('<p>one</p>');
        expect(ended).toEqual(['pair']);
        expect(await go('/pair')).toBe(page('pair', 1));
        setCount(2);
        expect(shown()).toBe(page('pair', 2));
        expect(warn.mock.calls).toEqual([]);
    });

    it('is a layout around such a page, and a layout in a layout', async () =>
    {
        await open('/a/x', mode);
        expect(shown()).toBe(`<h2>A</h2>${ page('x') }`);
        const heading = root.querySelector('h2');

        expect(await go('/a/b/z')).toBe(`<h2>A</h2><h2>B</h2>${ page('z') }`);
        expect(await go('/a/y')).toBe('<h2>A</h2><p>y</p>');
        expect(await go('/a/x')).toBe(`<h2>A</h2>${ page('x') }`);
        expect(root.querySelector('h2')).toBe(heading);
        expect(ended).toEqual(['x', 'z']);
        expect(await go('/one')).toBe('<p>one</p>');
        expect(warn.mock.calls).toEqual([]);
    });

    it.each<[string, () => Child, string]>([
        ['several nodes', several('nobody'), page('nobody')],
        ['text', () => 'Nobody here', 'Nobody here'],
        ['a number', () => 404, '404'],
        ['a function', () => several('nobody'), page('nobody')],
        ['nothing', () => null, '']
    ])('is the not-found UI: %s', async (_what, fallback, html) =>
    {
        await open('/nowhere', mode, { fallback });
        expect(shown()).toBe(html);
        expect(await go('/one')).toBe('<p>one</p>');
        expect(await go('/elsewhere')).toBe(html);
        expect(await go('/pair')).toBe(page('pair'));
        expect(warn.mock.calls).toEqual([]);
    });

    it('is the blocked UI', async () =>
    {
        await open('/one', mode, { blocked: ({ status }) => [h('b', {}, `${ status }`), ' sign in'] });
        expect(await go('/closed')).toBe('<b>401</b> sign in');
        expect(await go('/one')).toBe('<p>one</p>');
    });

    it.each([
        ['the element it marks', '/marked', 'inner', false],
        ['a root it marks', '/root', 'root', false],
        ['its first element', '/pair', 'pair', true],
        ['its only one, a region also when marked', '/single', 'single', true],
        ['the first element of its layout', '/a/x', 'A', true],
        ['the not-found UI', '/nowhere', 'nobody', true],
        ['nothing, without an element', '/words', 'outside', false]
    ])('gives the focus to %s', async (_what, to, text, region) =>
    {
        await open('/one', mode, { fallback: several('nobody') });
        const outside = document.body.appendChild(h('button', {}, 'outside'));
        root.querySelector('main')!.append(h('footer', {}, 'after the routes'));
        outside.focus();
        await go(to);
        const at = document.activeElement;
        expect([at?.textContent, at?.hasAttribute('data-azeroth-route-focus-fallback')]).toEqual([text, region]);
        outside.remove();
    });

    it('gives the focus to what arrives, not to what is still leaving', async () =>
    {
        await open('/one', mode, { transition: 'fade' });
        await go('/pair');
        expect(document.activeElement?.textContent).toBe('pair');
    });

    it('swaps at once under a transition, which needs a single element', async () =>
    {
        await open('/pair', mode, { transition: 'fade' });
        expect(await go('/one')).toBe('<p>one</p>');
        expect(await go('/a/x')).toMatch(/<h2>A<\/h2><b>x<\/b> has 0<i>!<\/i>$/);
    });
});
