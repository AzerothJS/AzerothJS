// @vitest-environment happy-dom
//
// Which mount owns a container. A component can mount something else in its own container while it is
// being built or adopted: the newer mount, its DOM and its cleanup stay, and the older one claims
// nothing more. What a cleanup mounts on the way out never wins over what the caller asked for.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    createEffect, createMemo, createMemoryHistory, createRoot, createRouter, createSignal, Dynamic, ErrorBoundary, For, h, hydrate, hydrateIslands, Match, onCleanup, Outlet, Portal, render, renderToString, Routes,
    Show, Suspense, Switch, Transition, TransitionGroup, untrack
} from 'azerothjs';
import type { MountNode, Router } from 'azerothjs';
import { subscriberCount } from 'azerothjs/internal';
import { settled } from '../support/panels.ts';

const key = (name: string): string => name;

let root: HTMLElement;
let elsewhere: HTMLElement;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() =>
{
    root = document.body.appendChild(document.createElement('div'));
    elsewhere = document.body.appendChild(document.createElement('aside'));
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() =>
{
    render(() => h('i', {}), root);
    root.remove();
    elsewhere.remove();
});

/** The mount that takes the container over: it counts its cleanups, and its text is live. */
function newerMount(): { view: () => HTMLElement; write: () => void; live: () => number; cleaned: () => number }
{
    const [beat, setBeat] = createSignal(0);
    let cleaned = 0;
    return {
        view: () =>
        {
            onCleanup(() => void cleaned++);
            return h('main', {}, () => `new ${ beat() }`);
        },
        write: () => setBeat((n) => n + 1),
        live: () => subscriberCount(beat),
        cleaned: () => cleaned
    };
}

/** The newer mount is alone in the container, live, and ends once with the next render(). */
function expectOnly(newer: ReturnType<typeof newerMount>): void
{
    expect(root.textContent).toBe('new 0');
    expect(root.querySelectorAll('main')).toHaveLength(1);
    expect(newer.cleaned()).toBe(0);
    newer.write();
    expect(root.textContent).toBe('new 1');
    expect(newer.live()).toBe(1);
    render(() => h('u', {}, 'third'), root);
    expect(root.textContent).toBe('third');
    expect(newer.cleaned()).toBe(1);
    expect(newer.live()).toBe(0);
}

describe('a component that render()s over its container while it is hydrated', () =>
{
    const wheres: Record<string, (replace: () => void) => HTMLElement> = {
        'its body': (replace) =>
        {
            replace();
            return h('p', {}, 'old');
        },
        'a nested component': (replace) => h('p', {}, ((): string =>
        {
            replace();
            return 'old';
        })()),
        'an effect': (replace) =>
        {
            createEffect(replace);
            return h('p', {}, 'old');
        },
        'a memo': (replace) =>
        {
            createMemo(replace);
            return h('p', {}, 'old');
        },
        'a ref': (replace) => h('p', { ref: replace }, 'old')
    };

    it.each(Object.keys(wheres).flatMap((where) => [['matches', where], ['differs', where]]))('keeps the newer mount: the served page %s, from %s', (served, where) =>
    {
        const newer = newerMount();
        const [beat] = createSignal(0);
        let builds = 0;
        root.innerHTML = served === 'matches' ? '<p>old</p>' : '<p>old</p><i></i>';
        hydrate(() =>
        {
            builds++;
            createEffect(() => void beat());
            return wheres[where]!(() => render(newer.view, root));
        }, root);
        expect(builds).toBe(1);
        expect(subscriberCount(beat)).toBe(0);
        expect(warn).not.toHaveBeenCalled();
        expectOnly(newer);
    });

    it('keeps it when a rebuild after an ordinary mismatch replaces itself', () =>
    {
        const newer = newerMount();
        let builds = 0;
        root.innerHTML = '<i></i>';
        hydrate(() =>
        {
            if (++builds === 2)
            {
                render(newer.view, root);
            }
            return h('p', {}, 'old');
        }, root);
        expect(builds).toBe(2);
        expect(warn).toHaveBeenCalledOnce();
        expectOnly(newer);
    });

    it('leaves a container it emptied empty', () =>
    {
        root.innerHTML = '<i></i>';
        let builds = 0;
        hydrate(() =>
        {
            builds++;
            render(() => [], root);
            return h('p', {}, 'old');
        }, root);
        expect(root.innerHTML).toBe('');
        expect(builds).toBe(1);
    });

    it('still throws its own error when that is not a mismatch', () =>
    {
        const newer = newerMount();
        root.innerHTML = '<p>old</p>';
        expect(() => hydrate(() =>
        {
            render(newer.view, root);
            throw new Error('component');
        }, root)).toThrow('component');
        expectOnly(newer);
    });

    it('recovers from an ordinary mismatch, also when it mounted something in another container', () =>
    {
        const toasts = document.createElement('div');
        root.innerHTML = '<i></i>';
        let builds = 0;
        hydrate(() =>
        {
            builds++;
            render(() => h('b', {}, 'toast'), toasts);
            return h('p', {}, 'page');
        }, root);
        expect(root.innerHTML).toBe('<p>page</p>');
        expect(toasts.innerHTML).toBe('<b>toast</b>');
        expect(builds).toBe(2);
        expect(warn).toHaveBeenCalledOnce();
    });
});

