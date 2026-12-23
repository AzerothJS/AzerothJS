// @vitest-environment happy-dom
//
// What stands alone under a component of the framework, or in its `fallback`: it follows its signals, is adopted from
// the served page, and a function given by name is called with what the component has for a fallback.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hydrate, hydrateIslands, island, renderToString } from 'azerothjs';
import { compile, mainOf, MODES, open, type Mode } from './page.ts';

const hook: { write?: (text: string) => void; broken: boolean; built: number } = { broken: true, built: 0 };
const HEAD = `import { createMemoryHistory, createResource, createRouter, Link, RouterProvider, Routes } from 'azerothjs';

const named = () => <b>named</b>;
const failed = (error: unknown, reset: () => void) => <button onClick={ reset }>{ String(error) }</button>;
const pick = (label: string) => (error: unknown, reset: () => void) => <button onClick={ reset }>{ label }: { String(error) }</button>;
const held = { failed };
const details = (open = false) => <pre>{ open ? 'open' : 'closed' }</pre>;

component Bomb()
{
    if (hook.broken)
    {
        throw new Error('boom');
    }

    <i>fine</i>
}

component Slot(props: { children?: unknown })
{
    <Suspense on={ [] } fallback={ <i>wait</i> }>{ props.children }</Suspense>
}

component Plain()
{
    <b>plain</b>
}

component Passes(props: { children?: unknown })
{
    <>{ props.children }</>
}

component Titled(props: { name?: string })
{
    <b>{ props.name ?? 'untitled' }</b>
}
`;

/** A component around `markup`; `text` is a state that hook.write sets. */
const app = (markup: string): string => `${ HEAD }
export default component App()
{
    state text = 'one';
    const router = createRouter({ routes: [], history: createMemoryHistory('/nowhere') });
    const pending = createResource(() => 1, () => new Promise<unknown>(() => undefined));
    const counts = (error: unknown, reset: () => void) =>
    {
        hook.built++;
        const first = text;
        return <button title={ first } onClick={ reset }>{ text } { String(error) }</button>;
    };
    const reads = () => text === 'one' ? <b>first</b> : <i>second</i>;
    hook.write = (next: string) => text = next;

    <main>${ markup }</main>
}
`;

function show(markup: string, mode: Mode): { host: HTMLElement; served: string; write: (text: string) => void }
{
    return { ...open(compile(app(markup), { hook }), mode), write: (text) => hook.write?.(text) };
}

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() =>
{
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    hook.broken = true;
    hook.built = 0;
});

afterEach(() =>
{
    warn.mockRestore();
    document.body.replaceChildren();
});

const AROUND: Array<[string, (hole: string) => string]> = [
    ['Suspense', (hole) => `<Suspense on={ [] } fallback={ <i>wait</i> }>${ hole }</Suspense>`],
    ['ErrorBoundary', (hole) => `<ErrorBoundary fallback={ <i>failed</i> }>${ hole }</ErrorBoundary>`],
    ['RouterProvider', (hole) => `<RouterProvider router={ router }>${ hole }</RouterProvider>`]
];

const HOLES: Array<[string, string, string, string]> = [
    ['text', '{ text }', 'one', 'two'],
    ['a template', '{ `is ${ text }` }', 'is one', 'is two'],
    ['a choice between elements', '{ text === \'one\' ? <b>first</b> : <i>second</i> }', '<b>first</b>', '<i>second</i>'],
    ['markup or nothing', '{ text === \'one\' && <b>first</b> }', '<b>first</b>', '']
];

