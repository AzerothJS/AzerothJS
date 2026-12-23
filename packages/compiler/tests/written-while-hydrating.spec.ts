// @vitest-environment happy-dom
//
// A component can write a state while its page is taken over, in a hole that comes later or an effect. What was taken over
// before that then changes at once, as on a rendered page.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hydrate, render, renderToString } from 'azerothjs';
import { compile, mainOf, MODES } from './page.ts';

interface Hook
{
    /** False while the server renders. */
    browser: boolean;
    turn?: () => void;
}

let hook: Hook;
let warn: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;

beforeEach(() =>
{
    hook = { browser: false };
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() =>
{
    warn.mockRestore();
    error.mockRestore();
    document.body.replaceChildren();
});

const app = (first: boolean, shown: string, writer: string): string => `import { Dynamic, ErrorBoundary, For, Match, Portal, Show, Suspense, Switch, Transition } from 'azerothjs';

component Yes()
{
    <b>yes</b>
}

component No()
{
    <i>no</i>
}

component Writer({ write }: { write: () => string })
{
    <s>{ write() }</s>
}

export default component App()
{
    state on = ${ first };
    const turn = () => { on = !on; };
    const once = (): string => { if (hook.browser) { hook.browser = false; turn(); } return 'w'; };
    hook.turn = turn;

    <main>${ shown }${ writer }</main>
}
`;

const FLOWS: [string, string, string, string][] = [
    ['a hole', '<p>{ on ? <b>yes</b> : <i>no</i> }</p>', '<p><b>yes</b></p>', '<p><i>no</i></p>'],
    ['a hole that can be empty', '<p>{ on ? <b>yes</b> : null }</p>', '<p><b>yes</b></p>', '<p></p>'],
    ['a hole beside others', '{ on ? <b>yes</b> : <i>no</i> }<hr />', '<b>yes</b><hr>', '<i>no</i><hr>'],
    ['a hole of text', '<p>{ on ? \'yes\' : \'no\' }</p>', '<p>yes</p>', '<p>no</p>'],
    ['a hole of a list', '<p>{ on ? [<b>yes</b>, \'!\'] : [\'?\', <i>no</i>] }</p>', '<p><b>yes</b>!</p>', '<p>?<i>no</i></p>'],
    ['a Show', '<Show when={ on } fallback={ <i>no</i> }><b>yes</b></Show>', '<b>yes</b>', '<i>no</i>'],
    ['a Show without a fallback', '<Show when={ on }><b>yes</b></Show>', '<b>yes</b>', ''],
    ['a Show in a hole', '<p>{ [<Show when={ on }><b>yes</b></Show>] }</p>', '<p><b>yes</b></p>', '<p></p>'],
    ['a Switch', '<Switch fallback={ <i>no</i> }><Match when={ on }><b>yes</b></Match></Switch>', '<b>yes</b>', '<i>no</i>'],
    ['a For', '<For each={ on ? [1, 2] : [3] } key={ (k) => k } let={ k }><b>{ k }</b></For>', '<b>1</b><b>2</b>', '<b>3</b>'],
    ['a For that can be empty', '<For each={ on ? [1] : [] } key={ (k) => k } let={ k }><b>{ k }</b></For>', '<b>1</b>', ''],
    ['a Dynamic', '<Dynamic component={ on ? Yes : No } />', '<b>yes</b>', '<i>no</i>'],
    ['a Transition', '<Transition when={ on }><b>yes</b></Transition>', '<b>yes</b>', ''],
    ['an ErrorBoundary', '<ErrorBoundary fallback={ (e) => <u>{ String(e) }</u> }><p>{ on ? <b>yes</b> : <i>no</i> }</p></ErrorBoundary>', '<p><b>yes</b></p>', '<p><i>no</i></p>'],
    ['an ErrorBoundary around a Show', '<ErrorBoundary fallback={ (e) => <u>{ String(e) }</u> }><Show when={ on } fallback={ <i>no</i> }><b>yes</b></Show></ErrorBoundary>', '<b>yes</b>', '<i>no</i>'],
    ['a Suspense', '<Suspense on={ [] } fallback={ <u>wait</u> }><p>{ on ? <b>yes</b> : <i>no</i> }</p></Suspense>', '<p><b>yes</b></p>', '<p><i>no</i></p>'],
    ['rows of a table', '<table><tbody><For each={ on ? [1] : [2, 3] } key={ (k) => k } let={ k }><tr><td>{ k }</td></tr></For></tbody></table>', '<table><tbody><tr><td>1</td></tr></tbody></table>', '<table><tbody><tr><td>2</td></tr><tr><td>3</td></tr></tbody></table>'],
    ['an attribute', '<p title={ on ? \'yes\' : \'no\' }></p>', '<p title="yes"></p>', '<p title="no"></p>']
];

const WRITERS: [string, string, string][] = [
    ['a hole that comes later', '<s>{ once() }</s>', '<s>w</s>'],
    ['a hole of markup that comes later', '<s>{ once() === \'w\' ? <em>w</em> : null }</s>', '<s><em>w</em></s>'],
    ['a component that comes later', '<Writer write={ once } />', '<s>w</s>'],
    ['the content of a Show that comes later', '<Show when={ true }><s>{ once() }</s></Show>', '<s>w</s>'],
    ['a row of a For that comes later', '<For each={ [1] } key={ (k) => k } let={ k }><s>{ k > 0 ? once() : null }</s></For>', '<s>w</s>']
];

describe.each(MODES)('a state that is written after %s', (mode) =>
{
    describe.each([true, false])('and starts as %s', (first) =>
    {
        describe.each(WRITERS)('by %s', (_by, writer, tail) =>
        {
            it.each(FLOWS)('changes %s', (_flow, shown, yes, no) =>
            {
                const App = compile(app(first, shown, writer), { hook });
                const host = document.createElement('div');
                document.body.append(host);
                const served = renderToString(() => App());
                expect(mainOf(served)).toBe((first ? yes : no) + tail);
                hook.browser = true;
                host.innerHTML = mode === 'hydrate' ? served : '';
                (mode === 'hydrate' ? hydrate : render)(() => App(), host);
                const seen = [mainOf(host.innerHTML)];
                hook.turn?.();
                seen.push(mainOf(host.innerHTML));
                hook.turn?.();
                seen.push(mainOf(host.innerHTML));
                expect(seen).toEqual([(first ? no : yes) + tail, (first ? yes : no) + tail, (first ? no : yes) + tail]);
                expect([warn.mock.calls, error.mock.calls]).toEqual([[], []]);
            });
        });
    });
});
