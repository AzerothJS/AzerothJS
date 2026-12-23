// @vitest-environment happy-dom
//
// A cleanup that throws in <For>, <TransitionGroup>, <Portal>, <Transition>, a reactive hole or an
// <ErrorBoundary>: the content still leaves, what replaces it shows, every other cleanup runs once
// and the failure surfaces. Show, Switch and Dynamic are in throwing-branch-cleanup.spec.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    batch, catchError, createEffect, createMemo, createMemoryHistory, createRoot, createRouter, createSignal, destroyPortal, Dynamic, ErrorBoundary, For, h, hydrate, Match, onCleanup,
    onUncaughtError, Outlet, Portal, render, renderToString, Show, Switch, Routes, Transition, TransitionGroup, untrack
} from 'azerothjs';
import type { MountNode, Router } from 'azerothjs';
import { bindContent, bindHole, subscriberCount, tmpl } from 'azerothjs/internal';
import { createBoard, hostErrors, messages, settled, shown, type Board } from '../support/panels.ts';

const key = (name: string): string => name;
const nextFrame = (): Promise<void> => new Promise((resolve) => void requestAnimationFrame(() => resolve()));

let root: HTMLElement;
let board: Board;
let reported: unknown[];
let uninstall: () => void;

beforeEach(() =>
{
    root = document.body.appendChild(document.createElement('div'));
    board = createBoard();
    reported = [];
    uninstall = (): void => undefined;
});
afterEach(() =>
{
    uninstall();
    vi.restoreAllMocks();
    board.onLeave.clear();
    render(() => h('i', {}), root);
    root.remove();
});

/** Collects what no handler and no caller took. It also takes the errors effect bodies throw. */
function listen(): void
{
    uninstall = onUncaughtError((error) => void reported.push(error));
}

/** Mounts with render(), or adopts the same markup served by renderToString(). */
function mount(mode: string, app: () => HTMLElement): void
{
    if (mode === 'hydrate')
    {
        root.innerHTML = renderToString(app);
        board.cleaned();
        hydrate(app, root);
        return;
    }
    render(app, root);
}

type ListName = 'For' | 'TransitionGroup';

function list(owner: ListName, each: () => string[], row: (name: string) => HTMLElement = board.panel): MountNode
{
    return owner === 'For'
        ? For({ each, key, children: (item) => row(untrack(item)) })
        : TransitionGroup({ each, key, children: (item) => row(item) });
}

describe.each(['render', 'hydrate'])('a list after %s', (mode) =>
{
    it.each(['For', 'TransitionGroup'] as const)('%s takes a failing row out, ends the others that left once and keeps the rows that stay', (owner) =>
    {
        const [names, setNames] = createSignal(['a', 'b', 'c']);
        mount(mode, () => h('main', {}, list(owner, names)));
        const kept = root.querySelectorAll('.panel')[2];
        board.fail('a');

        expect(() => setNames(['c', 'd'])).toThrow('a');
        expect(shown(root)).toBe('c d');
        expect(root.querySelectorAll('.panel')[0]).toBe(kept);
        expect(board.cleaned()).toEqual(['a', 'b']);
        expect(board.live()).toBe(2);

        setNames(['d', 'c']);
        expect(shown(root)).toBe('d c');
        expect(root.querySelectorAll('.panel')[1]).toBe(kept);
        expect(board.cleaned()).toEqual([]);
    });
});

