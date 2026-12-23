// @vitest-environment happy-dom
//
// Markup that a component keeps answers as its element, on a page the browser rendered and on one it took over.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryHistory, createRouter, h, hydrate, render, renderToString, Routes } from 'azerothjs';
import type { Route } from 'azerothjs';
import { compile, mainOf, MODES } from './page.ts';

interface Hook
{
    /** False while the server renders. */
    browser: boolean;
    seen: unknown[];
    act?: () => void;
}

let hook: Hook;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() =>
{
    hook = { browser: false, seen: [] };
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() =>
{
    warn.mockRestore();
    document.body.replaceChildren();
});

const app = (setup: string, shown: string, around: 'alone' | 'in a boundary'): string =>
{
    const widget = around === 'alone' ? '<Widget />' : '<ErrorBoundary fallback={ (error) => <p>{ String(error) }</p> }><Widget /></ErrorBoundary>';
    return `import { ErrorBoundary, For, onMount, Portal, Show } from 'azerothjs';

const KEY = Symbol('mine');

component Field({ title }: { title: string })
{
    <input title={ title } />
}

component Widget()
{
    state n = 0;
    const big = true;
    ${ setup }

    <section>${ shown }<button onClick={ () => n++ }>{ n }</button></section>
}

export default component App()
{
    <main>${ widget }</main>
}
`;
};

/** Opens the page. Its box is the input that the server wrote, or the one that a rendered page has. */
function show(source: string, mode: 'render' | 'hydrate'): { host: HTMLElement; box: HTMLInputElement; next: () => void }
{
    const App = compile(source, { hook });
    const host = document.createElement('div');
    document.body.append(host);
    const served = renderToString(() => App());
    hook.browser = true;
    host.innerHTML = mode === 'hydrate' ? served : '';
    const box = host.querySelector('input');
    (mode === 'hydrate' ? hydrate : render)(() => App(), host);
    return { host, box: box ?? host.querySelector('input') as HTMLInputElement, next: () => host.querySelector('button')?.click() };
}

const HOLDERS: [string, string, string, string][] = [
    ['a constant', 'const box = <input title="a" />;', '{ box }', 'box'],
    ['a constant with its type', 'const box: HTMLInputElement = (<input title="a" /> as HTMLInputElement);', '{ box }', 'box'],
    ['a choice', 'const box = big ? <input title="a" /> : <b>b</b>;', '{ box }', 'box'],
    ['a variable that is set later', 'let box = null; if (big) { box = <input title="a" />; }', '{ box }', 'box'],
    ['a component', 'const box = <Field title="a" />;', '{ box }', 'box'],
    ['a list', 'const list = [<input title="a" />, <i>i</i>];', '{ list }', 'list[0]'],
    ['a list that is made', 'const list = [1, 2].map((k) => k === 1 ? <input title="a" /> : <i>i</i>);', '{ list }', 'list[0]'],
    ['an object', 'const held = { box: <input title="a" /> };', '{ held.box }', 'held.box'],
    ['a map', 'const map = new Map([[1, <input title="a" />]]);', '{ [...map.values()] }', 'map.get(1)'],
    ['a state', 'state view = (<input title="a" />);', '{ view }', 'view'],
    ['the answer of a function', 'const make = () => <input title="a" />; const box = make();', '{ box }', 'box'],
    ['a hole that can close', 'const box = <input title="a" />;', '{ n < 5 ? box : null }', 'box']
];

