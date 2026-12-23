// @vitest-environment happy-dom
//
// A page can go away in the middle of its own work: a request's source finds no session and mounts the
// login page, or a setup disposes the root it runs in. A computation registers with its owner after its
// first run, so that disposal has not reached what the run is still making. No request starts for such a
// page, and what a run makes after its page went away is undone.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    batch, cached, catchError, createEffect, createMemo, createMemoryHistory, createResource, createRoot, createRouter, createSignal, createStore, createStream, Dynamic, ErrorBoundary, For, getOwner, h,
    hydrate, Match, onCleanup, onMount, onRootDispose, onUncaughtError, Outlet, Portal, render, renderToString, Routes, runWithOwner, Show, Suspense, Switch, Transition, TransitionGroup
} from 'azerothjs';
import type { MountNode, Resource } from 'azerothjs';
import { bindContent, bindHole, componentScope, resetDataCache, subscriberCount, tmpl } from 'azerothjs/internal';
import { messages, settled } from '../support/panels.ts';

type Kind = 'resource' | 'cached resource' | 'resource without a source' | 'stream';
const kinds: Kind[] = ['resource', 'cached resource', 'resource without a source', 'stream'];

/** Counts the requests that start, and how many are still open. None of them ever answers. */
class Requests
{
    public starts = 0;
    readonly #signals: AbortSignal[] = [];

    public get open(): number
    {
        return this.#signals.filter((signal) => !signal.aborted).length;
    }

    /** Makes one whose source calls `first` before it answers its key. */
    public make(kind: Kind, first: () => void): void
    {
        const begin = (signal: AbortSignal): Promise<never> =>
        {
            this.starts++;
            this.#signals.push(signal);
            return new Promise(() => undefined);
        };
        const source = (): string =>
        {
            first();
            return 'key';
        };
        const load = (_: string, signal: AbortSignal): Promise<string> => begin(signal);
        switch (kind)
        {
            case 'stream':
                createStream(source, (_, signal) => begin(signal));
                return;
            case 'resource without a source':
                first();
                createResource((signal: AbortSignal) => begin(signal));
                return;
            case 'resource':
                createResource(source, load);
                return;
            default:
                createResource(source, cached('first-run', load));
        }
    }
}

let requests: Requests;
let root: HTMLElement;
let uninstall: () => void;

beforeEach(() =>
{
    resetDataCache();
    requests = new Requests();
    root = document.body.appendChild(document.createElement('div'));
    uninstall = (): void => undefined;
});
afterEach(() =>
{
    uninstall();
    render(() => h('i', {}), root);
    root.remove();
});

type Wrap = (build: () => void) => void;

/** What stands between the root that goes away and the request, each in its first run. */
const between: Record<string, Wrap> = {
    'an effect': (build) => void createEffect(build),
    'two effects': (build) => void createEffect(() => void createEffect(build)),
    'a memo': (build) => void createMemo(build),
    'an effect in a memo': (build) => void createMemo(() => void createEffect(build)),
    'a memo in an effect': (build) => void createEffect(() => void createMemo(build)),
    'a component in an effect': (build) => void createEffect(() => componentScope(build)),
    'nothing': (build) => build(),
    'an effect in a batch': (build) => batch(() => void createEffect(build))
};

