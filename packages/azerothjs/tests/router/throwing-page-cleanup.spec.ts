// @vitest-environment happy-dom
//
// A page, a layout or the not-found UI whose cleanup throws as <Routes> takes it out: the arriving
// page shows alone, the navigation after it works, and the failure surfaces.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    catchError, createMemoryHistory, createRoot, createRouter, createSignal, ErrorBoundary, h, hydrate, onCleanup, onUncaughtError, Outlet, Portal, render, renderToString, Routes, Show, useParams
} from 'azerothjs';
import type { MountNode, Route, Router } from 'azerothjs';
import { createBoard, hostErrors, messages, settled, shown, type Board } from '../support/panels.ts';

let root: HTMLElement;
let board: Board;
let router: Router;
let uninstall: () => void;

beforeEach(() =>
{
    root = document.body.appendChild(document.createElement('div'));
    board = createBoard();
    uninstall = (): void => undefined;
});
afterEach(() =>
{
    uninstall();
    board.onLeave.clear();
    render(() => h('i', {}), root);
    root.remove();
});

const page = (name: string) => (): HTMLElement => board.panel(name);
const layout = (name: string) => (props: { children?: MountNode | undefined }): MountNode => h('section', {}, board.panel(name), Outlet({ children: props.children }));

function table(): Route[]
{
    return [
        { path: '/one', component: page('one') },
        { path: '/two', component: page('two') },
        { path: '/item/:id', component: () => board.panel(`item ${ useParams()().id }`) },
        { path: '/pair', component: () =>
        {
            const both = document.createDocumentFragment();
            both.append(board.panel('left'), board.panel('right'));
            return both as unknown as HTMLElement;
        } },
        { path: '/a', component: layout('A'), children: [{ path: 'x', component: page('x') }, { path: 'y', component: page('y') }] },
        { path: '/b', component: layout('B'), children: [{ path: 'z', component: page('z') }] },
        { path: '/broken', component: () =>
        {
            throw new Error('build');
        } }
    ];
}

interface Options
{
    mode?: string;
    transition?: string;
    around?: (view: () => HTMLElement) => MountNode;
    missing?: () => HTMLElement;
}

/** Mounts the table at `start`, or adopts what the server rendered for it. */
async function open(start: string, { mode = 'render', transition, around = (view) => view(), missing = page('missing') }: Options = {}): Promise<void>
{
    const app = (): HTMLElement =>
    {
        router = createRouter({ history: createMemoryHistory(start), routes: table() });
        return around(() => h('main', {}, Routes({ router, transition, transitionDuration: 5000, fallback: missing }))) as HTMLElement;
    };
    if (mode === 'hydrate')
    {
        root.innerHTML = renderToString(app);
        board.cleaned();
        hydrate(app, root);
    }
    else
    {
        render(app, root);
    }
    await settled();
}

async function go(to: string): Promise<void>
{
    await router.navigate(to);
    await settled();
}

const nextFrame = (): Promise<void> => new Promise((resolve) => void requestAnimationFrame(() => resolve()));

describe.each(['render', 'hydrate'])('after %s', (mode) =>
{
    it.each([
        ['a page', '/one', '/two', '/one', ['one'], 'two', 'one'],
        ['a page whose address changes its param', '/item/1', '/item/2', '/item/3', ['item 1'], 'item 2', 'item 3'],
        ['a page of two elements', '/pair', '/two', '/pair', ['left'], 'two', 'left right'],
        ['a leaf under a layout that stays', '/a/x', '/a/y', '/a/x', ['x'], 'A y', 'A x'],
        ['a leaf that leaves with its layout', '/a/x', '/b/z', '/a/x', ['x'], 'B z', 'A x'],
        ['a layout', '/a/x', '/b/z', '/a/x', ['A'], 'B z', 'A x'],
        ['a page that gives way to not found', '/one', '/nope', '/two', ['one'], 'missing', 'two'],
        ['the not-found page', '/nope', '/one', '/two', ['missing'], 'one', 'two']
    ])('%s', async (_, from, to, then, failing, next, after) =>
    {
        await open(from, { mode });
        board.fail(...failing);
        expect(() => router.navigate(to)).toThrow(failing[0]);
        await settled();
        expect(shown(root)).toBe(next);
        expect(board.live()).toBe(next.split(' ').length === 1 || next.startsWith('item') ? 1 : 2);
        board.onLeave.clear();
        await go(then);
        expect(shown(root)).toBe(after);
        render(() => h('i', {}), root);
        expect(board.live()).toBe(0);
    });
});

it('runs every cleanup of a leaving layout and its leaf once, and hands over the first failure', async () =>
{
    const heard: unknown[] = [];
    await open('/a/x', { around: (view) => catchError(view, (error) => void heard.push(error)) as HTMLElement });
    board.fail('A', 'x');
    await go('/b/z');
    expect(shown(root)).toBe('B z');
    expect(board.cleaned()).toEqual(['x', 'A']);
    expect(messages(heard)).toEqual(['x']);
});