/** One component inside each owner, as nothing but the owner's first content. */
const owners: Record<string, (child: () => HTMLElement) => MountNode> = {
    'nothing': (child) => child(),
    'a hole': (child) => (() => child()) as unknown as MountNode,
    'an array hole': (child) => (() => [child()]) as unknown as MountNode,
    'Show': (child) => Show({ when: true, children: child }),
    'a value Show': (child) => Show({ when: () => 'x', children: (value) =>
    {
        void value;
        return child();
    } }),
    'a Show in a Show': (child) => Show({ when: true, children: () => h('div', {}, Show({ when: true, children: child })) }),
    'Switch': (child) => Switch({ children: [Match({ when: true, children: child })] }),
    'Dynamic': (child) => Dynamic({ component: () => child }),
    'For': (child) => For({ each: ['a'], key, children: child }),
    'TransitionGroup': (child) => TransitionGroup({ each: ['a'], key, children: child }),
    'Transition': (child) => Transition({ when: true, children: child }),
    'Suspense': (child) => Suspense({ on: [], fallback: () => h('i', {}), children: child }),
    'ErrorBoundary': (child) => ErrorBoundary({ fallback: () => h('i', {}, 'fallback'), children: child }),
    'Portal': (child) => Portal({ target: elsewhere, children: child }),
    'Routes': (child) => Routes({ router: createRouter({ history: createMemoryHistory('/'), routes: [{ path: '/', component: () => child() }] }) }),
    'the not-found page': (child) => Routes({ router: createRouter({ history: createMemoryHistory('/nope'), routes: [] }), fallback: child }),
    'a layout': (child) => Routes({ router: createRouter({
        history: createMemoryHistory('/a/x'),
        routes: [{ path: '/a', component: (props: { children?: MountNode | undefined }) => h('section', {}, Outlet({ children: props.children })), children: [{ path: 'x', component: () => child() }] }]
    }) })
};

describe.each(['render', 'hydrate'])('replaced by render() during %s', (mode) =>
{
    it.each(Object.keys(owners).flatMap((owner) => [[owner, 'at the root'], [owner, 'inside an element']]))('%s %s leaves the newer mount alone', async (owner, place) =>
    {
        const newer = newerMount();
        const later: string[] = [];
        let armed = false;
        const child = (): HTMLElement =>
        {
            if (armed)
            {
                armed = false;
                render(newer.view, root);
            }
            return h('p', {}, 'old');
        };
        const after = (): MountNode => Show({ when: true, children: () =>
        {
            later.push('built');
            return h('b', {}, 'after');
        } });
        const app = (): MountNode => place === 'at the root' ? [owners[owner]!(child), h('b', {}, 'beside'), after()] : h('div', {}, owners[owner]!(child), h('b', {}, 'beside'), after());
        if (mode === 'hydrate')
        {
            root.innerHTML = renderToString(app as () => HTMLElement);
            later.length = 0;
        }
        armed = true;
        (mode === 'hydrate' ? hydrate : render)(app, root);
        await settled();
        expect(elsewhere.textContent).toBe('');
        if (mode === 'hydrate')
        {
            // The walk ends there: what comes later on the page is not even built.
            expect(later).toEqual([]);
        }
        expect(warn).not.toHaveBeenCalled();
        expectOnly(newer);
    });
});

