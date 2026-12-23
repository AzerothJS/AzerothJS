// @vitest-environment happy-dom
//
// Hydration leaves an attribute that holds its text already alone, because writing it again makes a frame or a sound load
// again. It still writes what differs, and it writes everything on an element that something waits for, on a custom element,
// and on a frame of a page the person came back to. What loads and what is heard, only a browser shows.
import { describe, it, expect, vi } from 'vitest';
import { createRef, createSignal, h, hydrate, renderToString, unsafeTag } from 'azerothjs';

/** The attributes hydration writes over the served markup of `app`, after `touch` had its way with it. */
function writes(app: () => HTMLElement, touch?: (el: Element) => void): string[]
{
    const host = document.createElement('div');
    host.innerHTML = renderToString(app);
    const el = host.firstElementChild as Element;
    touch?.(el);
    const seen = watch(el);
    hydrate(app, host);
    return seen;
}

/** The attributes written or taken from an element from now on. */
function watch(el: Element): string[]
{
    const seen: string[] = [];
    const set = el.setAttribute.bind(el);
    const remove = el.removeAttribute.bind(el);
    el.setAttribute = (name: string, value: string): void =>
    {
        seen.push(`${ name }=${ value }`);
        set(name, value);
    };
    el.removeAttribute = (name: string): void =>
    {
        if (el.hasAttribute(name))
        {
            seen.push(`-${ name }`);
        }
        remove(name);
    };
    return seen;
}

const FRAME = { src: '/embed', class: 'frame', title: (): string => 'Map', 'data-n': 3, draggable: false, hidden: false };
const noop = (): void => undefined;

describe('hydration and the attributes the server wrote', () =>
{
    it('writes none that holds its text already, given or bound', () =>
    {
        expect(writes(() => h('iframe', FRAME))).toEqual([]);
        expect(writes(() => h('a', { href: '/x', 'aria-current': true, contentEditable: false }))).toEqual([]);
    });

    it('writes the one that changed, and takes away the one that is not wanted', () =>
    {
        expect(writes(() => h('iframe', FRAME), (el) =>
        {
            el.setAttribute('title', 'other');
            el.setAttribute('hidden', '');
        })).toEqual(['title=Map', '-hidden']);
    });

    it('writes them all again where something waits for the element to tell of itself', () =>
    {
        const all = ['src=/embed', 'class=frame', 'title=Map', 'data-n=3', 'draggable=false'];
        expect(writes(() => h('iframe', { ...FRAME, onLoad: noop }))).toEqual(all);
        expect(writes(() => h('iframe', { ...FRAME, onMouseEnter: noop }))).toEqual(all);
        expect(writes(() => h('iframe', { ...FRAME, ref: createRef<HTMLElement>() }))).toEqual(all);
        expect(writes(() => h('iframe', { ...FRAME, ref: noop }))).toEqual(all);
    });

    it('counts no handler that hears the event at the document, and none that was not given', () =>
    {
        expect(writes(() => h('iframe', { ...FRAME, onClick: noop }))).toEqual([]);
        for (const none of [undefined, null, false])
        {
            expect(writes(() => h('iframe', { ...FRAME, onLoad: none, ref: none }))).toEqual([]);
        }
    });

    it('takes a handler or a ref behind a getter for given, and runs the getter once', () =>
    {
        let ran = 0;
        const seen = writes(() => h('iframe', {
            src: '/embed',
            get onLoad(): undefined
            {
                ran += 1;
                return undefined;
            },
            get ref(): undefined
            {
                ran += 1;
                return undefined;
            }
        }));
        expect(seen).toEqual(['src=/embed']);
        // Once for each of the two on the server, and once at hydration.
        expect(ran).toBe(4);
    });

    it('writes a custom element, whose attribute need not be its state', () =>
    {
        expect(writes(() => h('x-tabs', { active: 'a' }))).toEqual(['active=a']);
    });

    it('writes a frame of a page reached by back or forward, where the browser shows the document of then', () =>
    {
        const reached = (type: string): void =>
        {
            vi.spyOn(performance, 'getEntriesByType').mockImplementation(kind => (kind === 'navigation' ? [{ type } as unknown as PerformanceEntry] : []));
        };
        reached('back_forward');
        expect(writes(() => h('iframe', FRAME))).toContain('src=/embed');
        expect(writes(() => h(unsafeTag('object') as string, { data: '/embed' }))).toEqual(['data=/embed']);
        expect(writes(() => h(unsafeTag('embed') as string, { src: '/embed' }))).toEqual(['src=/embed']);
        expect(writes(() => h('img', { src: '/a.png', alt: '' }))).toEqual([]);
        reached('reload');
        expect(writes(() => h('iframe', FRAME))).toEqual([]);
    });

    it('looks only while it adopts: an update writes as after a client render', () =>
    {
        const [tick, setTick] = createSignal(0);
        const app = (): HTMLElement => h('p', { title: () => (tick() < 2 ? 'same' : 'other') });
        const host = document.createElement('div');
        host.innerHTML = renderToString(app);
        const seen = watch(host.firstElementChild as Element);
        hydrate(app, host);
        expect(seen).toEqual([]);
        setTick(1);
        setTick(2);
        expect(seen).toEqual(['title=same', 'title=other']);
    });

    it('gives a control its state, whatever was typed before', () =>
    {
        const host = document.createElement('div');
        const app = (): HTMLElement => h('input', { value: 'state', type: 'text' });
        host.innerHTML = renderToString(app);
        const input = host.firstElementChild as HTMLInputElement;
        input.value = 'typed';
        hydrate(app, host);
        expect(input.value).toBe('state');
    });
});
