// @vitest-environment happy-dom
//
// A component that provides a context may hand its children back without an element around them. A hole there runs
// later, in the hands of whoever placed the component, and still finds what the component provides.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compile, mainOf, MODES, open } from './page.ts';

const hook: { flip?: () => void; go?: (to: string) => Promise<void>; later?: () => string; log: string[] } = { log: [] };

const app = (markup: string): string => `import {
    createContext, createMemoryHistory, createRouter, getOwner, Link, Outlet, provideContext, RouterProvider, Routes, runWithOwner, useContext
} from 'azerothjs';
import type { MountNode } from 'azerothjs';

const Theme = createContext('none');
const Size = createContext('none');

component Take(props: { name?: string })
{
    const theme = useContext(Theme);
    const size = useContext(Size);
    hook.log.push('+' + (props.name ?? theme));
    cleanup
    {
        hook.log.push('-' + (props.name ?? theme));
    }

    <u>{ theme }/{ size }</u>
}

/** Provides in the hole that calls it. */
function mine(): HTMLElement
{
    provideContext(Theme, 'mine');
    return <Take />;
}

component Bare(props: { theme?: string; children?: MountNode })
{
    provideContext(Theme, props.theme ?? 'dark');
    <>{ props.children }</>
}

component Beside(props: { children?: MountNode })
{
    provideContext(Theme, 'dark');
    <><b>x</b>{ props.children }</>
}

component Sized(props: { children?: MountNode })
{
    provideContext(Size, 'big');
    <>{ props.children }</>
}

component Resumes()
{
    const owner = getOwner();
    hook.later = () => runWithOwner(owner, () => useContext(Theme));

    <i>resumes</i>
}

component Passes(props: { children?: MountNode })
{
    <>{ props.children }</>
}

export default component App()
{
    state on = true;
    const router = createRouter({ routes: [], history: createMemoryHistory('/') });
    hook.flip = () => on = !on;

    <main>${ markup }</main>
}
`;

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() =>
{
    hook.log = [];
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() =>
{
    warn.mockRestore();
    document.body.replaceChildren();
});