describe('a page that hydrate()s the same nodes again while it is adopted', () =>
{
    /** Served by one page and adopted by two: the old one hands over in its first content. */
    function handOver(view: (name: string, replace: () => void) => MountNode, served = 'old'): void
    {
        let armed = false;
        const page = (name: string): MountNode => view(name, () =>
        {
            if (armed && name === 'old')
            {
                armed = false;
                hydrate(() => page('new'), root);
            }
        });
        root.innerHTML = renderToString(() => page(served) as HTMLElement);
        armed = true;
        hydrate(() => page('old'), root);
    }

    it.each(Object.keys(owners).filter((owner) => owner !== 'Portal').flatMap((owner) => [[owner, 'its body'], [owner, 'a ref']]))('under %s, handed over in %s, answers the newer page alone', (owner, where) =>
    {
        const clicks: string[] = [];
        handOver((name, replace) => h('main', {}, owners[owner]!(() =>
        {
            const [count, setCount] = createSignal(0);
            if (where === 'its body')
            {
                replace();
            }
            return h('article', { ref: () => where === 'a ref' ? replace() : undefined }, h('button', { onClick: () =>
            {
                clicks.push(name);
                setCount((n) => n + 1);
            } }, 'add'), h('b', {}, () => String(count())));
        })));
        expect(root.textContent).toBe('add0');
        root.querySelector('button')!.click();
        expect(clicks).toEqual(['new']);
        expect(root.textContent).toBe('add1');
    });

    it.each(['a ref', 'a getter'])('attaches no handler and writes no attribute after %s on the same element', (what) =>
    {
        const clicks: string[] = [];
        handOver((name, replace) => h('button', {
            ...what === 'a ref' ? { ref: replace } : { class: () =>
            {
                untrack(replace);
                return 'x';
            } },
            title: name,
            onClick: () => void clicks.push(name)
        }, 'go'));
        const button = root.querySelector('button')!;
        button.click();
        expect(clicks).toEqual(['new']);
        expect(button.title).toBe('new');
    });

    it.each([
        ['class', 'button', (el: Element) => el.className],
        ['data-mode', 'button', (el: Element) => el.getAttribute('data-mode')],
        ['value', 'input', (el: Element) => (el as HTMLInputElement).value],
        ['textContent', 'p', (el: Element) => el.textContent],
        ['its text', 'textarea', (el: Element) => (el as HTMLTextAreaElement).value]
    ] as const)('does not write %s of a <%s> over the newer page when its getter hands over', (name, tag, read) =>
    {
        handOver((page, replace) =>
        {
            const value = (): string =>
            {
                untrack(replace);
                return page;
            };
            return name === 'its text' ? h(tag, {}, value) : h(tag, { [name]: value });
        });
        expect(read(root.firstElementChild!)).toBe('new');
    });

    it.each(['text', 'an only child', 'an array of text'])('does not write %s over the newer page', (what) =>
    {
        handOver((name, replace) =>
        {
            const value = (): unknown =>
            {
                untrack(replace);
                return what === 'an array of text' ? [name, '!'] : name;
            };
            return h('main', {}, what === 'an only child' ? null : 'a ', value as () => HTMLElement, what === 'an only child' ? null : h('b', {}, 'end'));
        });
        expect(root.textContent).toBe(what === 'text' ? 'a newend' : what === 'an only child' ? 'new' : 'a new!end');
    });

    it('builds no page for a conditional outlet whose condition hands over', () =>
    {
        const built: string[] = [];
        handOver((name, replace) =>
        {
            const leaf = (): HTMLElement =>
            {
                built.push(name);
                return h('p', {}, name);
            };
            const layout = (props: { children?: MountNode | undefined }): MountNode => h('section', {}, () =>
            {
                untrack(replace);
                return props.children as HTMLElement;
            });
            return h('main', {}, Routes({ router: createRouter({ history: createMemoryHistory('/a/x'), routes: [{ path: '/a', component: layout, children: [{ path: 'x', component: leaf }] }] }) }));
        });
        expect(root.textContent).toBe('new');
        // The first one is the server's.
        expect(built.slice(1)).not.toContain('old');
    });
});

