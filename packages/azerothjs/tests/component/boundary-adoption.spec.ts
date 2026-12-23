// @vitest-environment happy-dom
//
// An <ErrorBoundary> on a page the server wrote: it takes its content over like every other component. When that goes wrong
// the browser builds the content, in the boundary alone, and what fails there shows the fallback.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    batch, createEffect, createMemoryHistory, createRouter, createSignal, ErrorBoundary, For, h, hydrate, onMount, onRootDispose, onUncaughtError, render, renderToString, Routes
} from 'azerothjs';
import type { Child, MountNode, Router } from 'azerothjs';
import { resetDataCache } from 'azerothjs/internal';
import { settled } from '../support/panels.ts';

let host: HTMLElement;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() =>
{
    host = document.body.appendChild(document.createElement('div'));
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() =>
{
    render(() => h('i', {}), host);
    host.remove();
    warn.mockRestore();
});

const failed = (error: unknown, reset: () => void): Child => h('button', { onClick: reset }, `failed: ${ (error as Error).message }`);
const text = (): string => host.textContent;
const FAILS_FIRST = '[azeroth hydrate] The content of an <ErrorBoundary> could not be taken over and is built in the browser:';
/** What was said about a content that had to be built. */
const said = (): string[] => warn.mock.calls.map(([line, error]: unknown[]) => (line === FAILS_FIRST ? (error as Error).message : String(line)));

/** Serves a page, lets a person type into its first field, and takes it over. */
function takeOver(app: () => HTMLElement, onServer: () => void = () => undefined, inBrowser: () => void = () => undefined): { input: HTMLInputElement | null; nodes: Element[] }
{
    onServer();
    host.innerHTML = renderToString(app);
    inBrowser();
    const nodes = [...host.querySelectorAll('*')];
    const input = host.querySelector('input');
    if (input !== null)
    {
        input.value = 'typed';
        input.focus();
    }
    hydrate(app, host);
    return { input, nodes };
}