describe.each(AROUND)('a hole alone in %s', (tag, around) =>
{
    for (const mode of MODES)
    {
        it.each(HOLES)(`follows its signal after ${ mode }: %s`, (_what, hole, first, second) =>
        {
            const { host, served, write } = show(around(hole), mode);
            expect([mainOf(served), mainOf(host.innerHTML)]).toEqual([first, first]);

            write('two');
            expect(mainOf(host.innerHTML)).toBe(second);
            write('one');
            expect(mainOf(host.innerHTML)).toBe(first);
            expect(warn.mock.calls).toEqual([]);
        });
    }

    it('keeps the served nodes of its children', () =>
    {
        const App = compile(app(around('{ text === \'one\' ? <b>first</b> : <i>second</i> }')), { hook });
        const host = document.createElement('div');
        document.body.append(host);
        host.innerHTML = renderToString(() => App());
        const served = host.querySelector('b');
        hydrate(() => App(), host);
        // The boundary builds its subtree anew on the served range, whatever stands in it.
        expect(host.querySelector('b') === served).toBe(tag !== 'ErrorBoundary');
        expect(warn.mock.calls).toEqual([]);
    });
});

describe('a provider around a choice, where one element has to be', () =>
{
    const choice = '<RouterProvider router={ router }>{ text === \'one\' ? <button onClick={ () => text = \'two\' }>{ text }</button> : <i>off</i> }</RouterProvider>';

    it.each(MODES)('is the content of a Portal after %s', (mode) =>
    {
        const { host } = show(`<Portal>${ choice }</Portal>`, mode);
        const button = document.body.querySelector(':scope > button')!;
        expect([button.textContent, host.querySelector('button')]).toEqual(['one', null]);
        (button as HTMLButtonElement).click();
        expect(button.textContent).toBe('two');
    });

    it.each(MODES)('is the child of a Transition after %s', (mode) =>
    {
        const { host, served } = show(`<Transition when={ text !== '' }>${ choice }</Transition>`, mode);
        expect([mainOf(served), mainOf(host.innerHTML)]).toEqual(Array(2).fill('<button>one</button>'));
        host.querySelector('button')?.click();
        expect(mainOf(host.innerHTML)).toBe('<button>two</button>');
        expect(warn.mock.calls).toEqual([]);
    });

    it.each(['as served', 'changed on the way'])('is the root of an island, %s', async (how) =>
    {
        const Island = compile(app('<p></p>').replace('<main><p></p></main>', choice), { hook });
        const host = document.createElement('div');
        document.body.append(host);
        const served = renderToString(() => island('/one', Island, {}));
        host.innerHTML = how === 'as served' ? served : served.replace('<button', '<b').replace('</button>', '</b>');
        const root = host.firstElementChild;
        expect(await hydrateIslands({ '/one': () => Promise.resolve(Island) })).toBe(1);
        const button = host.querySelector('button')!;
        expect(button === root).toBe(how === 'as served');
        button.click();
        expect(button.textContent).toBe('two');
        expect(warn.mock.calls).toHaveLength(how === 'as served' ? 0 : 1);
    });
});

describe("a module's own component with the name of one of the framework's", () =>
{
    it.each<[string, string, string]>([
        ['a function that calls its fallback', 'function ErrorBoundary(props: any) { const made = props.fallback(\'own\', () => undefined); return typeof made === \'function\' ? made(\'own\', () => undefined) : made; }', '<ErrorBoundary fallback={ failed }><i>x</i></ErrorBoundary>'],
        ['a component that reads its children', 'component Suspense(props: any)\n{\n    const made = props.children();\n    <button>{ Array.isArray(made) ? \'a list\' : made }</button>\n}', '<Suspense>{ \'own\' }</Suspense>'],
        ['a function that reads its children', 'const Suspense = (props: any) => <button>{ String(props.children()) }</button>;', '<Suspense>{ \'own\' }</Suspense>']
    ])('gets what it did: %s', (_what, own, markup) =>
    {
        const App = compile(`${ HEAD.split('\ncomponent Bomb')[0] }
${ own }

export default component App()
{
    <main>${ markup }</main>
}
`, { hook });
        for (const mode of MODES)
        {
            expect(mainOf(open(App, mode).host.innerHTML)).toBe('<button>own</button>');
        }
    });
});