describe.each(['For', 'TransitionGroup'] as const)('%s', (owner) =>
{
    it('keeps a draft and its focus through an update in which another row fails', () =>
    {
        const [names, setNames] = createSignal(['a', 'b']);
        render(() => h('main', {}, list(owner, names, (name) => h('label', {}, board.panel(name), h('input', {})))), root);
        const input = root.querySelectorAll('input')[1]!;
        input.value = 'draft';
        input.focus();
        board.fail('a');
        expect(() => setNames(['b'])).toThrow('a');
        expect(root.querySelector('input')).toBe(input);
        expect(input.value).toBe('draft');
        expect(document.activeElement).toBe(input);
    });

    it('hands the first of several failures to the handler of the list and reports the others', async () =>
    {
        const [names, setNames] = createSignal(['a', 'b', 'c', 'd']);
        const handled: unknown[] = [];
        render(() => catchError(() => h('main', {}, list(owner, names)), (error) => void handled.push(error)) as HTMLElement, root);
        board.fail('a', 'b', 'c');
        setNames(['d']);
        expect(messages(handled)).toEqual(['a']);
        expect(shown(root)).toBe('d');
        await Promise.resolve();
        expect(messages(handled)).toEqual(['a', 'b', 'c']);
    });

    it.each(['disposed', 'branch closes'])('ends every row when the list goes away: %s', async (how) =>
    {
        listen();
        const [open, setOpen] = createSignal(true);
        const dispose = createRoot((stop) =>
        {
            root.append(h('main', {}, how === 'disposed' ? list(owner, () => ['a', 'b', 'c']) : Show({ when: open, children: () => list(owner, () => ['a', 'b', 'c']) })));
            return stop;
        });
        board.fail('a', 'b');
        expect(() => how === 'disposed' ? dispose() : setOpen(false)).toThrow('a');
        expect(board.cleaned()).toEqual(['a', 'b', 'c']);
        expect(board.live()).toBe(0);
        if (owner === 'TransitionGroup' || how === 'branch closes')
        {
            expect(shown(root)).toBe('');
        }
        await Promise.resolve();
        expect(messages(reported)).toEqual(['b']);
    });

    it('builds no row again when rows take themselves off the list as the whole list goes', () =>
    {
        const [names, setNames] = createSignal(['a', 'b', 'c']);
        const built: string[] = [];
        const row = (name: string): HTMLElement =>
        {
            built.push(name);
            board.onLeave.set(name, () => setNames((all) => all.filter((other) => other !== name)));
            return board.panel(name);
        };
        render(() => h('main', {}, list(owner, names, row)), root);
        render(() => h('i', {}, 'next'), root);
        expect(built).toEqual(['a', 'b', 'c']);
        expect(board.cleaned()).toEqual(['a', 'b', 'c']);
        expect(names()).toEqual([]);
    });

    it.each([false, true])('ends the rows it kept and built when a leaving row closes the page (and throws: %s)', async (fails) =>
    {
        listen();
        const [names, setNames] = createSignal(['a', 'b', 'c']);
        render(() => h('main', {}, list(owner, names)), root);
        board.onLeave.set('a', () => render(() => h('b', {}, 'login'), root));
        if (fails)
        {
            board.fail('a', 'c');
        }
        setNames(['c', 'd']);
        expect(root.textContent).toBe('login');
        expect(board.cleaned().sort()).toEqual(['a', 'b', 'c', 'd']);
        expect(board.live()).toBe(0);
        await Promise.resolve();
        expect(messages(reported)).toEqual(fails ? ['a', 'c'] : []);
    });

    it('reports a leaving row and an arriving one that is no element', async () =>
    {
        listen();
        const [names, setNames] = createSignal(['a', 'b']);
        render(() => h('main', {}, list(owner, names, (name) => name === 'none' ? null as unknown as HTMLElement : board.panel(name))), root);
        board.fail('a');
        setNames(['b', 'none']);
        await Promise.resolve();
        expect(messages(reported)[0]).toBe('a');
        expect(reported).toHaveLength(2);
        expect(reported[1]).toBeInstanceOf(TypeError);
        expect(shown(root)).toBe('b');
        render(() => h('i', {}), root);
        expect(board.live()).toBe(0);
    });
});

describe('what a cleanup sees of its content', () =>
{
    /** Logs whether a panel is in the page when its cleanup runs. */
    function watch(name: string, log: string[]): HTMLElement
    {
        const panel = board.panel(name);
        board.onLeave.set(name, () => void log.push(`${ name } ${ panel.isConnected ? 'in' : 'out' }`));
        return panel;
    }

    it.each([['For', 'in'], ['TransitionGroup', 'out']] as const)('a row that leaves %s is still %s', (owner, where) =>
    {
        const log: string[] = [];
        const [names, setNames] = createSignal(['a', 'b']);
        render(() => h('main', {}, list(owner, names, (name) => watch(name, log))), root);
        setNames(['b']);
        expect(log).toEqual([`a ${ where }`]);
    });

    it('what an ErrorBoundary closes is still in', () =>
    {
        const log: string[] = [];
        const [fails, setFails] = createSignal(false);
        render(() => h('main', {}, ErrorBoundary({
            children: () =>
            {
                createEffect(() =>
                {
                    if (fails())
                    {
                        throw new Error('child');
                    }
                });
                return watch('a', log);
            },
            fallback: () => board.panel('b')
        })), root);
        setFails(true);
        expect(log).toEqual(['a in']);
    });

    it('a delegated handler is gone with its row, also for a node the application puts back', () =>
    {
        const clicks: string[] = [];
        const [names, setNames] = createSignal(['a', 'b']);
        render(() => h('main', {}, list('For', names, (name) => h('button', { onClick: () => void clicks.push(name) }, name))), root);
        const [a, b] = root.querySelectorAll('button');
        setNames(['b']);
        root.append(a!);
        a!.click();
        b!.click();
        expect(clicks).toEqual(['b']);
    });
});