it('shows the page at the same address again, and after a query change', async () =>
{
    await open('/one');
    board.fail('one');
    expect(() => router.navigate('/two')).toThrow('one');
    await go('/two');
    expect(shown(root)).toBe('two');
    await go('/two?tab=1');
    expect(shown(root)).toBe('two');
});

it('lets an ErrorBoundary around the routes show its fallback', async () =>
{
    await open('/one', { around: (view) => ErrorBoundary({ children: view, fallback: (error) => board.panel(`caught ${ (error as Error).message }`) }) });
    board.fail('one');
    await go('/two');
    expect(shown(root)).toBe('caught one');
    expect(board.live()).toBe(1);
});

it('takes a page out from wherever its element has moved', async () =>
{
    await open('/one');
    const moved = document.body.appendChild(root.querySelector('.panel')!);
    await go('/two');
    expect(moved.isConnected).toBe(false);
    expect(shown(document)).toBe('two');
});

it('takes a page and its portal out when the portal fails', async () =>
{
    const target = document.body.appendChild(document.createElement('aside'));
    const history = createMemoryHistory('/one');
    render(() =>
    {
        router = createRouter({ history, routes: [{ path: '/one', component: () => h('div', {}, board.panel('one'), Portal({ target, children: () => board.panel('modal') })) }, { path: '/two', component: page('two') }] });
        return h('main', {}, Routes({ router }));
    }, root);
    await settled();
    board.fail('modal');
    expect(() => router.navigate('/two')).toThrow('modal');
    await settled();
    expect(shown(root)).toBe('two');
    expect(shown(target)).toBe('');
    expect(board.live()).toBe(1);
    target.remove();
});

describe('with a transition', () =>
{
    it('builds the third page although the first one, still leaving, fails', async () =>
    {
        await open('/one', { transition: 'fade' });
        await go('/two');
        expect(shown(root)).toBe('one two');
        board.fail('one');
        expect(() => router.navigate('/item/3')).toThrow('one');
        await settled();
        expect(shown(root)).toBe('two item 3');
        expect(board.cleaned()).toEqual(['one']);
    });

    it('has the page out before a failure at the end of its leave', async () =>
    {
        await open('/one', { transition: 'fade' });
        const leaving = root.querySelector('.panel')!;
        await go('/two');
        await nextFrame();
        board.fail('one');
        // happy-dom throws a listener's error at the dispatcher. A browser reports it to window.
        expect(() => leaving.dispatchEvent(new Event('transitionend'))).toThrow('one');
        expect(shown(root)).toBe('two');
        expect(board.cleaned()).toEqual(['one']);
        expect(board.live()).toBe(1);
    });

    it('asks for its name once the pages of the last navigation are out', async () =>
    {
        const seen: string[] = [];
        render(() =>
        {
            router = createRouter({ history: createMemoryHistory('/one'), routes: table() });
            return h('main', {}, Routes({ router, transitionDuration: 5000, transition: () =>
            {
                seen.push(shown(root));
                return 'fade';
            } }));
        }, root);
        await settled();
        await go('/two');
        await go('/item/3');
        expect(seen).toEqual(['one', 'two']);
    });

    it('swaps at once when the function that names it throws', async () =>
    {
        const heard: unknown[] = [];
        uninstall = onUncaughtError((error) => void heard.push(error));
        render(() =>
        {
            router = createRouter({ history: createMemoryHistory('/one'), routes: table() });
            return h('main', {}, Routes({ router, transition: () =>
            {
                throw new Error('name');
            } }));
        }, root);
        await settled();
        await go('/two');
        expect(shown(root)).toBe('two');
        expect(messages(heard)).toEqual(['name']);
    });
});

describe('two failures of one navigation', () =>
{
    it.each([['/one', 'one'], ['/nope', 'missing']])('from %s to a page that cannot be built, both are heard', async (from, name) =>
    {
        const heard: unknown[] = [];
        uninstall = onUncaughtError((error) => void heard.push(error));
        await open(from);
        board.fail(name);
        await go('/broken');
        expect(messages(heard)).toEqual([name, 'build']);
        expect(shown(root)).toBe('');
        expect(board.live()).toBe(0);
        await go('/two');
        expect(shown(root)).toBe('two');
    });

    it('from a page to a not-found page that cannot be built, both are heard', async () =>
    {
        const heard: unknown[] = [];
        uninstall = onUncaughtError((error) => void heard.push(error));
        await open('/one', { missing: () =>
        {
            throw new Error('build');
        } });
        board.fail('one');
        await go('/nope');
        expect(messages(heard)).toEqual(['one', 'build']);
        expect(shown(root)).toBe('');
    });

    it('without a listener, the navigation throws the cleanup and the host gets the page', async () =>
    {
        await open('/one');
        board.fail('one');
        const heard = await hostErrors(() => expect(() => router.navigate('/broken')).toThrow('one'));
        expect(messages(heard)).toEqual(['build']);
    });
});