describe('a later update that mounts over the page', () =>
{
    it.each(['a hole at the root', 'an array at the root', 'an only child', 'Show at the root', 'ErrorBoundary at the root', 'the not-found page'].flatMap((owner) => [[owner, 'rendered'], [owner, 'hydrated']]))('from %s, %s, places nothing beside the newer mount', async (owner, how) =>
    {
        const newer = newerMount();
        const [beat] = createSignal(0);
        const [side, setSide] = createSignal(true);
        let router: Router | undefined;
        const next = (): HTMLElement =>
        {
            render(newer.view, root);
            return h('p', {}, () => `late ${ beat() }`);
        };
        const app = (): MountNode =>
        {
            switch (owner)
            {
                case 'a hole at the root': return (() => side() ? h('p', {}, 'old') : next()) as unknown as MountNode;
                case 'an array at the root': return (() => side() ? ['old'] : [next(), 'late']) as unknown as MountNode;
                case 'an only child': return h('section', {}, () => side() ? h('p', {}, 'old') : next());
                case 'Show at the root': return Show({ when: side, children: () => h('p', {}, 'old'), fallback: next });
                case 'ErrorBoundary at the root': return ErrorBoundary({ children: () =>
                {
                    createEffect(() =>
                    {
                        if (!side())
                        {
                            throw new Error('child');
                        }
                    });
                    return h('p', {}, 'old');
                }, fallback: next });
                default:
                    router = createRouter({ history: createMemoryHistory('/'), routes: [{ path: '/', component: () => h('p', {}, 'old') }] });
                    return Routes({ router, fallback: next });
            }
        };
        if (how === 'hydrated')
        {
            root.innerHTML = renderToString(app as () => HTMLElement);
            hydrate(app, root);
        }
        else
        {
            render(app, root);
        }
        await settled();
        if (router === undefined)
        {
            setSide(false);
        }
        else
        {
            await router.navigate('/nope');
        }
        expectOnly(newer);
        if (owner === 'a hole at the root' || owner === 'an array at the root')
        {
            // The hole has no place left for the value it built, so that is undone.
            expect(subscriberCount(beat)).toBe(0);
        }
    });

    it.each(['Show', 'a hole', 'a hydrated hole'].flatMap((owner) => [[owner, 'on its own'], [owner, 'by a page that is gone']]))('stays a loud error in %s, mounted %s, whose place the application removed by hand', (owner, by) =>
    {
        const [side, setSide] = createSignal(true);
        const view = (): MountNode => owner === 'Show'
            ? Show({ when: side, children: () => h('p', {}, 'a'), fallback: () => h('p', {}, 'b') })
            : (() => side() ? h('p', {}, 'a') : h('p', {}, 'b')) as unknown as MountNode;
        const leavePage = createRoot((dispose) =>
        {
            if (owner === 'a hydrated hole')
            {
                root.innerHTML = renderToString(view as () => HTMLElement);
                hydrate(view, root);
            }
            else
            {
                render(view, root);
            }
            return dispose;
        });
        if (by === 'by a page that is gone')
        {
            leavePage();
        }
        expect(root.textContent).toBe('a');
        root.replaceChildren();
        // An adopted hole still knows the parent it was in, so there it is the DOM that refuses.
        expect(() => setSide(false)).toThrow(owner === 'a hydrated hole' ? /not a child of this node/ : TypeError);
    });
});