describe.each(kinds)('a %s whose source disposes the root', (kind) =>
{
    it.each(Object.keys(between))('starts nothing under %s', async (wrap) =>
    {
        createRoot((dispose) => between[wrap]!(() => requests.make(kind, dispose)));
        await settled();
        expect(requests.starts).toBe(0);
    });

    it('starts as usual in a root of the application\'s own, which nobody disposed', async () =>
    {
        let end!: () => void;
        createRoot((dispose) => void createEffect(() => createRoot((own) =>
        {
            end = own;
            requests.make(kind, dispose);
        })));
        await settled();
        expect(requests.starts).toBe(1);
        expect(requests.open).toBe(1);
        end();
        // The cache keeps a request for readers that may still come.
        expect(requests.open).toBe(kind === 'cached resource' ? 1 : 0);
    });

    it('starts as usual in a store that was first used there', async () =>
    {
        createRoot((dispose) =>
        {
            const useData = createStore(() =>
            {
                requests.make(kind, dispose);
                return {};
            });
            createEffect(() => void useData());
        });
        await settled();
        expect(requests.starts).toBe(1);
        expect(requests.open).toBe(1);
    });

    it('starts nothing under an owner that is gone already', async () =>
    {
        const owner = createRoot((dispose) =>
        {
            const gone = getOwner();
            dispose();
            return gone;
        });
        const ran: string[] = [];
        runWithOwner(owner, () => createEffect(() =>
        {
            ran.push('body');
            onCleanup(() => void ran.push('cleanup'));
            requests.make(kind, () => undefined);
        }));
        await settled();
        expect(ran).toEqual(['body', 'cleanup']);
        expect(requests.starts).toBe(0);
    });
});

/** The first content of each owner, as an application writes it. */
const owners: Record<string, (child: () => HTMLElement) => MountNode> = {
    'a direct child': (child) => child(),
    'a hole': (child) => h('div', {}, () => child()),
    'a template hole': (child) =>
    {
        const element = tmpl('<div><!--[--><!--]--></div>')() as HTMLElement;
        bindHole(element.firstChild as ChildNode, () => child());
        return element;
    },
    'a compiled only child': (child) =>
    {
        const element = tmpl('<div></div>')() as HTMLElement;
        bindContent(element, () => child());
        return element;
    },
    'Show': (child) => Show({ when: true, children: child }),
    'Switch': (child) => Switch({ children: [Match({ when: true, children: child })] }),
    'Dynamic': (child) => Dynamic({ component: () => child }),
    'For': (child) => For({ each: ['a'], key: (name) => name, children: child }),
    'TransitionGroup': (child) => TransitionGroup({ each: ['a'], key: (name) => name, children: child }),
    'Transition': (child) => Transition({ when: true, children: child }),
    'Suspense': (child) => Suspense({ on: [], fallback: () => h('i', {}), children: child }),
    'ErrorBoundary': (child) => ErrorBoundary({ fallback: () => h('i', {}, 'fallback'), children: child }),
    'Portal': (child) => Portal({ target: root, children: child }),
    'a page': (child) => routes('/one', child),
    'a page in a Show': (child) => Show({ when: true, children: () => routes('/one', child) }),
    'the not-found page': (child) => routes('/nope', child),
    'the not-found page in a Show': (child) => Show({ when: true, children: () => routes('/nope', child) }),
    'a leaf': (child) => routes('/a/x', child),
    'a leaf in a conditional outlet': (child) => routes('/b/x', child),
    'a leaf in a compiled conditional outlet': (child) => routes('/c/x', child)
};

function routes(at: string, leaf: () => HTMLElement): MountNode
{
    const children = [{ path: 'x', component: () => leaf() }];
    type Slot = { children?: MountNode | undefined };
    return Routes({
        router: createRouter({ history: createMemoryHistory(at), routes: [
            { path: '/one', component: () => leaf() },
            { path: '/a', component: (props: Slot) => h('section', {}, Outlet({ children: props.children })), children },
            { path: '/b', component: (props: Slot) => h('section', {}, () => props.children as HTMLElement), children },
            { path: '/c', component: (props: Slot) => owners['a template hole']!(() => props.children as HTMLElement), children }
        ] }),
        fallback: leaf
    });
}

const inTheBrowserOnly = ['a template hole', 'a compiled only child', 'a leaf in a compiled conditional outlet'];

describe.each(['render', 'hydrate'])('a component that finds no session on its first %s', (mode) =>
{
    it.each(Object.keys(owners).filter((owner) => mode === 'render' || !inTheBrowserOnly.includes(owner)))('in %s, starts no request once the login page is up', async (owner) =>
    {
        let expired = false;
        const app = (): HTMLElement => h('main', {}, owners[owner]!(() =>
        {
            requests.make('resource', () =>
            {
                if (expired)
                {
                    expired = false;
                    render(() => h('form', {}, 'login'), root);
                }
            });
            return h('p', {}, 'page');
        }));
        if (mode === 'hydrate')
        {
            root.innerHTML = renderToString(app);
        }
        expired = true;
        (mode === 'render' ? render : hydrate)(app, root);
        await settled();
        expect(root.textContent).toBe('login');
        expect(requests.starts).toBe(0);
    });
});