describe('For', () =>
{
    it('lets an ErrorBoundary show its fallback although a row that stayed fails too', () =>
    {
        const [names, setNames] = createSignal(['a', 'b', 'c']);
        render(() => h('main', {}, ErrorBoundary({
            children: () => h('section', {}, list('For', names)),
            fallback: (error) => h('b', {}, `failed: ${ (error as Error).message }`)
        })), root);
        board.fail('a', 'c');
        expect(() => setNames(['c'])).toThrow('c');
        expect(root.textContent).toBe('failed: a');
        expect(board.cleaned()).toEqual(['a', 'b', 'c']);
        expect(board.live()).toBe(0);
    });

    it('takes out a row its duplicate displaced, in the update after, although it fails', () =>
    {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const [names, setNames] = createSignal(['a', 'a', 'b']);
        let nth = 0;
        render(() => h('main', {}, list('For', names, (name) => board.panel(`${ name }${ ++nth }`))), root);
        expect(board.cleaned()).toEqual([]);
        board.fail('a1');
        expect(() => setNames(['a', 'b', 'c'])).toThrow('a1');
        expect(shown(root)).toBe('a2 b3 c4');
        expect(board.cleaned()).toEqual(['a1']);
        expect(board.live()).toBe(3);
    });

    it('ends a displaced row before the rows that leave with it', () =>
    {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        let nth = 0;
        const [names, setNames] = createSignal(['a', 'a', 'b']);
        render(() => h('main', {}, list('For', names, (name) => board.panel(`${ name }${ ++nth }`))), root);
        setNames(['a']);
        expect(board.cleaned()).toEqual(['a1', 'b3']);
    });

    it.each(['an update that displaces another row', 'disposal'])('ends each displaced row once, in the update after it: %s', (how) =>
    {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const [names, setNames] = createSignal(['a', 'a']);
        let nth = 0;
        const dispose = createRoot((stop) =>
        {
            root.append(h('main', {}, list('For', names, (name) => board.panel(`${ name }${ ++nth }`))));
            return stop;
        });
        if (how === 'disposal')
        {
            dispose();
            expect(board.cleaned().sort()).toEqual(['a1', 'a2']);
        }
        else
        {
            setNames(['a', 'b', 'b']);
            expect(board.cleaned()).toEqual(['a1']);
            expect(shown(root)).toBe('a2 b3 b4');
            dispose();
            expect(board.cleaned().sort()).toEqual(['a2', 'b3', 'b4']);
        }
        expect(board.live()).toBe(0);
    });

    it('passes a thrown undefined on', () =>
    {
        const [names, setNames] = createSignal(['a', 'b']);
        const caught: unknown[] = [];
        render(() => catchError(() => h('main', {}, list('For', names)), (error) => void caught.push(error)) as HTMLElement, root);
        board.onLeave.set('a', () =>
        {
            throw undefined;
        });
        setNames(['b']);
        expect(caught).toEqual([undefined]);
        expect(shown(root)).toBe('b');
    });

    it('ends the rows of a list a memo built again, although they take themselves off it', () =>
    {
        const [version, setVersion] = createSignal(0);
        const [names, setNames] = createSignal(['a', 'b']);
        createRoot((dispose) =>
        {
            const view = createMemo(() =>
            {
                version();
                return list('For', names, (name) =>
                {
                    board.onLeave.set(name, () => setNames((all) => all.filter((other) => other !== name)));
                    return board.panel(name);
                });
            });
            view();
            setVersion(1);
            view();
            expect(board.cleaned()).toEqual(['a', 'b']);
            expect(board.live()).toBe(0);
            dispose();
        });
    });
});

describe('TransitionGroup with a name', () =>
{
    it('removes both rows at the end of their leave, and the group still answers', async () =>
    {
        const [names, setNames] = createSignal(['a', 'b', 'c']);
        render(() => h('main', {}, TransitionGroup({ name: 'fade', each: names, key, children: (item) => board.panel(item) })), root);
        const [a, b] = root.querySelectorAll('.panel');
        setNames(['c']);
        await nextFrame();
        board.fail('a', 'b');
        // happy-dom throws a listener's error at the dispatcher. A browser reports it to window.
        expect(() => a!.dispatchEvent(new Event('transitionend'))).toThrow('a');
        expect(() => b!.dispatchEvent(new Event('transitionend'))).toThrow('b');
        expect(shown(root)).toBe('c');
        expect(board.cleaned()).toEqual(['a', 'b']);
        setNames(['c', 'd']);
        expect(shown(root)).toBe('c d');
    });

    it('ends rows in the middle of their leave when the group goes away', () =>
    {
        const [names, setNames] = createSignal(['a', 'b']);
        const dispose = createRoot((stop) =>
        {
            root.append(h('main', {}, TransitionGroup({ name: 'fade', each: names, key, children: (item) => board.panel(item) })));
            return stop;
        });
        setNames(['b']);
        board.fail('a');
        expect(dispose).toThrow('a');
        expect(shown(root)).toBe('');
        expect(board.cleaned()).toEqual(['a', 'b']);
        expect(board.live()).toBe(0);
    });
});