it('render() lets go of nodes the application had put in the container', () =>
{
    const clicks: string[] = [];
    const button = h('button', { onClick: () => void clicks.push('old') }, 'go');
    root.append(button);
    render(() => h('p', {}, 'page'), root);
    expect(root.innerHTML).toBe('<p>page</p>');
    root.append(button);
    button.click();
    expect(clicks).toEqual([]);
});

describe('render() from a component that is being hydrated', () =>
{
    it.each(['its body', 'an effect'])('builds DOM in another container, from %s', (where) =>
    {
        const toasts = document.createElement('div');
        const show = (): void => render(() => h('b', {}, 'toast'), toasts);
        root.innerHTML = '<p>page</p>';
        hydrate(() =>
        {
            if (where === 'its body')
            {
                show();
            }
            else
            {
                createEffect(show);
            }
            return h('p', {}, 'page');
        }, root);
        expect(toasts.innerHTML).toBe('<b>toast</b>');
        expect(root.innerHTML).toBe('<p>page</p>');
    });
});

describe('a mount whose cleanup throws', () =>
{
    const failing = (): HTMLElement =>
    {
        onCleanup(() =>
        {
            throw new Error('old');
        });
        return h('p', {}, 'old');
    };

    it.each(['render', 'hydrate'])('gives way to the next %s, which throws after that', (mode) =>
    {
        const newer = newerMount();
        render(failing, root);
        expect(() => (mode === 'render' ? render : hydrate)(newer.view, root)).toThrow('old');
        expect(root.textContent).toBe('new 0');
        newer.write();
        expect(root.textContent).toBe('new 1');
    });

    it('is rebuilt after a mismatch, and hydrate() throws after that', () =>
    {
        root.innerHTML = '<i></i>';
        let builds = 0;
        expect(() => hydrate(() => ++builds === 1 ? failing() : h('p', {}, 'right'), root)).toThrow('old');
        expect(root.innerHTML).toBe('<p>right</p>');
        expect(builds).toBe(2);
    });
});

describe('a cleanup that mounts in the container it is leaving', () =>
{
    it.each(['render', 'hydrate'])('does not win over the next %s, and is ended itself', (mode) =>
    {
        const between = newerMount();
        render(() =>
        {
            onCleanup(() => render(between.view, root));
            return h('p', {}, 'first');
        }, root);
        (mode === 'render' ? render : hydrate)(() => h('u', {}, 'second'), root);
        expect(root.innerHTML).toBe('<u>second</u>');
        expect(between.cleaned()).toBe(1);
        expect(between.live()).toBe(0);
    });

    /** A helper whose views all put the empty view back when they leave, the empty one included. */
    function restoring(back = render): { mount: (name: string, how?: typeof render) => void; built: string[]; live: () => number }
    {
        const [beat] = createSignal(0);
        const built: string[] = [];
        const mount = (name: string, how = render): void => how(() =>
        {
            built.push(name);
            onCleanup(() => mount('empty', back));
            return h('p', {}, name, () =>
            {
                beat();
                return '';
            });
        }, root);
        return { mount, built, live: () => subscriberCount(beat) };
    }

    it.each([['render', render], ['hydrate', hydrate]] as const)('cannot keep a container that always restores itself, by %s, from the page the caller mounts', (_, back) =>
    {
        const { mount, built, live } = restoring(back);
        mount('empty');
        mount('page');
        expect(root.textContent).toBe('page');
        // Hydrating a view over another one's DOM builds it twice: the second time after the mismatch.
        expect(built).toEqual(back === render ? ['empty', 'empty', 'page'] : ['empty', 'empty', 'empty', 'page']);
        expect(live()).toBe(1);
        mount('other');
        expect(root.textContent).toBe('other');
        expect(live()).toBe(1);
    });

    it('does not win over the page a mismatch rebuilds', () =>
    {
        const { mount, live } = restoring();
        root.innerHTML = '<i></i>';
        mount('page', hydrate);
        expect(warn).toHaveBeenCalledOnce();
        expect(root.textContent).toBe('page');
        expect(live()).toBe(1);
    });
});