describe('the rest of a component whose request will not start', () =>
{
    const load = (_: number): Promise<{ name: string }> => new Promise(() => undefined);
    const greet = (user: Resource<{ name: string }>): HTMLElement => h('p', {}, () => user.loading() ? 'loading' : user.data()!.name);
    const suspended = (user: Resource<{ name: string }>): HTMLElement => h('p', {}, Suspense({ on: [user], fallback: () => h('i', {}, 'loading'), children: () => h('b', {}, user.data()!.name) }));

    it.each(['a direct child', 'a hole', 'Show', 'For', 'ErrorBoundary'].flatMap((owner) => [[owner, 'loading()'], [owner, '<Suspense>']]))('in %s, is built as while the request is pending: %s', (owner, reads) =>
    {
        const errors: unknown[] = [];
        uninstall = onUncaughtError((error) => void errors.push(error));
        let seen: string | null = null;
        createRoot((dispose) => root.append(h('main', {}, owners[owner]!(() =>
        {
            const user = createResource(() =>
            {
                dispose();
                return 7;
            }, load);
            const view = (reads === 'loading()' ? greet : suspended)(user);
            seen = view.textContent;
            return view;
        }))));
        // Right under the root that is gone, a <Suspense> shows nothing: it ends as soon as it is made.
        expect(seen).toBe(owner === 'a direct child' && reads === '<Suspense>' ? '' : 'loading');
        expect(errors).toEqual([]);
    });

    it('sees a cached answer of another page as pending too, instead of a missing one', async () =>
    {
        const read = cached('shared-user', async (_: number) => ({ name: 'ann' }));
        let shared!: Resource<{ name: string }>;
        const keep = createRoot((dispose) =>
        {
            shared = createResource(() => 7, read);
            return dispose;
        });
        await settled();
        expect(shared.data()).toEqual({ name: 'ann' });
        let text: string | null = null;
        createRoot((dispose) => void createEffect(() =>
        {
            text = greet(createResource(() =>
            {
                dispose();
                return 7;
            }, read)).textContent;
        }));
        expect(text).toBe('loading');
        keep();
    });

    it.each([false, null, undefined] as const)('sees no request at all when the source skips with %s', (key) =>
    {
        let loading: boolean | undefined;
        createRoot((dispose) => void createEffect(() =>
        {
            const user = createResource<{ name: string }, number>(() =>
            {
                dispose();
                return key;
            }, load);
            loading = user.loading();
        }));
        expect(loading).toBe(false);
    });

    it('shows the initial value of a resource that has one', () =>
    {
        let text: string | null = null;
        createRoot((dispose) => void createEffect(() =>
        {
            text = greet(createResource(() =>
            {
                dispose();
                return 7;
            }, load, { initialValue: { name: 'ann' } })).textContent;
        }));
        expect(text).toBe('ann');
    });

    it('shows the error of a resource that was served one', () =>
    {
        const served = new Error('served');
        let seen: unknown[] = [];
        createRoot((dispose) => void createEffect(() =>
        {
            const user = createResource(() =>
            {
                dispose();
                return 7;
            }, load, { initialError: served });
            seen = [user.loading(), user.error()];
        }));
        expect(seen).toEqual([false, served]);
    });

    it.each([['an answer', 'user 1', []], ['an error', undefined, ['no user']], ['a skip', undefined, []]] as const)('keeps %s when a later key closes the page', async (first, data, errors) =>
    {
        const [id, setId] = createSignal(1);
        let user!: Resource<string>;
        createRoot((dispose) =>
        {
            user = createResource(() =>
            {
                if (id() === 2)
                {
                    dispose();
                }
                return first === 'a skip' && id() === 1 ? false : id();
            }, async (now) =>
            {
                if (first === 'an error')
                {
                    throw new Error('no user');
                }
                return `user ${ now }`;
            });
        });
        await settled();
        const state = (): unknown[] => [user.data(), user.loading(), messages(user.error() === null ? [] : [user.error()])];
        expect(state()).toEqual([data, false, errors]);
        setId(2);
        expect(state()).toEqual([data, false, errors]);
    });

    it.each(['resource', 'stream'] as const)('still hears a %s\'s source that closes the page and throws', async (kind) =>
    {
        const heard: unknown[] = [];
        createRoot((dispose) => void createEffect(() => void catchError(() => requests.make(kind, () =>
        {
            dispose();
            throw new Error('source');
        }), (error) => void heard.push(error))));
        await settled();
        expect(messages(heard)).toEqual(['source']);
        expect(requests.starts).toBe(0);
    });

    it('settles a refetch asked for in the same run', async () =>
    {
        let settles = false;
        createRoot((dispose) => void createEffect(() =>
        {
            const user = createResource(() =>
            {
                dispose();
                return 7;
            }, load);
            void user.refetch().then(() =>
            {
                settles = true;
            });
        }));
        await settled();
        expect(settles).toBe(true);
    });
});