describe('Portal', () =>
{
    let target: HTMLElement;
    beforeEach(() =>
    {
        target = document.body.appendChild(document.createElement('aside'));
    });
    afterEach(() => target.remove());

    it('takes its content out when the owner goes, and a destroyPortal after that does nothing', () =>
    {
        let placeholder!: HTMLElement;
        const dispose = createRoot((stop) =>
        {
            placeholder = Portal({ target, children: () => board.panel('modal') });
            return stop;
        });
        board.fail('modal');
        expect(dispose).toThrow('modal');
        expect(shown(target)).toBe('');
        destroyPortal(placeholder);
        expect(board.cleaned()).toEqual(['modal']);
        expect(board.live()).toBe(0);
    });

    it('shows one copy when the branch around it opens again', () =>
    {
        const [open, setOpen] = createSignal(true);
        render(() => h('main', {}, Show({ when: open, children: () => Portal({ target, children: () => board.panel('modal') }) })), root);
        board.fail('modal');
        expect(() => setOpen(false)).toThrow('modal');
        expect(shown(target)).toBe('');
        board.onLeave.clear();
        setOpen(true);
        expect(shown(target)).toBe('modal');
    });

    it('ends every portal whose placeholder one DOM change removed', async () =>
    {
        // In one job: happy-dom holds an observer's callback weakly, so a collection in between could lose it.
        const heard = await hostErrors(() =>
        {
            const holder = root.appendChild(document.createElement('section'));
            holder.append(Portal({ target, children: () => board.panel('one') }), Portal({ target, children: () => board.panel('two') }));
            board.fail('one');
            holder.remove();
        });
        // The observer's callback has no caller, so its error goes to the host.
        expect(messages(heard)).toEqual(['one']);
        expect(shown(target)).toBe('');
        expect(board.cleaned()).toEqual(['one', 'two']);
        expect(board.live()).toBe(0);
    });

    it.each(['taken out of the target', 'moved inside the target'])('ends content the application has %s', (how) =>
    {
        const inner = target.appendChild(document.createElement('section'));
        const dispose = createRoot((stop) =>
        {
            Portal({ target, children: () => board.panel('modal') });
            return stop;
        });
        const content = target.querySelector('.panel')!;
        if (how === 'moved inside the target')
        {
            inner.append(content);
        }
        else
        {
            content.remove();
        }
        dispose();
        expect(board.cleaned()).toEqual(['modal']);
        expect(board.live()).toBe(0);
        expect(shown(target)).toBe('');
    });
});

describe('Transition', () =>
{
    it('without a name, shows its element again after a leave that failed', () =>
    {
        const [open, setOpen] = createSignal(true);
        render(() => h('main', {}, Transition({ when: open, children: () => board.panel('sheet') })), root);
        board.fail('sheet');
        expect(() => setOpen(false)).toThrow('sheet');
        expect(shown(root)).toBe('');
        board.onLeave.clear();
        setOpen(true);
        expect(shown(root)).toBe('sheet');
        expect(board.live()).toBe(1);
    });

    it('with a name, is ready for the next show when the end of a leave fails', async () =>
    {
        const [open, setOpen] = createSignal(true);
        render(() => h('main', {}, Transition({ name: 'fade', when: open, children: () => board.panel('sheet') })), root);
        setOpen(false);
        await nextFrame();
        board.fail('sheet');
        expect(() => root.querySelector('.panel')!.dispatchEvent(new Event('transitionend'))).toThrow('sheet');
        expect(shown(root)).toBe('');
        board.onLeave.clear();
        setOpen(true);
        expect(shown(root)).toBe('sheet');
        expect(board.live()).toBe(1);
    });

    it('with a name, shows a new element when the old one asks for it as it ends', async () =>
    {
        const [open, setOpen] = createSignal(true);
        let nth = 0;
        render(() => h('main', {}, Transition({ name: 'fade', when: open, children: () => board.panel(`sheet ${ ++nth }`) })), root);
        board.onLeave.set('sheet 1', () => setOpen(true));
        setOpen(false);
        await nextFrame();
        root.querySelector('.panel')!.dispatchEvent(new Event('transitionend'));
        expect(shown(root)).toBe('sheet 2');
        expect(board.live()).toBe(1);
    });

    it('takes its element out when the page goes, and throws what that throws', () =>
    {
        const dispose = createRoot((stop) =>
        {
            root.append(h('main', {}, Transition({ when: true, children: () => board.panel('sheet') })));
            return stop;
        });
        board.fail('sheet');
        expect(dispose).toThrow('sheet');
        expect(shown(root)).toBe('');
        expect(board.cleaned()).toEqual(['sheet']);
        expect(board.live()).toBe(0);
    });

    it('builds nothing again when its element writes the condition as the page goes', () =>
    {
        const [selected, setSelected] = createSignal(1);
        let nth = 0;
        render(() => h('main', {}, Transition({ when: selected as unknown as () => boolean, children: () =>
        {
            const name = `item ${ ++nth }`;
            board.onLeave.set(name, () => setSelected((now) => now + 1));
            return board.panel(name);
        } })), root);
        render(() => h('i', {}, 'next'), root);
        expect(nth).toBe(1);
        expect(board.live()).toBe(0);
        expect(root.textContent).toBe('next');
    });
});

type Way = 'h() child' | 'template hole' | 'only child' | 'compiled only child';

/** A section with one reactive value, as h() builds it and as compiled markup does. */
function hole(way: Way, value: () => unknown): HTMLElement
{
    if (way === 'template hole')
    {
        const section = tmpl('<section>before<!--[--><!--]-->after</section>')() as HTMLElement;
        bindHole(section.childNodes[1] as ChildNode, value as () => HTMLElement);
        return section;
    }
    if (way === 'compiled only child')
    {
        const section = tmpl('<section></section>')() as HTMLElement;
        bindContent(section, value as () => HTMLElement);
        return section;
    }
    return way === 'only child' ? h('section', {}, value as () => HTMLElement) : h('section', {}, 'before', value as () => HTMLElement, 'after');
}