type Chunk = { default: () => HTMLElement };

/** Routes whose first page is still loading in the browser, and what lets it land. */
function coldRoutes(server: boolean, name: string, onClick: () => void): { routes: () => MountNode; router: Router; land: () => void }
{
    let resolve!: (chunk: Chunk) => void;
    const chunk = new Promise<Chunk>((done) =>
    {
        resolve = done;
    });
    const page = (): HTMLElement => h('p', {}, name, h('button', { onClick }, name));
    const router = createRouter({
        history: createMemoryHistory('/'),
        routes: [server ? { path: '/', component: page } : { path: '/', lazy: () => chunk }, { path: '/login', component: () => h('p', {}, 'login') }]
    });
    return { router, routes: () => Routes({ router, fallback: () => h('p', {}, 'none') }), land: () => resolve({ default: page }) };
}

describe('a cold route that gives its ticket back while the page is adopted', () =>
{
    const triggers: Record<string, (go: () => void) => MountNode> = {
        'a ref': (go) => h('i', { ref: go }, 'x'),
        'a Show': (go) => Show({ when: true, children: () =>
        {
            go();
            return h('i', {}, 'x');
        } }),
        'an effect in a Show': (go) => Show({ when: true, children: () =>
        {
            createEffect(go);
            return h('i', {}, 'x');
        } }),
        'a hole': (go) => h('i', {}, () =>
        {
            untrack(go);
            return 'x';
        }),
        'a row': (go) => For({ each: ['x'], key, children: (item) =>
        {
            go();
            return h('i', {}, item);
        } })
    };

    it.each(Object.keys(triggers).flatMap((trigger) => [[trigger, '/login', 'login'], [trigger, '/nope', 'none']]))('%s that navigates to %s leaves the rest of the page adopted', async (trigger, to, shows) =>
    {
        let builds = 0;
        let clicks = 0;
        let land!: () => void;
        const app = (server: boolean): HTMLElement =>
        {
            builds++;
            const cold = coldRoutes(server, 'home', () => undefined);
            land = cold.land;
            return h('main', {}, cold.routes(), triggers[trigger]!(() => server ? undefined : void cold.router.navigate(to)), h('input', {}), h('button', { onClick: () => void clicks++ }, 'go'));
        };
        root.innerHTML = renderToString(() => app(true));
        builds = 0;
        const input = root.querySelector('input')!;
        input.value = 'typed early';
        hydrate(() => app(false), root);
        expect(builds).toBe(1);
        expect(root.querySelector('input')).toBe(input);
        expect(input.value).toBe('typed early');
        [...root.querySelectorAll('button')].at(-1)!.click();
        expect(clicks).toBe(1);
        expect(root.querySelector('p')!.textContent).toBe(shows);
        land();
        await settled();
        expect(root.querySelector('p')!.textContent).toBe(shows);
        expect(warn).not.toHaveBeenCalled();
    });

    it('does not keep a second cold route from coming alive', async () =>
    {
        const [open, setOpen] = createSignal(true);
        let clicks = 0;
        let land!: () => void;
        const app = (server: boolean): HTMLElement =>
        {
            const second = coldRoutes(server, 'second', () => void clicks++);
            land = second.land;
            return h('main', {},
                Show({ when: open, children: () => coldRoutes(server, 'first', () => undefined).routes() }),
                h('i', { ref: () => server ? undefined : setOpen(false) }, 'x'),
                h('section', {}, second.routes()));
        };
        root.innerHTML = renderToString(() => app(true));
        const served = root.querySelector('section p');
        hydrate(() => app(false), root);
        land();
        await settled();
        expect(root.querySelector('section p')).toBe(served);
        root.querySelector<HTMLElement>('section button')!.click();
        expect(clicks).toBe(1);
    });
});

