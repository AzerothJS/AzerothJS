// @vitest-environment happy-dom
//
// A place on the page that is taken over first, and changed by a component after it, in its setup: the page is still
// being taken over when the place shows its next value, which is new and has nothing to adopt.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSignal, Dynamic, ErrorBoundary, For, h, hydrate, onRootDispose, render, renderToString, Show, Switch, Transition } from 'azerothjs';
import type { Child, MatchCase } from 'azerothjs';

const guest = (): HTMLElement => h('i', {}, 'guest');
const named = (user: () => string) => (): HTMLElement => h('b', {}, () => user());

const PLACES: Array<[string, (user: () => string) => unknown, string]> = [
    ['a hole with text', (user) => () => user() || 'guest', 'ann'],
    ['a hole with an element', (user) => () => (user() === '' ? guest() : h('b', {}, user())), '<b>ann</b>'],
    ['a hole with a list', (user) => () => [h('b', {}, user()), 'x'], '<b>ann</b>x'],
    ['a hole with a component of several roots', (user) => () => (user() === '' ? guest() : [h('b', {}, user()), () => user()]), '<b>ann</b>ann'],
    ['a Show', (user) => Show({ when: () => user() !== '', children: named(user), fallback: guest }), '<b>ann</b>'],
    ['a Switch', (user) => Switch({ children: { when: () => user() !== '', render: named(user) } as unknown as MatchCase, fallback: guest }), '<b>ann</b>'],
    ['a Dynamic', (user) => Dynamic({ component: () => (user() === '' ? guest : named(user)) }), '<b>ann</b>'],
    ['a For', (user) => For({ each: () => (user() === '' ? ['guest'] : [user(), 'bob']), key: (name) => name, children: (name) => h('li', {}, name) }), '<li>ann</li><li>bob</li>'],
    ['a Transition', (user) => Transition({ when: () => user() !== '', children: named(user) }), '<b>ann</b>'],
    ['an ErrorBoundary', (user) => ErrorBoundary({ fallback: () => null, children: () => [(() => (user() === '' ? guest() : h('b', {}, user()))) as unknown as Child] }), '<b>ann</b>']
];

afterEach(() => document.body.replaceChildren());

describe.each(PLACES)('%s that changes while the page is taken over', (_what, place, html) =>
{
    it.each(['render', 'hydrate'])('shows its next value, and goes on, after %s', (mode) =>
    {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        let setUser!: (name: string) => void;
        const ended = vi.fn();
        const app = (): HTMLElement =>
        {
            const [user, set] = createSignal('');
            setUser = set;
            const Later = (): HTMLElement =>
            {
                onRootDispose(ended);
                set('ann');
                return h('u', {}, 'later');
            };
            return h('main', {}, place(user) as Child, () => Later());
        };
        const host = document.body.appendChild(document.createElement('div'));
        if (mode === 'hydrate')
        {
            host.innerHTML = renderToString(app);
            ended.mockClear();
            hydrate(app, host);
        }
        else
        {
            render(app, host);
        }
        const shown = (): string => host.innerHTML.replace(/<!--.*?-->/g, '');
        expect(shown()).toBe(`<main>${ html }<u>later</u></main>`);
        setUser('eve');
        expect(shown()).toBe(`<main>${ html.replaceAll('ann', 'eve') }<u>later</u></main>`);
        expect([ended.mock.calls.length, warn.mock.calls]).toEqual([0, []]);
        warn.mockRestore();
    });
});

/** Serves a page and takes it over. */
function takeOver(app: () => HTMLElement, inBrowser: () => void = () => undefined): () => string
{
    const host = document.body.appendChild(document.createElement('div'));
    host.innerHTML = renderToString(app);
    inBrowser();
    hydrate(app, host);
    return () => host.innerHTML.replace(/<!--.*?-->/g, '');
}

describe('markup made while the page is taken over', () =>
{
    it.each<[string, (n: () => number) => Child, string]>([
        ['an element', (n) => h('b', { title: () => `t${ n() }` }, 'x', () => n()), '<b title="t0">x0</b>'],
        ['a list', () => For({ each: () => [1, 2], key: (i) => i, children: (i) => h('li', {}, i) }), '<li>1</li><li>2</li>'],
        ['several roots', (n) => [h('b', {}, 'x'), () => n()], '<b>x</b>0']
    ])('is whole when it is shown after its component is gone: %s', (_what, make, html) =>
    {
        const [made, setMade] = createSignal(true);
        const [n] = createSignal(0);
        let kept: Child = null;
        const Maker = (): HTMLElement =>
        {
            kept = make(n);
            return h('s', {}, 'maker');
        };
        const shown = takeOver(() => h('main', {}, () => (made() ? Maker() : kept)));
        expect(shown()).toBe('<main><s>maker</s></main>');
        setMade(false);
        expect(shown()).toBe(`<main>${ html }</main>`);
    });

    it.each(['differs', 'fails'])('goes on with all its parts in an ErrorBoundary that builds its content because one of them %s', (how) =>
    {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const [n, setN] = createSignal(0);
        let left = 0;
        const last = (): HTMLElement =>
        {
            if (how === 'fails' && left-- > 0)
            {
                throw new Error('now');
            }
            return h(how === 'differs' && left > 0 ? 'i' : 'u', {});
        };
        const shown = takeOver(() =>
        {
            const view = h('section', { title: () => n() }, h('b', {}, () => n()), Show({ when: () => n() > 0, children: () => h('s', {}) }), () => last());
            return h('main', {}, ErrorBoundary({ fallback: () => 'failed', children: () => h('div', {}, view) }));
        }, () => left = 1);
        const html = (value: number): string => `<main><div><section title="${ value }"><b>${ value }</b>${ value > 0 ? '<s></s>' : '' }<${ how === 'differs' ? 'i' : 'u' }></${ how === 'differs' ? 'i' : 'u' }></section></div></main>`;
        expect(shown()).toBe(html(0));
        setN(1);
        expect(shown()).toBe(html(1));
        expect(warn.mock.calls.length).toBe(1);
        warn.mockRestore();
    });

    it('lives on where another part of the page fails and nothing builds it anew', () =>
    {
        const [n, setN] = createSignal(0);
        let broken = false;
        const host = document.body.appendChild(document.createElement('div'));
        const app = (): HTMLElement => h('main', {}, h('b', { title: () => n() }, () => n()), Show({ when: () => n() > 0, children: () => h('s', {}) }), h('p', {}, () =>
        {
            if (broken)
            {
                throw new Error('now');
            }
            return 'fine';
        }));
        host.innerHTML = renderToString(app);
        broken = true;
        expect(() => hydrate(app, host)).toThrow('now');
        setN(1);
        expect(host.innerHTML.replace(/<!--.*?-->/g, '')).toBe('<main><b title="1">1</b><s></s><p>fine</p></main>');
    });
});