describe.each(['h() child', 'template hole', 'only child', 'compiled only child'] as const)('a reactive value, %s', (way) =>
{
    const around = (inner: string): string => way.endsWith('only child') ? inner : `before${ inner }after`;

    it.each(['element', 'array', 'text', 'nothing'])('is replaced by its next value although it fails as it goes: %s', (what) =>
    {
        const [side, setSide] = createSignal(true);
        const next = (): unknown => what === 'element' ? board.panel('new') : what === 'array' ? [board.panel('new'), 'er'] : what === 'text' ? 'new' : null;
        render(() => h('main', {}, hole(way, () => side() ? board.panel('old') : next())), root);
        board.fail('old');
        expect(() => setSide(false)).toThrow('old');
        expect(root.textContent).toBe(around(what === 'array' ? 'newer' : what === 'nothing' ? '' : 'new'));
        expect(board.cleaned()).toEqual(['old']);
        expect(board.live()).toBe(what === 'element' || what === 'array' ? 1 : 0);
        setSide(true);
        expect(root.textContent).toBe(around('old'));
    });

    it('replaces an array whose member fails', () =>
    {
        const [side, setSide] = createSignal(true);
        render(() => h('main', {}, hole(way, () => side() ? [board.panel('a'), board.panel('b')] : board.panel('c'))), root);
        board.fail('b');
        expect(() => setSide(false)).toThrow('b');
        expect(shown(root)).toBe('c');
        expect(board.cleaned()).toEqual(['b', 'a']);
        expect(board.live()).toBe(1);
    });

    it.each(['text', 'nothing'])('keeps nothing alive for a value that is %s', (what) =>
    {
        const [turn, setTurn] = createSignal(0);
        const [beat] = createSignal(0);
        render(() => h('main', {}, hole(way, () =>
        {
            const now = turn();
            createEffect(() => void beat());
            return what === 'text' ? String(now) : null;
        })), root);
        setTurn(1);
        setTurn(2);
        expect(root.textContent).toBe(around(what === 'text' ? '2' : ''));
        expect(subscriberCount(beat)).toBe(0);
    });

    it('writes the next text although the cleanup of the last one fails', () =>
    {
        const [count, setCount] = createSignal(0);
        let armed = false;
        render(() => h('main', {}, hole(way, () =>
        {
            // Text owns nothing, so this runs as soon as the text is in.
            onCleanup(() =>
            {
                if (armed)
                {
                    armed = false;
                    throw new Error('text');
                }
            });
            return String(count());
        })), root);
        armed = true;
        expect(() => setCount(1)).toThrow('text');
        expect(root.textContent).toBe(around('1'));
    });

    it('keeps an element the expression answers again', () =>
    {
        const [turn, setTurn] = createSignal(0);
        const input = h('input', {}) as HTMLInputElement;
        render(() => h('main', {}, hole(way, () =>
        {
            const now = turn();
            onCleanup(() =>
            {
                if (now === 0)
                {
                    throw new Error('zero');
                }
            });
            return input;
        })), root);
        input.value = 'draft';
        expect(() => setTurn(1)).toThrow('zero');
        expect(root.querySelectorAll('input')).toHaveLength(1);
        expect(root.querySelector('input')).toBe(input);
        expect(input.value).toBe('draft');
    });

    it('undoes half a value, and the write throws what failed first', async () =>
    {
        listen();
        const [side, setSide] = createSignal(true);
        const [beat] = createSignal(0);
        const heard: unknown[] = [];
        render(() => h('main', {}, catchError(() => hole(way, () =>
        {
            if (side())
            {
                return board.panel('old');
            }
            createEffect(() => void beat());
            onCleanup(() =>
            {
                throw new Error('half');
            });
            throw new Error('build');
        }), (error) => void heard.push(error)) as HTMLElement), root);
        board.fail('old');
        expect(() => setSide(false)).toThrow('old');
        expect(messages(heard)).toEqual(['build']);
        expect(subscriberCount(beat)).toBe(0);
        await Promise.resolve();
        expect(messages(heard)).toEqual(['build', 'half']);
        expect(reported).toEqual([]);
    });

    it('settles on the value it wrote itself in the run after a failure', () =>
    {
        const [count, setCount] = createSignal(0);
        render(() => h('main', {}, hole(way, () =>
        {
            const now = count();
            if (now === 1)
            {
                setCount(2);
            }
            onCleanup(() =>
            {
                if (now === 0)
                {
                    throw new Error('zero');
                }
            });
            return h('b', {}, String(now));
        })), root);
        expect(() => setCount(1)).toThrow('zero');
        expect(root.querySelector('b')!.textContent).toBe('2');
        expect(root.querySelectorAll('b')).toHaveLength(1);
    });
});