describe('a component in such a hole', () =>
{
    it.each<[string, string]>([
        ['RouterProvider', '<RouterProvider router={ router }>{ text === \'one\' ? <Link to="/a">go</Link> : <i>off</i> }</RouterProvider>'],
        ['Suspense', '<RouterProvider router={ router }><b><Suspense on={ [] } fallback={ null }>{ text === \'one\' ? <Link to="/a">go</Link> : <i>off</i> }</Suspense></b></RouterProvider>'],
        ['ErrorBoundary', '<RouterProvider router={ router }><b><ErrorBoundary fallback={ null }>{ text === \'one\' ? <Link to="/a">go</Link> : <i>off</i> }</ErrorBoundary></b></RouterProvider>']
    ])('finds the router around it: %s', (_tag, markup) =>
    {
        for (const mode of MODES)
        {
            const { host, served, write } = show(markup, mode);
            expect([served, host.innerHTML].map((html) => html.includes('<a href="/a">'))).toEqual([true, true]);
            write('two');
            expect(host.innerHTML).toContain('<i>off</i>');
            write('one');
            expect(host.innerHTML).toContain('<a href="/a">');
        }
        expect(warn.mock.calls).toEqual([]);
    });
});

describe('children handed on to a Suspense', () =>
{
    it.each(MODES)('follow their signal and stay after %s', (mode) =>
    {
        const { host, write } = show('<Slot>{ text }</Slot>', mode);
        expect(mainOf(host.innerHTML)).toBe('one');
        write('two');
        expect(mainOf(host.innerHTML)).toBe('two');
        expect(warn.mock.calls).toEqual([]);
    });
});

const boundary = (fallback: string): string => `<ErrorBoundary fallback={ ${ fallback } }><Bomb /></ErrorBoundary>`;
const button = (label: string): string => `<button>${ label }</button>`;

describe('the fallback of an ErrorBoundary', () =>
{
    const forms: Array<[string, string, string]> = [
        ['in place', '(error, reset) => <button onClick={ reset }>{ String(error) }</button>', 'Error: boom'],
        ['by name', 'failed', 'Error: boom'],
        ['as a member', 'held.failed', 'Error: boom'],
        ['made by a call', 'pick(\'Oh\')', 'Oh: Error: boom'],
        ['chosen', 'text === \'one\' ? failed : named', 'Error: boom'],
        ['answered by an arrow', '() => failed', 'Error: boom'],
        ['in a list', '[failed]', 'Error: boom'],
        ['alone in a component', '<Passes>{ failed }</Passes>', 'Error: boom'],
        ['alone in a provider', '<RouterProvider router={ router }>{ failed }</RouterProvider>', 'Error: boom']
    ];

    for (const mode of MODES)
    {
        it.each(forms)(`gets the error and reset after ${ mode }: %s`, (_how, fallback, label) =>
        {
            const { host, served } = show(boundary(fallback), mode);
            expect([mainOf(served), mainOf(host.innerHTML)]).toEqual([button(label), button(label)]);

            hook.broken = false;
            host.querySelector('button')?.click();
            expect(mainOf(host.innerHTML)).toBe('<i>fine</i>');
            expect(warn.mock.calls).toEqual([]);
        });
    }

    it.each(MODES)('follows a choice between fallbacks after %s', (mode) =>
    {
        const { host, write } = show(boundary('text === \'one\' ? failed : named'), mode);
        write('two');
        expect(mainOf(host.innerHTML)).toBe('<b>named</b>');
        write('one');
        expect(mainOf(host.innerHTML)).toBe(button('Error: boom'));
    });
});