describe('a stream', () =>
{
    const streamOf = (key: () => number): { starts: number[]; stop: () => void } =>
    {
        const starts: number[] = [];
        const stop = createRoot((dispose) =>
        {
            createStream(key, async (now) =>
            {
                starts.push(now);
                return new Response('text');
            });
            return dispose;
        });
        return { starts, stop };
    };

    it('asks nothing when its root goes right after it was made', async () =>
    {
        const { starts, stop } = streamOf(() => 1);
        stop();
        await settled();
        expect(starts).toEqual([]);
    });

    it('asks only for the last of several keys in one tick', async () =>
    {
        const [key, setKey] = createSignal(1);
        const { starts, stop } = streamOf(key);
        setKey(2);
        setKey(3);
        await settled();
        expect(starts).toEqual([3]);
        stop();
    });
});

it.each(['the effect', 'the root'])('a cleanup that writes the source of a request its effect owns does not start it again, when %s goes', async (what) =>
{
    const [id, setId] = createSignal(1);
    let starts = 0;
    const dispose = createRoot((all) =>
    {
        const stop = createEffect(() =>
        {
            onCleanup(() => setId(2));
            createResource(id, () =>
            {
                starts++;
                return new Promise<string>(() => undefined);
            });
        });
        return what === 'the effect' ? stop : all;
    });
    dispose();
    await settled();
    expect(starts).toBe(1);
});

it('a cleanup that writes the source of a request its memo made does not start it again as the memo computes anew', () =>
{
    const [id, setId] = createSignal(1);
    const [turn, setTurn] = createSignal(0);
    const starts: number[] = [];
    const dispose = createRoot((stop) =>
    {
        const made = createMemo(() =>
        {
            const now = turn();
            createResource(id, () =>
            {
                starts.push(now);
                return new Promise<string>(() => undefined);
            });
            onCleanup(() => setId((n) => n + 1));
        });
        made();
        setTurn(1);
        made();
        return stop;
    });
    expect(starts).toEqual([0, 1]);
    dispose();
    expect(starts).toEqual([0, 1]);
});