it('a hydrated hole is replaced by its next value although the adopted one fails', () =>
{
    const [side, setSide] = createSignal(true);
    mount('hydrate', () => h('main', {}, () => side() ? board.panel('old') : board.panel('new')));
    board.fail('old');
    expect(() => setSide(false)).toThrow('old');
    expect(shown(root)).toBe('new');
    expect(board.live()).toBe(1);
});

describe.each(['Show', 'Match', 'Dynamic'] as const)('a batch that changes what a %s shows and closes it', (owner) =>
{
    /** What `content` builds while `open` answers something, and a login page after that. */
    function page(open: () => unknown, content: () => MountNode): HTMLElement
    {
        const login = (): HTMLElement => board.panel('login');
        // A child of <Show> that takes the value keeps its branch while there is one.
        return h('main', {}, owner === 'Show' ? Show({ when: open, children: (_value) => content(), fallback: login })
            : owner === 'Match' ? Switch({ fallback: login, children: [Match({ when: open, children: content })] })
                : Dynamic({ component: () => open() === null ? login : content }));
    }

    it.each(['render', 'hydrate'].flatMap((mode) => ['that lost what its cleanup reads', 'whose cleanup always fails'].map((what) => [mode, what])))('shows the other side without a word after %s, for a value %s', (mode, what) =>
    {
        const [user, setUser] = createSignal<{ id: number } | null>({ id: 1 });
        const [tab, setTab] = createSignal('posts');
        for (const name of ['posts', 'photos'])
        {
            board.onLeave.set(name, () => void user()!.id);
        }
        mount(mode, () => page(user, () => h('section', {}, () => board.panel(tab()))));
        expect(shown(root)).toBe('posts');
        if (what === 'whose cleanup always fails')
        {
            board.fail('posts', 'photos');
        }
        batch(() =>
        {
            setTab('photos');
            setUser(null);
        });
        expect(shown(root)).toBe('login');
        expect(board.cleaned()).toEqual(['posts']);
        expect(board.live()).toBe(1);
    });

    it.each(['For', 'TransitionGroup'] as const)('shows the other side, and throws what a row of a %s throws that came in the same batch', (rows) =>
    {
        const [open, setOpen] = createSignal<boolean | null>(true);
        const [names, setNames] = createSignal(['a']);
        mount('render', () => page(open, () => h('section', {}, list(rows, names))));
        board.fail('b');
        expect(() => batch(() =>
        {
            setNames(['b']);
            setOpen(null);
        })).toThrow('b');
        expect(shown(root)).toBe('login');
        expect(board.cleaned()).toEqual(['a', 'b']);
        expect(board.live()).toBe(1);
    });

    it('shows the next value where the branch above it stays', () =>
    {
        const [count, setCount] = createSignal(1);
        const [tab, setTab] = createSignal('posts');
        mount('render', () => page(() => count() > 0 ? true : null, () => h('section', {}, () => board.panel(tab()))));
        board.fail('posts');
        expect(() => batch(() =>
        {
            setTab('photos');
            setCount(2);
        })).toThrow('posts');
        expect(shown(root)).toBe('photos');
        expect(board.live()).toBe(1);
    });

    it('shows the fallback of a boundary that it builds under one that is still due, though the failed child fails again as it goes', () =>
    {
        const [count, setCount] = createSignal(1);
        const [open, setOpen] = createSignal(false);
        const child = (): HTMLElement =>
        {
            board.panel('child');
            throw new Error('setup');
        };
        mount('render', () => page(() => count() > 0 ? true : null, () => h('section', {}, Show({
            when: open,
            children: () => ErrorBoundary({ children: child, fallback: (error) => board.panel(`failed: ${ (error as Error).message }`) })
        }))));
        board.fail('child');
        expect(() => batch(() =>
        {
            setOpen(true);
            setCount(2);
        })).toThrow('child');
        expect(shown(root)).toBe('failed: setup');
        expect(board.live()).toBe(1);
    });
});

describe.each(['Dynamic', 'Portal', 'Transition', 'For', 'TransitionGroup'] as const)('content of a %s that fails while it is built', (owner) =>
{
    it('is undone, and the write throws why', () =>
    {
        const [open, setOpen] = createSignal(false);
        const half = (): HTMLElement =>
        {
            board.panel('half');
            throw new Error('build');
        };
        const content = (): MountNode => owner === 'Dynamic' ? Dynamic({ component: () => half })
            : owner === 'Portal' ? Portal({ children: half })
                : owner === 'Transition' ? Transition({ when: true, children: half })
                    : list(owner, () => ['a'], half);
        mount('render', () => h('main', {}, Show({ when: open, children: () => h('section', {}, content()) })));
        expect(() => setOpen(true)).toThrow('build');
        expect(board.cleaned()).toEqual(['half']);
        expect(board.live()).toBe(0);
    });
});

