// @vitest-environment happy-dom
//
// A new key empties a resource. The Suspense that waits for it closes first, so what it holds never reads the gap.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetDataCache } from 'azerothjs/internal';
import { compile, mainOf, MODES, open } from './page.ts';

const hook: { go?: (id: number) => void } = {};
let answers: Array<() => void>;
let families = 0;
const load = (id: number): Promise<{ name: string }> => new Promise((resolve) => answers.push(() => resolve({ name: `user ${ id }` })));

const app = (fetcher: string, content: string): string => `import { cached, createResource } from 'azerothjs';

const plain = (id: number) => load(id) as Promise<{ name: string }>;
const shared = cached(family, plain);

export default component App()
{
    state id = 1;
    const user = createResource(() => id, ${ fetcher });
    hook.go = (next: number) => id = next;

    <main><ErrorBoundary fallback={ (error) => <u>{ String(error) }</u> }><Suspense on={ [user] } fallback={ <i>wait</i> }>${ content }</Suspense></ErrorBoundary></main>
}
`;

const settled = async (): Promise<void> =>
{
    answers.splice(0).forEach((answer) => answer());
    for (let i = 0; i < 20; i++)
    {
        await Promise.resolve();
    }
};

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() =>
{
    answers = [];
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() =>
{
    warn.mockRestore();
    document.body.replaceChildren();
    resetDataCache();
});

describe.each(['plain', 'shared'])('a Suspense on a %s fetcher', (fetcher) =>
{
    it.each(MODES.flatMap((mode) => [
        [mode, 'an element', '<b>{ user.data()!.name }</b>', (name: string) => `<b>${ name }</b>`],
        [mode, 'a hole', '{ user.data()!.name }', (name: string) => name]
    ] as const))('waits again for a new key, after %s, around %s', async (mode, _what, content, html) =>
    {
        const { host } = open(compile(app(fetcher, content), { hook, load, family: `user${ families++ }` }), mode);
        for (const id of [1, 2, 3])
        {
            hook.go?.(id);
            expect(mainOf(host.innerHTML)).toBe('<i>wait</i>');
            await settled();
            expect(mainOf(host.innerHTML)).toBe(html(`user ${ id }`));
        }
        expect(warn.mock.calls.filter((call: unknown[]) => String(call[0]).includes('[azeroth hydrate]'))).toEqual([]);
    });
});