describe('the fallback of an ErrorBoundary, as to its functions,', () =>
{
    it.each(MODES.flatMap((mode) => [
        [mode, 'a function with a default', '<><i>oops</i>{ details }</>', '<i>oops</i><pre>closed</pre>'],
        [mode, 'a component by name', '<><i>oops</i>{ Titled }</>', '<i>oops</i><b>untitled</b>'],
        [mode, 'both, in a list', '[details, Titled]', '<pre>closed</pre><b>untitled</b>'],
        [mode, 'one in an element', '<div>{ details }</div>', '<div><pre>closed</pre></div>']
    ] as const))('gives nothing to one beside other content, after %s: %s', (mode, _what, fallback, html) =>
    {
        const { host, served } = show(boundary(fallback), mode);
        expect([mainOf(served), mainOf(host.innerHTML)]).toEqual([html, html]);
    });

    it.each(MODES.flatMap((mode) => ['counts', '(error, reset) => counts(error, reset)', 'text ? counts : null'].map((fallback) => [mode, fallback] as const)))('builds one once, by name and in place, after %s: %s', (mode, fallback) =>
    {
        const { host, write } = show(boundary(fallback), mode);
        const button = host.querySelector('button');
        hook.built = 0;
        write('two');
        write('three');
        const again = fallback.startsWith('text');
        expect([hook.built, host.querySelector('button')!.title]).toEqual(again ? [2, 'three'] : [0, 'one']);
        expect(host.querySelector('button')!.textContent).toBe('three Error: boom');
        expect(host.querySelector('button') === button).toBe(!again);
    });
});

const EVERY: Array<[string, (fallback: string) => string]> = [
    ['Show', (fallback) => `<Show when={ false } fallback={ ${ fallback } }><i>shown</i></Show>`],
    ['Switch', (fallback) => `<Switch fallback={ ${ fallback } }><Match when={ false }><i>shown</i></Match></Switch>`],
    ['Suspense', (fallback) => `<Suspense on={ [pending] } fallback={ ${ fallback } }><i>shown</i></Suspense>`],
    ['ErrorBoundary', boundary],
    ['Routes', (fallback) => `<RouterProvider router={ router }><Routes fallback={ ${ fallback } } /></RouterProvider>`]
];

describe.each(EVERY)('a fallback of %s', (tag, around) =>
{
    const values: Array<[string, string, string]> = [
        ['a function by name', 'named', '<b>named</b>'],
        ['a function answered by an arrow', '() => named', '<b>named</b>'],
        ['a component by name', 'Plain', '<b>plain</b>'],
        ['several roots', '<><b>one</b><i>two</i></>', '<b>one</b><i>two</i>'],
        ['a list', '[<b>one</b>, \'two\', named]', '<b>one</b>two<b>named</b>'],
        ['text', '\'text\'', 'text'],
        ['a number', '0', '0'],
        ['nothing', 'null', '']
    ];

    for (const mode of MODES)
    {
        it.each(values)(`shows after ${ mode }: %s`, (_what, fallback, html) =>
        {
            const { host, served } = show(around(fallback), mode);
            expect([mainOf(served), mainOf(host.innerHTML)]).toEqual([html, html]);
            expect(warn.mock.calls).toEqual([]);
        });

        // Routes builds its fallback once for the address nobody answers.
        it.skipIf(tag === 'Routes')(`follows its signal after ${ mode }`, () =>
        {
            const { host, write } = show(around('`is ${ text }`'), mode);
            expect(mainOf(host.innerHTML)).toBe('is one');
            write('two');
            expect(mainOf(host.innerHTML)).toBe('is two');
            expect(warn.mock.calls).toEqual([]);
        });
    }
});

const READS: Array<[string, (arrow: string) => string]> = [
    ...EVERY.filter(([tag]) => ['Show', 'Suspense', 'ErrorBoundary'].includes(tag)).map(([tag, around]): [string, (arrow: string) => string] => [`the fallback of ${ tag }`, around]),
    ['Show', (arrow) => `<Show when={ true }>{ ${ arrow } }</Show>`],
    ...AROUND.slice(0, 2).map(([tag, around]): [string, (arrow: string) => string] => [tag, (arrow) => around(`{ ${ arrow } }`)])
];

describe.each(READS)('a getter that an arrow in %s answers', (_where, around) =>
{
    it.each(MODES)('is read once, after %s', (mode) =>
    {
        const { host, served, write } = show(around('() => reads'), mode);
        const shown = host.querySelector('b');
        expect([mainOf(served), mainOf(host.innerHTML)]).toEqual(Array(2).fill('<b>first</b>'));
        write('two');
        expect(mainOf(host.innerHTML)).toBe('<b>first</b>');
        expect(host.querySelector('b') === shown).toBe(true);
        expect(warn.mock.calls).toEqual([]);
    });
});