describe('what goes away with a page', () =>
{
    it.each(['For', 'TransitionGroup', 'Transition'] as const)('ends before what the expression of its %s owns', (owner) =>
    {
        const order: string[] = [];
        const owns = <T>(value: T): T =>
        {
            onCleanup(() => void order.push('the expression'));
            return value;
        };
        for (const name of ['a', 'b'])
        {
            board.onLeave.set(name, () => void order.push(name));
        }
        mount('render', () => h('main', {}, owner === 'Transition'
            ? Transition({ when: () => owns(true), children: () => board.panel('a') })
            : list(owner, () => owns(['a', 'b']))));
        render(() => h('i', {}), root);
        expect(order).toEqual(owner === 'Transition' ? ['a', 'the expression'] : ['a', 'b', 'the expression']);
    });
});

describe.each(['h() child', 'template hole', 'only child', 'compiled only child'] as const)('a value that fails as it goes, %s', (way) =>
{
    it('is heard although building the next one mounts over the page', () =>
    {
        const [side, setSide] = createSignal(true);
        const next = (): HTMLElement =>
        {
            render(() => board.panel('login'), root);
            return board.panel('next');
        };
        render(() => h('main', {}, hole(way, () => side() ? board.panel('old') : next())), root);
        board.fail('old');
        expect(() => setSide(false)).toThrow('old');
        expect(shown(root)).toBe('login');
        expect(board.live()).toBe(1);
    });
});

describe('two failures of one hole', () =>
{
    it('throws the cleanup and hands the host what onUncaughtError throws on', async () =>
    {
        uninstall = onUncaughtError((error) =>
        {
            reported.push(error);
            throw error;
        });
        const [side, setSide] = createSignal(true);
        render(() => h('main', {}, () =>
        {
            if (side())
            {
                return board.panel('old');
            }
            throw new Error('build');
        }), root);
        board.fail('old');
        const heard = await hostErrors(() => expect(() => setSide(false)).toThrow('old'));
        expect(messages(reported)).toEqual(['build']);
        expect(messages(heard)).toEqual(['build']);
    });
});

describe.each(['h() child', 'template hole', 'Show'] as const)('a conditional outlet, %s', (way) =>
{
    it('lets go of a page that fails, and can show the outlet again', async () =>
    {
        const [open, setOpen] = createSignal(true);
        const closed = (): HTMLElement => board.panel('closed');
        const layout = (props: { children?: MountNode | undefined }): MountNode => way === 'Show'
            ? h('section', {}, Show({ when: open, children: () => Outlet({ children: props.children }), fallback: closed }))
            : hole(way, () => open() ? props.children : closed());
        let router!: Router;
        render(() =>
        {
            router = createRouter({
                history: createMemoryHistory('/a/x'),
                routes: [{ path: '/a', component: layout, children: [{ path: 'x', component: () => board.panel('x') }, { path: 'y', component: () => board.panel('y') }] }]
            });
            return h('main', {}, Routes({ router }));
        }, root);
        await settled();
        expect(shown(root)).toBe('x');
        board.fail('x');
        expect(() => setOpen(false)).toThrow('x');
        expect(shown(root)).toBe('closed');
        board.onLeave.clear();
        setOpen(true);
        expect(shown(root)).toBe('x');
        await router.navigate('/a/y');
        expect(shown(root)).toBe('y');
        expect(board.live()).toBe(1);
    });
});

describe.each(['h() child', 'template hole'] as const)('an outlet and the value after it that both fail, %s', (way) =>
{
    it('are heard in that order', async () =>
    {
        const [open, setOpen] = createSignal(true);
        // It fails as the hole makes text of it.
        const broken = { toString: (): string =>
        {
            throw new Error('build');
        } };
        const layout = (props: { children?: MountNode | undefined }): MountNode => hole(way, () => open() ? props.children : broken);
        render(() => h('main', {}, Routes({ router: createRouter({ history: createMemoryHistory('/a/x'), routes: [{ path: '/a', component: layout, children: [{ path: 'x', component: () => board.panel('x') }] }] }) })), root);
        await settled();
        listen();
        board.fail('x');
        setOpen(false);
        await settled();
        expect(messages(reported)).toEqual(['x', 'build']);
        expect(board.live()).toBe(0);
    });
});

describe.each(['h() child', 'template hole'] as const)('an expression that answers the same outlet again, %s', (way) =>
{
    it('keeps the page, and ends what the last run made', async () =>
    {
        const [turn, setTurn] = createSignal(0);
        const ended: number[] = [];
        const layout = (props: { children?: MountNode | undefined }): MountNode => hole(way, () =>
        {
            const now = turn();
            onCleanup(() => void ended.push(now));
            return props.children;
        });
        render(() => h('main', {}, Routes({ router: createRouter({ history: createMemoryHistory('/a/x'), routes: [{ path: '/a', component: layout, children: [{ path: 'x', component: () => board.panel('x') }] }] }) })), root);
        await settled();
        const page = root.querySelector('.panel');
        setTurn(1);
        setTurn(2);
        expect(ended).toEqual([0, 1, 2]);
        expect(root.querySelector('.panel')).toBe(page);
        expect(board.cleaned()).toEqual([]);
    });
});