describe.each(MODES)('what a component without an element provides, after %s', (mode) =>
{
    it.each<[string, string, string, string]>([
        ['a component', '<Bare><Take /></Bare>', '<u>dark/none</u>', '<u>dark/none</u>'],
        ['a hole', '<Bare>{ on ? <Take /> : <i>off</i> }</Bare>', '<u>dark/none</u>', '<i>off</i>'],
        ['a hole that opens later', '<Bare>{ on ? <i>off</i> : <Take /> }</Bare>', '<i>off</i>', '<u>dark/none</u>'],
        ['a hole beside an element', '<Beside>{ on ? <Take /> : <i>off</i> }</Beside>', '<b>x</b><u>dark/none</u>', '<b>x</b><i>off</i>'],
        ['a hole in a component between', '<Bare><Passes>{ on ? <Take /> : <i>off</i> }</Passes></Bare>', '<u>dark/none</u>', '<i>off</i>'],
        ['a provider in a provider', '<Bare><Sized>{ on ? <Take /> : <i>off</i> }</Sized></Bare>', '<u>dark/big</u>', '<i>off</i>'],
        ['the nearer of two', '<Bare theme="light"><Bare>{ on ? <Take /> : <i>off</i> }</Bare></Bare>', '<u>dark/none</u>', '<i>off</i>'],
        ['a hole beside one that provides for itself', '<Bare>{ on && mine() }{ on && <Take /> }</Bare>', '<u>mine/none</u><u>dark/none</u>', ''],
        ['a list', '<Bare>{ on ? [<Take />, <Take />] : [<Take />] }</Bare>', '<u>dark/none</u><u>dark/none</u>', '<u>dark/none</u>'],
        ['a provider in a hole of one', '<Bare>{ on ? <Sized>{ on && <Take /> }</Sized> : <Take /> }</Bare>', '<u>dark/big</u>', '<u>dark/none</u>'],
        ['the router, beside an element', '<RouterProvider router={ router }><b>x</b>{ on ? <Link to="/a">go</Link> : <i>off</i> }</RouterProvider>', '<b>x</b><a href="/a">go</a>', '<b>x</b><i>off</i>']
    ])('reaches %s', (_what, markup, first, second) =>
    {
        const { host, served } = open(compile(app(markup), { hook }), mode);
        expect([mainOf(served), mainOf(host.innerHTML)]).toEqual([first, first]);
        hook.flip?.();
        expect(mainOf(host.innerHTML)).toBe(second);
        hook.flip?.();
        expect(mainOf(host.innerHTML)).toBe(first);
        expect(warn.mock.calls).toEqual([]);
    });

    it('does not reach a component or a hole after it', () =>
    {
        const { host, served } = open(compile(app('<Bare>{ on && <Take /> }</Bare><Take />{ on && <Take /> }'), { hook }), mode);
        expect([mainOf(served), mainOf(host.innerHTML)]).toEqual(Array(2).fill('<u>dark/none</u><u>none/none</u><u>none/none</u>'));
    });

    it.each([
        ['with an element', '<Bare><div>{ on && <Resumes /> }</div></Bare>'],
        ['without one', '<Bare>{ on && <Resumes /> }</Bare>']
    ])('is found by what goes on after its hole has run again: %s', (_what, markup) =>
    {
        open(compile(app(markup), { hook }), mode);
        expect(hook.later?.()).toBe('dark');
        hook.flip?.();
        expect(hook.later?.()).toBe('dark');
    });

    it('is gone with each run of the hole, once', () =>
    {
        open(compile(app('<Bare>{ on ? <Take name="a" /> : <Take name="b" /> }</Bare>'), { hook }), mode);
        hook.log = [];
        hook.flip?.();
        hook.flip?.();
        hook.flip?.();
        expect(hook.log).toEqual(['-a', '+b', '-b', '+a', '-a', '+b']);
    });
});

const LAYOUTS = (body: string): string => app('<Routes router={ router } />').replace('component Passes(', `component Layout(props: { theme?: string; children?: MountNode })
{
    provideContext(Theme, 'dark');
    ${ body }
}

component Other()
{
    <Take name="other" />
}

component Passes(`).replace("createRouter({ routes: [], history: createMemoryHistory('/') })", `createRouter({ history: createMemoryHistory('/a'), routes: [
        { path: '/', component: Layout, children: [{ path: 'a', component: Take }, { path: 'b', component: Other }] },
        { path: '/c', component: Take }
    ] })`).replace('    hook.flip =', '    hook.go = (to: string) => router.navigate(to);\n    hook.flip =');

describe.each(MODES)('what a layout without an element provides, after %s', (mode) =>
{
    it.each([
        ['an element', '<div>{ props.children }</div>', (page: string) => `<div>${ page }</div>`],
        ['a hole', '<><b>x</b>{ props.children }</>', (page: string) => `<b>x</b>${ page }`],
        ['a hole alone', '<>{ props.children }</>', (page: string) => page],
        ['an Outlet', '<><b>x</b><Outlet children={ props.children } /></>', (page: string) => `<b>x</b>${ page }`],
        ['a choice', '<>{ props.theme === undefined ? props.children : null }</>', (page: string) => page]
    ])('reaches its page, placed with %s', async (_what, body, html) =>
    {
        const { host, served } = open(compile(LAYOUTS(body), { hook }), mode);
        const page = html('<u>dark/none</u>');
        expect([mainOf(served), mainOf(host.innerHTML)]).toEqual([page, page]);
        for (const [to, shown] of [['/b', page], ['/c', '<u>none/none</u>'], ['/a', page]] as const)
        {
            await hook.go?.(to);
            await new Promise((resolve) => setTimeout(resolve));
            expect(mainOf(host.innerHTML).replace(/ (?:tabindex|data-azeroth-route-focus-fallback)="[^"]*"/g, '')).toBe(shown);
        }
        expect(warn.mock.calls).toEqual([]);
    });
});