describe('an ErrorBoundary at hydration', () =>
{
    it('keeps what was served, typed and focused, and builds its children once', () =>
    {
        const [count, setCount] = createSignal(0);
        const built = vi.fn();
        const app = (): HTMLElement => h('main', {}, h('h1', {}, 'Page'), ErrorBoundary({
            fallback: failed,
            children: () =>
            {
                built();
                return h('form', {}, h('input', {}), h('b', { onClick: () => setCount((n) => n + 1) }, () => count()));
            }
        }), h('footer', {}, 'end'));
        const { input, nodes } = takeOver(app, undefined, () => built.mockClear());

        expect(nodes.every((node) => node.isConnected)).toBe(true);
        expect([input?.value, document.activeElement === input, built.mock.calls.length]).toEqual(['typed', true, 1]);
        host.querySelector('b')?.click();
        expect(text()).toBe('Page1end');
        expect(warn.mock.calls).toEqual([]);
    });

    it('takes its content over inside a batch', () =>
    {
        const [count, setCount] = createSignal(0);
        const app = (): HTMLElement => h('main', {}, ErrorBoundary({ fallback: failed, children: () => h('p', {}, () => count()) }));
        host.innerHTML = renderToString(app);
        const served = host.querySelector('p');
        batch(() => hydrate(app, host));
        setCount(1);
        expect([text(), host.querySelector('p') === served]).toEqual(['1', true]);
        expect(warn.mock.calls).toEqual([]);
    });

    it('takes over several nodes, text, a list and a hole', () =>
    {
        const [names, setNames] = createSignal(['a', 'b']);
        const app = (): HTMLElement => h('main', {}, ErrorBoundary({
            fallback: failed,
            children: (): MountNode => [h('b', {}, 'one'), ' and ', () => names().length, For({ each: names, key: (name) => name, children: (name) => h('li', {}, name) }) as HTMLElement]
        }));
        const { nodes } = takeOver(app);
        setNames(['b', 'c']);
        expect(text()).toBe('one and 2bc');
        expect(nodes.filter((node) => node.isConnected).map((node) => node.localName)).toEqual(['main', 'b', 'li']);
        expect(warn.mock.calls).toEqual([]);
    });

    it('shows the fallback for a failure later, and its children again on reset', () =>
    {
        const [broken, setBroken] = createSignal(false);
        const ended = vi.fn();
        const app = (): HTMLElement => h('main', {}, ErrorBoundary({
            fallback: failed,
            children: () =>
            {
                onRootDispose(ended);
                return h('p', {}, () =>
                {
                    if (broken())
                    {
                        throw new Error('later');
                    }
                    return 'fine';
                });
            }
        }));
        takeOver(app, undefined, () => ended.mockClear());
        setBroken(true);
        expect([text(), ended.mock.calls.length]).toEqual(['failed: later', 1]);
        setBroken(false);
        host.querySelector('button')?.click();
        expect(text()).toBe('fine');
    });

    it.each(['its setup', 'an effect'])('shows the fallback for a failure of %s while the page is taken over', (where) =>
    {
        let broken = false;
        const fail = (): void =>
        {
            if (broken)
            {
                throw new Error('now');
            }
        };
        const app = (): HTMLElement => h('main', {}, h('input', {}), ErrorBoundary({
            fallback: failed,
            children: () =>
            {
                if (where === 'an effect')
                {
                    createEffect(fail);
                }
                else
                {
                    fail();
                }
                return h('p', {}, 'fine');
            }
        }), h('b', {}, 'after'));
        const { input } = takeOver(app, undefined, () => broken = true);
        expect(text()).toBe('failed: nowafter');
        expect([host.querySelector('input') === input, input?.value]).toEqual([true, 'typed']);
        broken = false;
        host.querySelector('button')?.click();
        expect(text()).toBe('fineafter');
        expect(said()).toEqual(['now']);
    });

    it.each(['a setup', 'a setup after what the server failed at', 'a setup after another page', 'a fallback'])('has elements to work on in %s that the browser builds', (where) =>
    {
        let served = true;
        const draw = (): HTMLElement =>
        {
            const canvas = h('canvas', {});
            if (!served || where === 'a setup after what the server failed at')
            {
                canvas.setAttribute('width', '40');
            }
            return canvas;
        };
        const app = (): HTMLElement => h('main', {}, h('input', {}), ErrorBoundary({
            fallback: () => where === 'a fallback' ? draw() : 'failed',
            children: () =>
            {
                if (where === 'a fallback' && !served)
                {
                    throw new Error('now');
                }
                return where === 'a setup after another page' && served ? h('b', {}, 'served') : draw();
            }
        }));
        const { input } = takeOver(app, undefined, () => served = false);
        expect([host.querySelector('canvas')?.getAttribute('width'), text(), input?.isConnected]).toEqual(['40', '', true]);
    });

    it.each([true, false])('builds its children where the server had failed (and the browser does: %s)', (again) =>
    {
        let broken = true;
        // The served fallback looks like the children, so it would be taken for them.
        const app = (): HTMLElement => h('main', {}, h('input', {}), ErrorBoundary({
            fallback: (error) => h('p', {}, `failed: ${ (error as Error).message }`),
            children: () =>
            {
                if (broken)
                {
                    throw new Error('server');
                }
                return h('p', {}, 'fine');
            }
        }));
        const { input } = takeOver(app, undefined, () => broken = again);
        expect(text()).toBe(again ? 'failed: server' : 'fine');
        expect([host.querySelectorAll('p').length, input?.isConnected]).toEqual([1, true]);
        expect(warn.mock.calls).toEqual([]);
    });

    it.each([
        ['another element', ['p', 'i'], ['section', 'i']],
        ['an element less at the start', ['p', 'i'], ['i']],
        ['an element less at the end', ['i', 'p'], ['i']],
        ['an element more', ['i'], ['i', 'p']]
    ])('builds a page that differs anew within itself alone, once, and says so: %s', (_what, onServer, inBrowser) =>
    {
        let served = true;
        const built = vi.fn();
        const [count, setCount] = createSignal(0);
        const app = (): HTMLElement => h('main', {}, h('input', {}), ErrorBoundary({
            fallback: failed,
            children: (): MountNode =>
            {
                built();
                return (served ? onServer : inBrowser).map((tag) => (tag === 'i' ? h('i', {}, () => count()) : h(tag, {}, `${ tag } `))) as unknown as MountNode;
            }
        }), h('b', {}, 'after'));
        const { input } = takeOver(app, undefined, () =>
        {
            served = false;
            built.mockClear();
        });
        const shown = (n: number): string => `${ inBrowser.map((tag) => (tag === 'i' ? n : `${ tag } `)).join('') }after`;
        expect(text()).toBe(shown(0));
        setCount(1);
        expect(text()).toBe(shown(1));
        expect([input?.isConnected, input?.value, built.mock.calls.length]).toEqual([true, 'typed', 2]);
        expect(said()).toEqual([expect.stringContaining('[azeroth hydrate] ')]);
    });

    it.each([false, true])('lets the error of its fallback out (into another boundary: %s)', (outer) =>
    {
        let broken = false;
        const inner = (): HTMLElement => h('section', {}, ErrorBoundary({
            fallback: (error) =>
            {
                throw new Error(`after ${ (error as Error).message }`);
            },
            children: () =>
            {
                if (broken)
                {
                    throw new Error('now');
                }
                return h('p', {}, 'fine');
            }
        }));
        const app = (): HTMLElement => h('main', {}, outer ? ErrorBoundary({ fallback: failed, children: inner }) : inner());
        if (outer)
        {
            takeOver(app, undefined, () => broken = true);
            expect(text()).toBe('failed: after now');
        }
        else
        {
            expect(() => takeOver(app, undefined, () => broken = true)).toThrow('after now');
        }
    });

    it('keeps to itself what a cleanup of the children says that were never on the page', async () =>
    {
        const heard: string[] = [];
        const stop = onUncaughtError((error) => heard.push((error as Error).message));
        let served = true;
        const chart = (): HTMLElement =>
        {
            let drawn: { end: () => void } | undefined;
            onMount(() =>
            {
                drawn = { end: () => undefined };
            });
            onRootDispose(() =>
            {
                if (drawn === undefined)
                {
                    throw new Error('never drawn');
                }
            });
            return h('i', {});
        };
        const app = (): HTMLElement => h('main', {}, ErrorBoundary({
            fallback: failed,
            children: () => h('section', {}, ErrorBoundary({ fallback: failed, children: () => (served ? h('b', {}, 'page') : [chart(), h('u', {}, 'page')] as unknown as MountNode) }))
        }));
        host.innerHTML = renderToString(app);
        served = false;
        hydrate(app, host);
        await settled();
        stop();
        expect([text(), host.querySelector('u') !== null, heard]).toEqual(['page', true, ['never drawn']]);
    });

    it('builds its children in the browser for an effect that fails after a batch around hydrate()', () =>
    {
        let left = 0;
        const app = (): HTMLElement => h('main', {}, h('input', {}), ErrorBoundary({
            fallback: failed,
            children: () =>
            {
                createEffect(() =>
                {
                    if (left-- > 0)
                    {
                        throw new Error('now');
                    }
                });
                return h('p', {}, 'fine');
            }
        }));
        host.innerHTML = renderToString(app);
        const input = host.querySelector('input');
        left = 1;
        batch(() => hydrate(app, host));
        expect([text(), host.querySelector('input') === input, said()]).toEqual(['fine', true, ['now']]);
    });

    it('shows its fallback on a page that had to be built anew as a whole', () =>
    {
        let served = true;
        const app = (): HTMLElement => h('main', {}, served ? h('p', {}) : h('section', {}), ErrorBoundary({
            fallback: failed,
            children: () =>
            {
                if (!served)
                {
                    throw new Error('now');
                }
                return h('p', {}, 'fine');
            }
        }));
        takeOver(app, undefined, () => served = false);
        expect(text()).toBe('failed: now');
    });

    it.each([
        ['rendered', false, false], ['rendered', true, false], ['hydrated', false, false], ['hydrated', true, false], ['hydrated', false, true], ['hydrated', true, true]
    ])('leaves a page alone that its children gave to another, %s (and fail then: %s, in a boundary within: %s)', (how, fails, nested) =>
    {
        const [count, setCount] = createSignal(0);
        const page = (children: () => MountNode) => (): HTMLElement => h('main', {}, ErrorBoundary({
            fallback: failed,
            children: nested ? () => ErrorBoundary({ fallback: failed, children }) : children
        }));
        const other = page(() => h('b', { onClick: () => setCount((n) => n + 1) }, () => count()));
        host.innerHTML = renderToString(other);
        const served = host.querySelector('b');
        hydrate(page(() =>
        {
            (how === 'rendered' ? render : hydrate)(other, host);
            if (fails)
            {
                throw new Error('given away');
            }
            return h('b', {}, '0');
        }), host);
        host.querySelector('b')?.click();
        expect([text(), host.querySelector('b') === served]).toEqual(['1', how === 'hydrated']);
        expect(warn.mock.calls).toEqual([]);
    });

    it('lets the nearest of two catch, and keeps the rest', () =>
    {
        let broken = false;
        const app = (): HTMLElement => h('main', {}, ErrorBoundary({
            fallback: () => 'outer',
            children: () => h('div', {}, h('input', {}), ErrorBoundary({
                fallback: failed,
                children: () =>
                {
                    if (broken)
                    {
                        throw new Error('inner');
                    }
                    return h('p', {}, 'fine');
                }
            }))
        }));
        const { input } = takeOver(app, undefined, () => broken = true);
        expect(text()).toBe('failed: inner');
        expect(input?.isConnected).toBe(true);
    });

    // The parser wraps rows directly in a table in a tbody of its own, where no component can take its range over.
    it.each([['a tbody', true], ['a table', false]])('shows rows in %s', (_where, kept) =>
    {
        const [name, setName] = createSignal('a');
        const rows = (): MountNode => ErrorBoundary({ fallback: failed, children: () => h('tr', {}, h('td', {}, () => name())) });
        const app = (): HTMLElement => h('table', {}, kept ? h('tbody', {}, rows() as HTMLElement) : rows() as HTMLElement);
        const { nodes } = takeOver(app);
        setName('b');
        expect(text()).toBe('b');
        expect([nodes.find((node) => node.localName === 'td')?.isConnected, warn.mock.calls.length]).toEqual([kept, kept ? 0 : 1]);
    });

    it('keeps a page that waits for its code', async () =>
    {
        const page = (): HTMLElement => h('p', {}, 'lazy page');
        let load!: (page: unknown) => void;
        const app = (lazy: () => Promise<unknown>) => (): HTMLElement =>
        {
            const router = createRouter({ history: createMemoryHistory('/'), routes: [{ path: '/', ...(served ? { component: page } : { lazy: lazy as never }) }] });
            return h('main', {}, ErrorBoundary({ fallback: failed, children: () => Routes({ router }) }));
        };
        let served = true;
        host.innerHTML = renderToString(app(() => Promise.resolve(page)));
        served = false;
        const p = host.querySelector('p');
        hydrate(app(() => new Promise((resolve) => load = resolve)), host);
        expect([text(), host.querySelector('p') === p]).toEqual(['lazy page', true]);
        await settled();
        load({ default: page });
        await settled();
        expect([text(), host.querySelector('p') === p]).toEqual(['lazy page', true]);
        expect(warn.mock.calls).toEqual([]);
    });
});