describe('a cleanup that closes the page the routes are on', () =>
{
    it.each(([['/one', '/two', 'one'], ['/one', '/nope', 'one'], ['/nope', '/one', 'missing']] as const).flatMap(([from, to, name]) => [[from, to, name, 'fails'], [from, to, name, 'is fine']]))('from %s to %s builds nothing after it: %s %s', async (from, to, name, how) =>
    {
        const heard: unknown[] = [];
        uninstall = onUncaughtError((error) => void heard.push(error));
        await open(from);
        const built: string[] = [];
        const { panel } = board;
        board.panel = (next): HTMLElement =>
        {
            built.push(next);
            return panel(next);
        };
        board.onLeave.set(name, () => render(() => h('b', {}, 'login'), root));
        if (how === 'fails')
        {
            board.fail(name);
        }
        await go(to);
        expect(root.textContent).toBe('login');
        expect(built).toEqual([]);
        expect(board.live()).toBe(0);
        expect(messages(heard)).toEqual(how === 'fails' ? [name] : []);
    });
});

describe('what a page\'s cleanup sees', () =>
{
    const isIn = (name: string): boolean => [...root.querySelectorAll('.panel')].some((panel) => panel.textContent === name);

    it.each([['/one', 'one'], ['/pair', 'left'], ['/a/x', 'x'], ['/nope', 'missing']])('%s is still in the page', async (from, name) =>
    {
        await open(from);
        const seen: boolean[] = [];
        board.onLeave.set(name, () => void seen.push(isIn(name)));
        await go('/two');
        expect(seen).toEqual([true]);
    });

    it('one that was still leaving is out', async () =>
    {
        await open('/one', { transition: 'fade' });
        await go('/two');
        const seen: boolean[] = [];
        board.onLeave.set('one', () => void seen.push(isIn('one')));
        await go('/item/3');
        expect(seen).toEqual([false]);
    });
});

describe('the routes themselves going away', () =>
{
    it.each([['/one', 'one'], ['/a/x', 'x'], ['/a/x', 'A'], ['/nope', 'missing']])('at %s throw what %s throws, with every cleanup done', async (at, name) =>
    {
        const dispose = createRoot((stop) =>
        {
            root.append(h('main', {}, Routes({ router: createRouter({ history: createMemoryHistory(at), routes: table() }), fallback: page('missing') })));
            return stop;
        });
        await settled();
        board.fail(name);
        expect(dispose).toThrow(name);
        expect(board.live()).toBe(0);
        expect(shown(root)).toBe('');
    });

    it('end a page in the middle of its leave too', async () =>
    {
        await open('/one', { transition: 'fade' });
        await go('/two');
        expect(shown(root)).toBe('one two');
        render(() => h('i', {}, 'next'), root);
        expect(board.cleaned().sort()).toEqual(['one', 'two']);
        expect(board.live()).toBe(0);
    });

    it('build no page in an outlet whose own root goes, when its page navigates', async () =>
    {
        let stop!: () => void;
        const built: string[] = [];
        const leaf = (name: string) => (): HTMLElement =>
        {
            built.push(name);
            return board.panel(name);
        };
        const own = (props: { children?: MountNode | undefined }): MountNode => h('section', {}, createRoot((dispose) =>
        {
            stop = dispose;
            return h('div', {}, props.children as HTMLElement);
        }));
        render(() =>
        {
            router = createRouter({ history: createMemoryHistory('/a/x'), routes: [{ path: '/a', component: own, children: [{ path: 'x', component: leaf('x') }, { path: 'y', component: leaf('y') }] }] });
            return h('main', {}, Routes({ router }));
        }, root);
        await settled();
        board.onLeave.set('x', () => void router.navigate('/a/y'));
        stop();
        await settled();
        expect(built).toEqual(['x']);
        expect(board.live()).toBe(0);
    });

    it('build no page for a cleanup that navigates', async () =>
    {
        await open('/one');
        board.onLeave.set('one', () => void router.navigate('/two'));
        render(() => h('i', {}, 'next'), root);
        await settled();
        expect(board.cleaned()).toEqual(['one']);
        expect(board.live()).toBe(0);
        expect(root.textContent).toBe('next');
    });

    it.each([['/', 'a page'], ['/nope', 'the not-found page']])('leave nothing at %s when a cleanup adds to %s', async (at) =>
    {
        const [names, setNames] = createSignal(['a', 'b']);
        // A page of several nodes: the range of the Show it returns, with two holes in it.
        const content = (): MountNode => Show({ when: true, children: () => [
            (() => names().map((name) => board.panel(name))) as unknown as HTMLElement,
            (() =>
            {
                onCleanup(() => setNames((all) => [...all, 'late']));
                return h('i', {}, 'tail');
            }) as unknown as HTMLElement
        ] });
        const dispose = createRoot((stop) =>
        {
            root.append(h('main', {}, Routes({ router: createRouter({ history: createMemoryHistory(at), routes: [{ path: '/', component: content }] }), fallback: () => content() as HTMLElement })));
            return stop;
        });
        await settled();
        expect(root.textContent).toBe('abtail');
        dispose();
        expect(root.textContent).toBe('');
        expect(board.live()).toBe(0);
    });
});
