// @vitest-environment happy-dom
//
// `<Routes />` without attributes is called with nothing, and takes its router from the provider around it.
import { afterEach, expect, it, vi } from 'vitest';
import { compile, mainOf, MODES, open } from './page.ts';

const hook: { go?: (to: string) => Promise<void> } = {};

afterEach(() => document.body.replaceChildren());

it.each(MODES)('needs no attribute, after %s', async (mode) =>
{
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { host, served } = open(compile(`import { createMemoryHistory, createRouter, RouterProvider, Routes } from 'azerothjs';

component Home()
{
    <b>home</b>
}

component About()
{
    <i>about</i>
}

export default component App()
{
    const router = createRouter({ history: createMemoryHistory('/'), routes: [{ path: '/', component: Home }, { path: '/about', component: About }] });
    hook.go = (to: string) => router.navigate(to);

    <main><RouterProvider router={ router }><Routes /></RouterProvider></main>
}
`, { hook }), mode);
    expect([mainOf(served), mainOf(host.innerHTML)]).toEqual(Array(2).fill('<b>home</b>'));
    await hook.go?.('/about');
    expect(host.textContent).toBe('about');
    await hook.go?.('/nowhere');
    expect(host.textContent).toBe('');
    expect(warn.mock.calls).toEqual([]);
    warn.mockRestore();
});