/** Serves a page, takes it over while its routes wait for their code, and answers what brings the code of each. */
function wait(app: (routes: (name: string) => HTMLElement) => HTMLElement, pages: Record<string, () => HTMLElement>): Record<string, () => Promise<void>>
{
    let served = true;
    const load: Record<string, () => Promise<void>> = {};
    const code = Object.fromEntries(Object.entries(pages).map(([name, component]) => [name, new Promise<unknown>((resolve) => load[name] = async () =>
    {
        resolve({ default: component });
        await settled();
    })]));
    const routes = (name: string): HTMLElement =>
    {
        const route = served ? { component: pages[name] as () => HTMLElement } : { lazy: (() => code[name]) as never };
        return Routes({ router: createRouter({ history: createMemoryHistory('/'), routes: [{ path: '/', ...route }] }) }) as HTMLElement;
    };
    host.innerHTML = renderToString(() => app(routes));
    resetDataCache();
    served = false;
    hydrate(() => app(routes), host);
    return load;
}

describe('a page in an ErrorBoundary that waits for its code', () =>
{
    it.each(['fails', 'fails once', 'fails once in an effect', 'differs'])('is built in the browser alone when it %s', async (how) =>
    {
        const [count, setCount] = createSignal(0);
        let browser = false;
        let left = how === 'fails' ? Infinity : how === 'differs' ? 0 : 1;
        const fail = (): void =>
        {
            if (browser && left-- > 0)
            {
                throw new Error('late');
            }
        };
        const first = (): HTMLElement =>
        {
            if (how.endsWith('in an effect'))
            {
                createEffect(fail);
            }
            else
            {
                fail();
            }
            return browser && how === 'differs' ? h('section', {}, 'first') : h('p', {}, 'first');
        };
        const second = (): HTMLElement => h('b', { onClick: () => setCount((n) => n + 1) }, () => count());
        const app = (routes: (name: string) => HTMLElement): HTMLElement => h('main', {}, h('input', {}),
            ErrorBoundary({ fallback: failed, children: () => routes('first') }), ' ', ErrorBoundary({ fallback: failed, children: () => routes('second') }));
        const load = wait(app, { first, second });
        browser = true;
        const input = host.querySelector('input');
        await load['first']?.();
        expect(text()).toBe(how === 'fails' ? 'failed: late 0' : 'first 0');
        expect(host.querySelector('section') !== null).toBe(how === 'differs');
        await load['second']?.();
        host.querySelector('b')?.click();
        expect(text()).toBe(how === 'fails' ? 'failed: late 1' : 'first 1');
        expect(host.querySelector('input')).toBe(input);
        expect(said().length).toBe(1);
    });

    it('shows the fallback after one more build when an effect of it fails first and then its setup', async () =>
    {
        let builds = 0;
        let browser = false;
        const page = (): HTMLElement =>
        {
            const first = ++builds === 1;
            const fail = (): void =>
            {
                if (browser)
                {
                    throw new Error('late');
                }
            };
            if (first)
            {
                createEffect(fail);
            }
            else
            {
                fail();
            }
            return h('p', {}, 'page');
        };
        const load = wait((routes) => h('main', {}, ErrorBoundary({ fallback: failed, children: () => routes('page') })), { page });
        browser = true;
        builds = 0;
        await load['page']?.();
        expect([text(), builds, said()]).toEqual(['failed: late', 2, ['late']]);
    });

    it('does not keep the rest of the boundary from failing', async () =>
    {
        const [broken, setBroken] = createSignal(false);
        const load = wait((routes) => h('main', {}, ErrorBoundary({
            fallback: failed,
            children: () => h('div', {}, () =>
            {
                if (broken())
                {
                    throw new Error('meanwhile');
                }
                return 'fine';
            }, routes('page'))
        })), { page: () => h('p', {}, 'page') });
        setBroken(true);
        expect([text(), said()]).toEqual(['failed: meanwhile', []]);
        setBroken(false);
        host.querySelector('button')?.click();
        await load['page']?.();
        expect(text()).toBe('finepage');
    });

    it('that fails without a boundary leaves the others to wait', async () =>
    {
        const [count, setCount] = createSignal(0);
        let browser = false;
        const first = (): HTMLElement =>
        {
            if (browser)
            {
                throw new Error('late');
            }
            return h('p', {}, 'first');
        };
        const heard = vi.fn();
        const load = wait((routes) => h('main', {}, routes('first'), routes('second')), { first, second: () => h('b', { onClick: () => setCount((n) => n + 1) }, () => count()) });
        browser = true;
        process.on('unhandledRejection', heard);
        await load['first']?.();
        await settled();
        process.off('unhandledRejection', heard);
        expect(heard.mock.calls.map(([error]) => (error as Error).message)).toEqual(['late']);
        await load['second']?.();
        host.querySelector('b')?.click();
        expect(text()).toBe('first1');
    });
});