describe('the end of an adoption', () =>
{
    // Raw markup keeps a streamed boundary no component adopts. In development its number is named.
    const boundary = (): HTMLElement => h('div', { innerHTML: '<!--azc:suspense:7--><b>raw</b><!--/azc-->' });
    const named = '[azeroth] No Suspense adopted streamed boundary 7 in this hydrated root.';
    const seeds = globalThis as { __AZS_S?: Record<string, unknown> };

    beforeEach(() =>
    {
        seeds.__AZS_S = { '7.l': 1 };
    });
    afterEach(() =>
    {
        delete seeds.__AZS_S;
    });

    it('comes with the walk when nothing waits', () =>
    {
        const app = (): HTMLElement => h('main', {}, boundary());
        root.innerHTML = renderToString(app);
        hydrate(app, root);
        expect(warn.mock.calls).toEqual([[named]]);
    });

    it.each(['', ' in an ErrorBoundary'])('waits for a cold route%s', async (where) =>
    {
        let land!: () => void;
        const app = (server: boolean): HTMLElement =>
        {
            const cold = coldRoutes(server, 'home', () => undefined);
            land = cold.land;
            return h('main', {}, boundary(), where === '' ? cold.routes() : ErrorBoundary({ fallback: () => 'failed', children: cold.routes }));
        };
        root.innerHTML = renderToString(() => app(true));
        hydrate(() => app(false), root);
        expect(warn).not.toHaveBeenCalled();
        land();
        await settled();
        expect(warn.mock.calls).toEqual([[named]]);
    });

    it('waits no longer for a cold route in an ErrorBoundary that went away', () =>
    {
        const [open, setOpen] = createSignal(true);
        const app = (server: boolean): HTMLElement => h('main', {}, boundary(), Show({
            when: open,
            children: () => ErrorBoundary({ fallback: () => 'failed', children: coldRoutes(server, 'home', () => undefined).routes })
        }));
        root.innerHTML = renderToString(() => app(true));
        hydrate(() => app(false), root);
        expect(warn).not.toHaveBeenCalled();
        setOpen(false);
        expect(warn.mock.calls).toEqual([[named]]);
    });

    it('does not come when a component failed, which others of the page may have needed', () =>
    {
        let served = true;
        const app = (): HTMLElement => h('main', {}, boundary(), () =>
        {
            if (!served)
            {
                throw new Error('now');
            }
            return 'served';
        });
        root.innerHTML = renderToString(app);
        served = false;
        expect(() => hydrate(app, root)).toThrow('now');
        expect(warn).not.toHaveBeenCalled();
    });

    it('comes for an island too', async () =>
    {
        const island = (): HTMLElement => h('div', { 'data-azeroth-island': 'a', 'data-azeroth-props': '{}' }, boundary());
        root.innerHTML = renderToString(island);
        expect(await hydrateIslands({ a: async () => island }, root)).toBe(1);
        expect(warn.mock.calls).toEqual([[named]]);
    });
});