describe.each(['alone', 'in a boundary'] as const)('markup that is kept %s', (around) =>
{
    describe.each(MODES)('after %s', (mode) =>
    {
        describe.each(HOLDERS)('in %s', (_holder, setup, shown, name) =>
        {
            it.each([
                ['methods', '(BOX.setAttribute(\'data-x\', \'1\'), BOX.getAttribute(\'data-x\'))', '1'],
                ['properties', '(BOX.title += \'z\', BOX.title + BOX.tagName)', 'azINPUT'],
                ['parts', '(BOX.classList.add(\'x\'), BOX.style.color = \'red\', BOX.className + BOX.style.color)', 'xred'],
                ['text, and what is put on it', '(BOX[KEY] = 1, BOX.mine = 2, [String(BOX) === String(document.querySelector(\'input\')), BOX[KEY], document.querySelector(\'input\').mine].join())', 'true,1,2'],
                ['nothing it does not have', 'BOX.nothing', undefined]
            ])('answers a click with its %s', (_what, code, value) =>
            {
                const { host, box } = show(app(`${ setup }\n    hook.act = () => { hook.seen.push(${ code.replaceAll('BOX', name) }); };`, shown, around), mode);
                hook.act?.();
                expect(hook.seen).toEqual([value]);
                expect([host.querySelector('input') === box, warn.mock.calls]).toEqual([true, []]);
            });

            it('answers onMount, and an effect that runs again', async () =>
            {
                const { host, box, next } = show(app(`${ setup }\n    onMount(() => { ${ name }.focus(); });\n    effect { if (n > 0) { ${ name }.dataset.n = String(n); } }`, shown, around), mode);
                await Promise.resolve();
                expect(document.activeElement).toBe(box);
                next();
                next();
                expect([box.dataset['n'], host.querySelector('input') === box, warn.mock.calls]).toEqual(['2', true, []]);
            });

            it('has what the setup and the first run of an effect have written on it', () =>
            {
                const { host, box, next } = show(app(`${ setup }\n    ${ name }.lang = 'en';\n    effect { ${ name }.title = \`n \${ n }\`; }\n    hook.act = () => { hook.seen.push(${ name }.lang, Object.keys(${ name })); };`, shown, around), mode);
                hook.act?.();
                expect([box.lang, box.title, hook.seen]).toEqual(['en', 'n 0', ['en', []]]);
                next();
                expect([box.title, host.querySelector('input') === box, warn.mock.calls]).toEqual(['n 1', true, []]);
            });
        });

        it.each([
            ['is shown later', '{ n > 0 ? box : null }'],
            ['a Show shows later', '<Show when={ n > 0 }>{ box }</Show>'],
            ['a Portal shows', '<Portal>{ box }</Portal>']
        ])('answers when it %s', (_what, shown) =>
        {
            const { next } = show(app('const box = <input title="a" />;\n    box.lang = \'en\';\n    hook.act = () => { hook.seen.push(box.title, document.querySelector(\'input\').lang, box.isConnected); };', shown, around), mode);
            next();
            hook.act?.();
            expect([hook.seen, warn.mock.calls]).toEqual([['a', 'en', true], []]);
        });

        it('is one thing for all that hold it', () =>
        {
            const { host } = show(app(`const home = <b>home</b>;
    const about = <i>about</i>;
    const names = new Map([[home, 'home'], [about, 'about']]);
    const tabs = [{ view: home }, { view: about }];
    state page = home;
    hook.act = () =>
    {
        hook.seen.push(page === home, names.get(page), tabs.findIndex((tab) => tab.view === page), new Set([home]).has(page), [home, about].indexOf(page));
        page = page === home ? about : home;
    };`, '{ page }', around), mode);
            hook.act?.();
            hook.act?.();
            expect(hook.seen).toEqual([true, 'home', 0, true, 0, false, 'about', 1, false, 1]);
            expect([mainOf(host.innerHTML), warn.mock.calls]).toEqual(['<section><b>home</b><button>0</button></section>', []]);
        });

        it('can be asked by its own markup', () =>
        {
            const { box, next } = show(app('const box = <input title={ n > 0 ? box.tagName : \'none\' } />;', '{ box }', around), mode);
            expect(box.title).toBe('none');
            next();
            expect([box.title, warn.mock.calls]).toEqual(['INPUT', []]);
        });

        // The guide says to take the element with a ref for these.
        it('is not the element that the server wrote', () =>
        {
            show(app('const box = <input title="a" />;\n    hook.act = () => { hook.seen.push(box === document.querySelector(\'input\')); };', '{ box }', around), mode);
            hook.act?.();
            expect(hook.seen).toEqual([mode === 'render']);
        });

        it.each([
            ['a promise', 'void Promise.resolve(box).then((it) => { hook.seen.push(it === box); });', [true, true]],
            ['text', 'hook.seen.push(typeof String(box), typeof JSON.stringify({ box }));', ['string', 'string', 'string', 'string']],
            ['questions for other things', 'hook.seen.push(box?.length, Array.isArray(box));', [undefined, false, undefined, false]]
        ])('stays as it was served through %s', async (_what, code, seen) =>
        {
            const { host, box } = show(app(`const box = <input title="a" />;\n    ${ code }`, '{ box }', around), mode);
            await vi.waitFor(() => expect(hook.seen).toEqual(seen));
            expect([host.querySelector('input') === box, warn.mock.calls]).toEqual([true, []]);
        });
    });
});

it('has the content of a boundary built in the browser when its setup calls the element', () =>
{
    const { host } = show(app('const box = <input title="a" />;\n    if (hook.browser) { box.classList.add(\'x\'); }', '{ box }', 'in a boundary'), 'hydrate');
    expect(mainOf(host.innerHTML)).toBe('<section><input title="a" class="x"><button>0</button></section>');
    expect(warn).toHaveBeenCalledOnce();
});

it('answers for a page whose code comes after the rest was taken over', async () =>
{
    const Page = compile(`import { onMount } from 'azerothjs';

export default component Page()
{
    const box = <input title="a" />;
    onMount(() => { hook.seen.push(box.title, box.isConnected); });

    <section>{ box }</section>
}
`, { hook });
    const app = (page: Partial<Route>) => (): HTMLElement =>
        h('main', {}, Routes({ router: createRouter({ routes: [{ path: '/', ...page } as Route], history: createMemoryHistory('/') }) }));
    const host = document.createElement('div');
    document.body.append(host);
    host.innerHTML = renderToString(app({ component: Page }));
    const box = host.querySelector('input');

    const code = Promise.withResolvers<() => HTMLElement>();
    hydrate(app({ lazy: () => code.promise }), host);
    expect(hook.seen).toEqual([]);
    code.resolve(Page);
    await vi.waitFor(() => expect(hook.seen).toEqual(['a', true]));
    expect([host.querySelector('input') === box, warn.mock.calls]).toEqual([true, []]);
});
