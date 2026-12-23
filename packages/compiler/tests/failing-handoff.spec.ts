// @vitest-environment happy-dom
//
// A Suspense whose resource is not there yet in the browser puts the content the server wrote away while the page is taken
// over. When a cleanup in that content throws, the rest of the page is taken over all the same.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hydrate, renderToString } from 'azerothjs';
import { resetDataCache } from 'azerothjs/internal';
import { hostErrors, messages } from '../../azerothjs/tests/support/panels.ts';
import { compile, mainOf } from './page.ts';

interface Hook
{
    browser: boolean;
    seen: string[];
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

const app = (content: string): string => `import { createResource, ErrorBoundary, onCleanup, Suspense } from 'azerothjs';

component Part({ name, fails }: { name: string; fails: boolean })
{
    onCleanup(() =>
    {
        hook.seen.push(name);
        if (fails) { throw new Error(\`cleanup of \${ name }\`); }
    });

    <b>{ name }</b>
}

component Late({ name, fails }: { name: string; fails: boolean })
{
    const data = createResource(() => hook.browser ? new Promise(() => undefined) : 'data', hook.browser ? {} : { initialValue: 'data' });

    <Suspense on={ [data] } fallback={ <i>wait</i> }><Part name={ name } fails={ fails } /></Suspense>
}

export default component App()
{
    state n = 0;

    <main>${ content }<button onClick={ () => n++ }>{ n }</button></main>
}
`;

describe('a cleanup that throws while the served content of a Suspense goes away', () =>
{
    it.each<[string, string, string[], string[], string]>([
        ['alone', '<Late name="a" fails={ true } />', ['a'], ['cleanup of a'], '<i>wait</i>'],
        ['before one that does not', '<Late name="a" fails={ true } /><Late name="b" fails={ false } />', ['a', 'b'], ['cleanup of a'], '<i>wait</i><i>wait</i>'],
        ['before one that does', '<Late name="a" fails={ true } /><Late name="b" fails={ true } />', ['a', 'b'], ['cleanup of a', 'cleanup of b'], '<i>wait</i><i>wait</i>'],
        ['in a boundary, which builds its content in the browser', '<ErrorBoundary fallback={ (error) => <u>{ String(error) }</u> }><Late name="a" fails={ true } /></ErrorBoundary>', ['a'], [], '<i>wait</i>']
    ])('leaves the rest of the page alive: %s', async (_what, content, gone, errors, html) =>
    {
        const App = compile(app(content), { hook });
        const host = document.createElement('div');
        document.body.append(host);
        host.innerHTML = renderToString(() => App());
        expect(host.querySelectorAll('b')).toHaveLength(gone.length);
        resetDataCache();
        hook.browser = true;
        const button = host.querySelector('button');

        const told = await hostErrors(() => hydrate(() => App(), host));
        expect([hook.seen, messages(told), mainOf(host.innerHTML)]).toEqual([gone, errors, `${ html }<button>0</button>`]);
        button?.click();
        expect([host.querySelector('button') === button, button?.textContent]).toEqual([true, '1']);
        expect(warn).toHaveBeenCalledTimes(errors.length === 0 ? 1 : 0);
    });
});