describe('what a run makes after its page went away', () =>
{
    interface Seen { log: string[]; live: number; dispose: () => void }

    /** A body that disposes its root half way. `when` is the run that does it. */
    async function halfWay(kind: string, when: string): Promise<Seen>
    {
        const log: string[] = [];
        const [beat] = createSignal(0);
        const [go, setGo] = createSignal(when !== 'a later run');
        let dispose!: () => void;
        let read: () => unknown = () => undefined;
        const body = (): (() => void) | undefined =>
        {
            if (!go())
            {
                return undefined;
            }
            const make = (name: string): void =>
            {
                onCleanup(() => void log.push(`${ name } cleanup`));
                onRootDispose(() => void log.push(`${ name } owned`));
                createEffect(() => void beat());
                onMount(() => void log.push(`${ name } mounted`));
            };
            make('before');
            dispose();
            make('after');
            return () => void log.push('returned');
        };
        const create = (): void => createRoot((stop) =>
        {
            dispose = stop;
            if (kind === 'effect')
            {
                createEffect(body);
            }
            else
            {
                read = createMemo(() => void body());
            }
        });
        if (when === 'a first run in a batch')
        {
            batch(create);
        }
        else
        {
            create();
        }
        setGo(true);
        read();
        await settled();
        return { log, live: subscriberCount(beat), dispose };
    }

    it.each([['effect', 'the first run'], ['effect', 'a first run in a batch'], ['effect', 'a later run'], ['memo', 'the first run'], ['memo', 'a later run']])('%s, %s: is undone once', async (kind, when) =>
    {
        const { log, live, dispose } = await halfWay(kind, when);
        const undone = ['after cleanup', 'after owned', 'before cleanup', 'before owned', ...kind === 'effect' ? ['returned'] : []];
        expect([...log].sort()).toEqual(undone.sort());
        expect(live).toBe(0);
        dispose();
        expect(log).toHaveLength(undone.length);
    });

    it.each(['effect', 'memo'].flatMap((kind) => [[kind, 'its handler'], [kind, 'onUncaughtError']]))('%s: is reported to %s when undoing it fails', async (kind, who) =>
    {
        const heard: string[] = [];
        if (who === 'onUncaughtError')
        {
            uninstall = onUncaughtError((error, { source, name }) => void heard.push(`${ (error as Error).message } ${ source } ${ name }`));
        }
        const [go, setGo] = createSignal(false);
        let read: () => unknown = () => undefined;
        const create = (dispose: () => void): void =>
        {
            const body = (): void =>
            {
                if (go())
                {
                    dispose();
                    onCleanup(() =>
                    {
                        throw new Error('late');
                    });
                }
            };
            if (kind === 'effect')
            {
                createEffect(body, { name: 'clock' });
            }
            else
            {
                read = createMemo(body, { name: 'clock' });
            }
        };
        createRoot((dispose) => who === 'its handler' ? catchError(() => create(dispose), (error) => void heard.push((error as Error).message)) : create(dispose));
        setGo(true);
        read();
        expect(heard).toEqual([]);
        await Promise.resolve();
        expect(heard).toEqual([who === 'its handler' ? 'late' : `late ${ kind } clock`]);
    });

    it('stays when the body only stopped its own effect', () =>
    {
        const log: string[] = [];
        const [ready, setReady] = createSignal(false);
        const dispose = createRoot((stopAll) =>
        {
            const stop = createEffect(() =>
            {
                if (!ready())
                {
                    return undefined;
                }
                stop();
                log.push('observing');
                return () => void log.push('disconnected');
            });
            return stopAll;
        });
        setReady(true);
        expect(log).toEqual(['observing']);
        dispose();
        expect(log).toEqual(['observing']);
    });

    it.each(Object.keys(owners).filter((owner) => !owner.startsWith('a page in') && !owner.startsWith('the not-found page in')).flatMap((owner) => [[owner, 'a later update'], [owner, 'a first render in a batch']]))('in %s, does not outlive it: %s', async (owner, when) =>
    {
        const [beat] = createSignal(0);
        const [open, setOpen] = createSignal(when !== 'a later update');
        const cleaned: string[] = [];
        const child = (): HTMLElement =>
        {
            onCleanup(() => void cleaned.push('before'));
            createEffect(() => void beat());
            render(() => h('form', {}, 'login'), root);
            createEffect(() => void beat());
            onCleanup(() => void cleaned.push('after'));
            return h('p', {}, () => `page ${ beat() }`);
        };
        const mount = (): void => render(() => h('main', {}, () => open() ? owners[owner]!(child) : null), root);
        if (when === 'a later update')
        {
            mount();
            setOpen(true);
        }
        else
        {
            batch(mount);
        }
        await settled();
        expect(cleaned.sort()).toEqual(['after', 'before']);
        expect(subscriberCount(beat)).toBe(0);
        expect(root.textContent).toBe('login');
    });
});