describe('islands', () =>
{
    const marked = (tag: string, inner: string): string => `<${ tag } data-azeroth-island="a" data-azeroth-props="{}">${ inner }</${ tag }>`;
    let logged: string[];

    beforeEach(() =>
    {
        logged = [];
        vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => void logged.push(parts.map((part) => part instanceof Error ? part.message : String(part)).join(' ')));
    });

    const revive = (component: () => HTMLElement): Promise<number> => hydrateIslands({ a: async () => component }, root);

    it.each(['its body', 'a ref'])('stop where their component mounts something else on their anchor, from %s', async (where) =>
    {
        root.innerHTML = marked('div', '<button>go</button>');
        const anchor = root.firstElementChild as HTMLElement;
        const clicks: string[] = [];
        const newer = (): MountNode => [h('button', { onClick: () => void clicks.push('new') }, 'go')];
        await revive(() =>
        {
            if (where === 'its body')
            {
                render(newer, anchor);
            }
            return h('div', { ref: () => where === 'a ref' ? render(newer, anchor) : undefined, onClick: () => void clicks.push('old root') }, h('button', { onClick: () => void clicks.push('old') }, 'go'));
        });
        root.querySelector('button')!.click();
        expect(clicks).toEqual(['new']);
        expect(warn).not.toHaveBeenCalled();
        expect(logged).toEqual([]);
    });

    it('stay static when their component throws, and say so', async () =>
    {
        root.innerHTML = marked('p', 'served');
        expect(await revive(() =>
        {
            throw new Error('component');
        })).toBe(0);
        expect(root.textContent).toBe('served');
        expect(logged).toEqual(['hydrateIslands: island "a" failed to revive - left static. component']);
    });

    it('revive again although a cleanup of their last mount throws, and say so', async () =>
    {
        root.innerHTML = marked('p', 'island');
        const component = (): HTMLElement =>
        {
            onCleanup(() =>
            {
                throw new Error('old');
            });
            return h('p', {}, 'island');
        };
        expect(await revive(component)).toBe(1);
        expect(await revive(component)).toBe(1);
        expect(logged).toEqual(['hydrateIslands: a cleanup of island "a" failed. old']);
    });

    it('are rebuilt after a mismatch although the half-adopted one fails, and end what its cleanup mounted', async () =>
    {
        root.innerHTML = marked('em', 'served');
        const anchor = root.firstElementChild as HTMLElement;
        const between = newerMount();
        let builds = 0;
        expect(await revive(() =>
        {
            if (++builds === 1)
            {
                onCleanup(() =>
                {
                    render(between.view, anchor);
                    throw new Error('half');
                });
            }
            return h('p', {}, 'island');
        })).toBe(1);
        expect(root.innerHTML).toBe('<p>island</p>');
        expect(between.cleaned()).toBe(1);
        expect(between.live()).toBe(0);
        expect(logged).toEqual(['hydrateIslands: a cleanup of island "a" failed. half']);
    });

    it('keep what building them again after a mismatch mounts on their anchor', async () =>
    {
        root.innerHTML = marked('div', '<q>other</q>');
        const anchor = root.firstElementChild as HTMLElement;
        const newer = newerMount();
        let builds = 0;
        let ended = 0;
        await revive(() =>
        {
            onCleanup(() => void ended++);
            if (++builds === 2)
            {
                render(newer.view, anchor);
            }
            return h('div', {}, h('p', {}, 'island'));
        });
        expect(root.textContent).toBe('new 0');
        expect(root.firstElementChild).toBe(anchor);
        expect([builds, ended]).toEqual([2, 2]);
        newer.write();
        expect(root.textContent).toBe('new 1');
        render(() => h('i', {}), anchor);
        expect(newer.cleaned()).toBe(1);
        expect(newer.live()).toBe(0);
    });

    it.each(['matches', 'differs'])('adopt a lazy route once it lands: the served page %s', async (served) =>
    {
        let clicks = 0;
        let land!: (chunk: { default: () => HTMLElement }) => void;
        const chunk = new Promise<{ default: () => HTMLElement }>((resolve) =>
        {
            land = resolve;
        });
        const page = (tag: string) => (): HTMLElement => h(tag, {}, h('button', { onClick: () => void clicks++ }, 'go'));
        const island = (server: boolean) => (): HTMLElement => h('div', { 'data-azeroth-island': 'a', 'data-azeroth-props': '{}' }, Routes({
            router: createRouter({ history: createMemoryHistory('/'), routes: [server ? { path: '/', component: page('p') } : { path: '/', lazy: () => chunk }] })
        }));
        root.innerHTML = renderToString(island(true));
        const button = root.querySelector('button')!;
        expect(await revive(island(false))).toBe(1);
        land({ default: page(served === 'matches' ? 'p' : 'section') });
        await settled();
        expect(root.querySelector('button') === button).toBe(served === 'matches');
        root.querySelector('button')!.click();
        expect(clicks).toBe(1);
        expect(warn).toHaveBeenCalledTimes(served === 'matches' ? 0 : 1);
    });
});