it.each([false, true])('shows its fallback at once for a failure later that comes from another page being hydrated (which gives its place away: %s)', (gives) =>
{
    const [broken, setBroken] = createSignal(false);
    const built = vi.fn();
    takeOver(() => h('main', {}, ErrorBoundary({
        fallback: failed,
        children: () =>
        {
            built();
            return h('p', {}, () =>
            {
                if (broken())
                {
                    throw new Error('later');
                }
                return 'fine';
            });
        }
    })), undefined, () => built.mockClear());
    const second = document.body.appendChild(document.createElement('div'));
    second.innerHTML = '<b>second</b>';
    hydrate(() =>
    {
        if (gives)
        {
            render(() => h('b', {}, 'second'), second);
        }
        setBroken(true);
        return h('b', {}, 'second');
    }, second);
    expect([text(), built.mock.calls.length, warn.mock.calls]).toEqual(['failed: later', 1, []]);
    render(() => h('i', {}), second);
    second.remove();
});

describe('an outlet in an ErrorBoundary at hydration', () =>
{
    it.each(['fails', 'fails once', 'differs', 'is the same'])('shows its page and the next ones when the first %s', async (how) =>
    {
        let browser = false;
        let left = how === 'fails once' ? 1 : how === 'fails' ? Infinity : 0;
        let router!: Router;
        const home = (): HTMLElement =>
        {
            if (browser && left-- > 0)
            {
                throw new Error('now');
            }
            return h(browser && how === 'differs' ? 'h2' : 'h1', {}, 'home');
        };
        const layout = (props: { children?: MountNode | undefined }): HTMLElement => h('div', {}, h('input', {}), ErrorBoundary({ fallback: failed, children: () => props.children as MountNode }));
        const app = (): HTMLElement =>
        {
            router = createRouter({
                history: createMemoryHistory('/'),
                routes: [{ path: '/', component: layout, children: [{ path: '', component: home }, { path: 'about', component: () => h('h1', {}, 'about') }] }]
            });
            return h('main', {}, Routes({ router }));
        };
        const { input } = takeOver(app, undefined, () => browser = true);
        expect(text()).toBe(how === 'fails' ? 'failed: now' : 'home');
        // It is the page that was there, no navigation to it.
        expect(document.activeElement).toBe(input);
        left = 0;
        host.querySelector('button')?.click();
        expect(text()).toBe('home');
        router.navigate('/about');
        await settled();
        expect(text()).toBe('about');
        router.navigate('/');
        await settled();
        expect([text(), host.querySelector('input') === input, input?.value]).toEqual(['home', true, 'typed']);
        expect(said().length).toBe(how === 'is the same' ? 0 : 1);
    });
});