describe('ErrorBoundary', () =>
{
    const failing = (): HTMLElement =>
    {
        onCleanup(() =>
        {
            throw new Error('cleanup');
        });
        throw new Error('setup');
    };

    it.each(['render', 'hydrate'])('shows its fallback for a child that fails in its setup and again as it is undone, on %s', async (mode) =>
    {
        listen();
        const handled: unknown[] = [];
        const app = (): HTMLElement => h('main', {}, board.panel('page'), ErrorBoundary({ children: failing, fallback: (error) => board.panel(`fallback ${ (error as Error).message }`) }));
        mount(mode, () => mode === 'render' ? catchError(app, (error) => void handled.push(error)) as HTMLElement : app());
        expect(shown(root)).toBe('page fallback setup');
        expect(board.live()).toBe(2);
        await Promise.resolve();
        // The scope around the boundary hears of the cleanup.
        expect(messages(mode === 'render' ? handled : reported)).toEqual(['cleanup']);
    });

    it('shows its next side on reset although the fallback fails as it goes', () =>
    {
        let tries = 0;
        let reset!: () => void;
        render(() => h('main', {}, ErrorBoundary({
            children: () =>
            {
                if (++tries < 3)
                {
                    throw new Error(`try ${ tries }`);
                }
                return board.panel('child');
            },
            fallback: (error, retry) =>
            {
                reset = retry;
                return board.panel((error as Error).message);
            }
        })), root);
        expect(shown(root)).toBe('try 1');
        board.fail('try 1');
        expect(reset).toThrow('try 1');
        expect(shown(root)).toBe('try 2');
        reset();
        expect(shown(root)).toBe('child');
        expect(board.live()).toBe(1);
    });

    it('ends on the last of several errors, as it does for several failing effects', async () =>
    {
        const [names, setNames] = createSignal(['a', 'b', 'c']);
        render(() => h('main', {}, ErrorBoundary({
            children: () => h('ul', {}, list('For', names)),
            fallback: (error) => h('b', {}, (error as Error).message)
        })), root);
        board.fail('a', 'b');
        setNames(['c']);
        expect(root.textContent).toBe('a');
        await Promise.resolve();
        expect(root.textContent).toBe('b');
    });

    it.each(['children', 'fallback'])('leaves nothing in the page when it is disposed and a cleanup adds to its %s', (side) =>
    {
        const [names, setNames] = createSignal(['a', 'b']);
        const content = (): MountNode => [
            (() => names().map((name) => board.panel(name))) as unknown as HTMLElement,
            (() =>
            {
                onCleanup(() => setNames((all) => [...all, 'late']));
                return h('i', {}, 'tail');
            }) as unknown as HTMLElement
        ];
        const dispose = createRoot((stop) =>
        {
            root.append(h('main', {}, ErrorBoundary({
                children: side === 'children' ? content : (): never =>
                {
                    throw new Error('child');
                },
                fallback: content
            })));
            return stop;
        });
        expect(root.textContent).toBe('abtail');
        dispose();
        expect(root.textContent).toBe('');
        expect(board.live()).toBe(0);
    });
});

/** One mount that shows `a`, and the write that swaps it for `b`. */
const swaps: Record<string, () => { view: () => MountNode; swap: () => void }> = {
    'a hole': () => flip((side) => (() => side() ? board.panel('a') : board.panel('b')) as unknown as MountNode),
    'Show': () => flip((side) => Show({ when: side, children: () => board.panel('a'), fallback: () => board.panel('b') })),
    'Switch': () => flip((side) => Switch({ children: [Match({ when: side, children: () => board.panel('a') }), Match({ when: () => !side(), children: () => board.panel('b') })] })),
    'Dynamic': () => flip((side) => Dynamic({ component: () => side() ? () => board.panel('a') : () => board.panel('b') })),
    'ErrorBoundary': () => flip((side) => ErrorBoundary({
        children: () =>
        {
            createEffect(() =>
            {
                if (!side())
                {
                    throw new Error('child');
                }
            });
            return board.panel('a');
        },
        fallback: () => board.panel('b')
    }))
};

function flip(view: (side: () => boolean) => MountNode): { view: () => MountNode; swap: () => void }
{
    const [side, setSide] = createSignal(true);
    return { view: () => view(side), swap: () => setSide(false) };
}

describe.each(Object.keys(swaps))('an outgoing side that closes the page, %s', (owner) =>
{
    it.each([false, true])('has nothing built after it (and throws: %s)', (fails) =>
    {
        const { view, swap } = swaps[owner]!();
        let dispose!: () => void;
        createRoot((stop) =>
        {
            dispose = stop;
            root.append(h('main', {}, view()));
        });
        const built: string[] = [];
        const panel = board.panel;
        board.panel = (name): HTMLElement =>
        {
            built.push(name);
            return panel(name);
        };
        board.onLeave.set('a', dispose);
        if (fails)
        {
            board.fail('a');
            expect(swap).toThrow('a');
        }
        else
        {
            swap();
        }
        expect(built).toEqual([]);
        expect(board.live()).toBe(0);
    });
});
