// @vitest-environment happy-dom
//
// An element that a component keeps leaves the page and comes back. Its handlers run until that component is gone.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    createMemo, createMemoryHistory, createRoot, createRouter, createSignal, destroyComponent, For, getOwner, h, Outlet, render, Routes
} from 'azerothjs';
import type { MountNode, Owner } from 'azerothjs';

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

let calls = 0;
const button = (): HTMLElement => h('button', { onClick: () => calls++ }, 'go');

/** Clicks `el` on the page and answers how often its handler ran. */
function click(el: HTMLElement): number
{
    calls = 0;
    if (!el.isConnected)
    {
        document.body.append(el);
    }
    el.click();
    return calls;
}

describe('the handlers of an element that is kept', () =>
{
    const [on, setOn] = createSignal(true);
    let kept: HTMLElement;
    let owner: Owner | null;

    const page = (): HTMLElement =>
    {
        owner = getOwner();
        kept = h('p', {}, button());
        return h('main', {}, () => (on() ? kept : null));
    };
    const inner = (): HTMLElement => kept.firstChild as HTMLElement;

    beforeEach(() => setOn(true));

    it('are nothing the component has to remember, so what it made and dropped can go', () =>
    {
        const [list, setList] = createSignal([1, 2, 3]);
        render(() =>
        {
            owner = getOwner();
            const rows = createMemo(() => list().map(() => button()));
            return h('main', {}, () => rows());
        }, root);
        const duties = owner!.disposers.length;
        setList([]);
        setList([4]);
        expect(owner!.disposers.length).toBe(duties);
    });

    it('are gone with the row of a For that made them', () =>
    {
        const [list, setList] = createSignal([1, 2]);
        render(() => h('main', {}, For({ each: list, key: (i) => i, children: () => button() })), root);
        const [first, second] = Array.from(root.querySelectorAll('button'));
        setList([2]);
        expect([click(first!), click(second!)]).toEqual([0, 1]);
    });

    it('run whenever it is on the page', () =>
    {
        render(page, root);
        for (let i = 0; i < 3; i++)
        {
            expect(click(inner())).toBe(1);
            setOn(false);
            setOn(true);
        }
    });

    it.each([['on the page', true], ['off the page', false]])('are gone with the component that made it, %s at the time', (_where, last) =>
    {
        render(page, root);
        setOn(false);
        setOn(last);
        render(() => h('i', {}), root);
        expect(click(inner())).toBe(0);
    });

    it.each([['before it ever left', 0], ['after it left once', 1], ['after it left twice', 2]])('are gone with destroyComponent, %s', (_when, times) =>
    {
        render(page, root);
        for (let i = 0; i < times; i++)
        {
            setOn(false);
            setOn(true);
        }
        destroyComponent(kept);
        expect(click(inner())).toBe(0);
    });

    it('stay with one that render() takes out of a container, while its component goes on', () =>
    {
        const other = document.body.appendChild(document.createElement('div'));
        render(page, root);
        setOn(false);
        other.append(kept);
        render(() => h('i', {}), other);
        setOn(true);
        expect(click(inner())).toBe(1);
    });

    it.each([['no component', (make: () => HTMLElement): HTMLElement => make()], ['a root that goes on', (make: () => HTMLElement): HTMLElement => createRoot(make)]])('stay with an element that %s made', (_who, by) =>
    {
        const loose = by(button);
        render(() => h('main', {}, () => (on() ? loose : null)), root);
        for (let i = 0; i < 2; i++)
        {
            expect(click(loose)).toBe(1);
            setOn(false);
            setOn(true);
        }
        destroyComponent(loose);
        expect(click(loose)).toBe(0);
    });

    it('run in the page below a layout whose hole takes turns between it and text', () =>
    {
        const layout = (props: { children?: MountNode | undefined }): MountNode =>
        {
            const slot = Outlet({ children: props.children });
            return h('main', {}, () => (on() ? 'text' : slot), h('hr', {}));
        };
        const router = createRouter({
            history: createMemoryHistory('/a'), routes: [{ path: '/', component: layout, children: [{ path: 'a', component: button }] }]
        });
        render(() => Routes({ router }), root);
        for (let i = 0; i < 2; i++)
        {
            expect(shown()).toBe('<main>text<hr></main>');
            setOn(false);
            expect(shown()).toBe('<main><button>go</button><hr></main>');
            expect(click(root.querySelector('button')!)).toBe(1);
            setOn(true);
        }
    });

    it('run beside a route that takes turns with it', async () =>
    {
        const layout = (props: { children?: MountNode | undefined }): MountNode =>
        {
            kept = h('p', {}, button());
            const slot = Outlet({ children: props.children });
            return h('main', {}, () => (on() ? kept : slot));
        };
        const router = createRouter({
            history: createMemoryHistory('/a'), routes: [{ path: '/', component: layout, children: [{ path: 'a', component: () => h('b', {}, 'a') }] }]
        });
        render(() => Routes({ router }), root);
        for (let i = 0; i < 2; i++)
        {
            expect(shown()).toBe('<main><p><button>go</button></p></main>');
            expect(click(inner())).toBe(1);
            setOn(false);
            expect(shown()).toBe('<main><b>a</b></main>');
            setOn(true);
        }
    });
});
