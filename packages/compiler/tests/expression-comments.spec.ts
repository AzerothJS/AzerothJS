// @vitest-environment happy-dom
//
// A comment may stand beside an expression in markup, or in it. A line comment may end one: whatever the compiler or the
// projection writes after the expression then has to start on a line of its own.
import { describe, it, expect } from 'vitest';
import { generateModule } from '../src/codegen.ts';
import { diagnoseModule } from '../src/diagnostics.ts';
import { generateVirtualCode } from '../src/project.ts';
import { typeCheckModuleTS } from '../src/typecheck-ts.ts';
import * as runtime from 'azerothjs/internal';
import { render, renderToString } from 'azerothjs';

const NOTE = ' // the "last" one, not } a /brace\n        ';
const page = (markup: string): string => `export default component Page()
{
    state name = 'a';
    state on = true;
    const fixed = 3;
    let box: Element | null = null;
    const pick = (event: Event): void => { name = event.type; };
    <main>
        ${ markup }
        <output>{ name }{ box === null ? '' : '!' }</output>
    </main>
}
component Card({ title, extra, children }: { title: string; extra?: string; children?: unknown }) { <p title={ title } data-extra={ extra }>{ children }</p> }
component Field({ value, onInput }: { value: string; onInput: (text: string) => void }) { <input value={ value } onClick={ () => onInput('typed') } /> }
`;

/** The page as an executed component: its types removed, its runtime names given. */
function compile(source: string): () => unknown
{
    const body = generateModule(source.replace(/: \{ [^}]* \}\)/g, ')').replace(/: (?:Element \| null|Event|void)\b/g, ''), 'Page.azeroth').code
        .replace(/^import[^;]+;[ \t]*\r?\n?/gm, '')
        .replace(/^export\s+default\s+function/gm, 'function');
    const names = Object.keys(runtime);
    const factory = new Function(...names, `${ body }\nreturn Page;`) as (...args: unknown[]) => () => unknown;
    return factory(...names.map((name) => (runtime as unknown as Record<string, unknown>)[name]));
}

/** Markup as a page shows it: whether a value is marked as one that changes is the compiler's own matter. */
const shown = (html: string): string => html.replace(/<!--.*?-->/g, '');

function mounted(source: string): string
{
    const container = document.createElement('div');
    document.body.appendChild(container);
    render(() => compile(source)() as HTMLElement, container);
    container.querySelector('input, button')?.dispatchEvent(new Event('click', { bubbles: true }));
    const html = shown(container.innerHTML);
    container.remove();
    return html;
}

describe('a line comment at the end of an expression in markup', () =>
{
    // Each `#` is where the expression ends.
    it.each([
        ['an attribute', '<p title={ name# }>x</p>'],
        ['a constant attribute', '<p title={ "constant"# }>x</p>'],
        ['an attribute that reads no state', '<p title={ String(fixed)# }>x</p>'],
        ['a hole', '<p>{ name# }</p>'],
        ['a hole that reads no state', '<p>{ fixed# }</p>'],
        ['a hole beside others', '<p>a { fixed# } b { name# }{ String(fixed)# }</p>'],
        ['a component\'s child', '<Card title="t">{ fixed# }</Card>'],
        ['a hole in a list\'s row', '<For each={ [1, 2] } key={ (n) => n } let={ n }><b>{ n# }{ fixed# }</b></For>'],
        ['a handler', '<button onClick={ pick# }>x</button>'],
        ['a handler written in place', '<button onClick={ () => { name = "clicked"; }# }>x</button>'],
        ['a class', '<p class={ name# }>x</p>'],
        ['a class directive', '<p class="base" class:active={ on# }>x</p>'],
        ['a style directive', '<p style:color={ on ? "red" : "blue"# }>x</p>'],
        ['a ref', '<p ref={ (element) => { box = element; }# }>x</p>'],
        ['a spread', '<p { ...{ title: name }# }>x</p>'],
        ['a binding', '<input bind:value={ name# } />'],
        ['a binding with a handler of its own', '<input bind:value={ name# } onInput={ pick# } />'],
        ['a prop', '<Card title={ name# } />'],
        ['the first of two props', '<Card title={ name# } extra={ "b"# } />'],
        ['a spread of props', '<Card { ...{ title: name }# } />'],
        ['a binding of a component', '<Field bind:value={ name# } />'],
        ['a condition and its fallback', '<Show when={ !on# } fallback={ <b>{ name }</b># }><i>x</i></Show>'],
        ['a list', '<For each={ [1, 2]# } key={ (n) => n# } let={ n }><b title={ String(n)# }>{ n }</b></For>'],
        ['an attribute in a hole', '<div>{ on ? <p title={ name# }>x</p> : null }</div>']
    ])('changes nothing: %s', (_what, markup) =>
    {
        const [plain, noted] = [page(markup.replaceAll('#', '')), page(markup.replaceAll('#', NOTE))];
        expect(mounted(noted)).toBe(mounted(plain));
        const [text, wanted] = [noted, plain].map((source) => shown(renderToString(() => compile(source)() as HTMLElement)));
        expect(text).toBe(wanted);
        expect(typeCheckModuleTS(noted, { fileName: '/notes/Page.azeroth' })).toEqual([]);
    });

    it.each([['CR LF', '\r\n'], ['CR', '\r'], ['U+2028', '\u2028']])('changes nothing where lines end in %s', (_name, lineEnd) =>
    {
        const shownWith = (note: string): string => mounted(page(`<p title={ name${ note } } class={ on ? "a" : "b"${ note } }>x</p>`).replaceAll('\n', lineEnd));
        expect(shownWith(NOTE)).toBe(shownWith(''));
    });

    it('changes nothing for a value with two slashes and no comment', () =>
    {
        const { code } = generateModule('export component Link({ to }: { to: string })\n{\n    <a href={ "https://azerothjs.dev/" + to }>x</a>\n}\n', 'Link.azeroth');
        expect(code).toContain('() => ("https://azerothjs.dev/" + props.to)');
    });
});

describe('a comment beside an expression in markup', () =>
{
    const BLOCK = '/* note: see a.b(c), [d] */';
    const LINE = '// note: see "a".b\n        ';
    const beside: Record<string, (value: string) => string> = {
        'before it': (value) => `${ BLOCK } ${ value }`,
        'after it': (value) => `${ value } ${ BLOCK }`,
        'on both sides': (value) => `${ BLOCK }${ value }${ BLOCK }`,
        'on the line before': (value) => `${ LINE }${ value }`,
        'at the end of its line': (value) => `${ value } ${ LINE }`,
        'in it': (value) => value.replace(/[.,]/, ` ${ BLOCK } $& ${ BLOCK } `)
    };
    const NAMES = ['fixed', 'name', 'pick', 'box'];
    const COMPUTED = ['props.a', 'name + 1', 'String(fixed)', '"text"', '7', 'fixed ? name : null', '(fixed)', '() => name', 'function () { return name; }', 'async function () { await name; }'];
    const PATHS = ['cart.item', 'cart.a.b'];
    const COLLECTIONS = ['[fixed, name]', '{ a: fixed, b: 1 }'];
    const PLACES: Record<string, (value: string) => string> = {
        'a hole': (x) => `<p>{ ${ x } }</p>`,
        'a hole beside text': (x) => `<p>a { ${ x } } b</p>`,
        'a hole beside a component\'s child': (x) => `<Card title="t"><i>i</i>{ ${ x } }</Card>`,
        'a hole of a branch': (x) => `<Show when={ on }><i>i</i>{ ${ x } }</Show>`,
        'a hole of a row': (x) => `<For each={ [1] } key={ (n) => n } let={ n }><b>{ ${ x } }</b></For>`,
        'a hole of markup in a hole': (x) => `<div>{ on ? <p>{ ${ x } }</p> : null }</div>`,
        'an attribute': (x) => `<p title={ ${ x } }>x</p>`,
        'a prop': (x) => `<Card title={ ${ x } } />`,
        'a fallback': (x) => `<Show when={ !on } fallback={ ${ x } }><i>x</i></Show>`,
        'a spread': (x) => `<p { ...${ x } }>x</p>`,
        'a handler beside a binding': (x) => `<input bind:value={ name } onInput={ ${ x } } />`
    };
    const bare = (code: string): string => code.replaceAll(BLOCK, '').replaceAll(LINE.trimEnd(), '').replace(/\s+/g, '');
    const compiled = (source: string): string[] => [generateModule(source, 'Page.azeroth').code, generateModule(source, 'Page.azeroth', { ssr: false }).code].map(bare);
    const projected = (source: string): string => bare(generateVirtualCode(source).code);
    const holding = (markup: string): string => page(markup).replace('component Page()', 'component Page(props: { a: string })')
        .replace('const fixed = 3;', "const fixed = 3;\n    const cart = { get item() { return name; }, a: { b: 'b' } };");

    it.each(Object.keys(PLACES))('changes nothing that is written for a name or a computed value, in %s', (where) =>
    {
        for (const value of [...NAMES, ...COMPUTED])
        {
            const wanted = compiled(holding(PLACES[where]!(value)));
            for (const [how, noted] of Object.entries(beside))
            {
                expect(compiled(holding(PLACES[where]!(noted(value)))), `${ value } ${ how }`).toEqual(wanted);
            }
        }
    });

    it.each(Object.keys(PLACES))('changes nothing of what is checked, in %s', (where) =>
    {
        for (const value of [...NAMES, ...COMPUTED, ...PATHS, ...COLLECTIONS, '<b>b</b>', 'caf\u00e9', 'caf\u00e9.a'])
        {
            const wanted = projected(holding(PLACES[where]!(value)));
            for (const [how, noted] of Object.entries(beside))
            {
                expect(projected(holding(PLACES[where]!(noted(value)))), `${ value } ${ how }`).toBe(wanted);
            }
        }
    });

    it('changes nothing of what a component\'s callback is checked to store', () =>
    {
        const typed = (target: string): string => projected(`component Page()\n{\n    state name = 'a';\n    form login = { 'pr\u00e9nom': '' };\n    <Field bind:value={ ${ target } } />\n}\n`);
        for (const target of ['name', 'login.pr\u00e9nom'])
        {
            expect(typed(target)).toContain(`typeof${ target }`);
            for (const [how, noted] of Object.entries(beside))
            {
                expect(typed(noted(target)), `${ target } ${ how }`).toBe(typed(target));
            }
        }
    });

    it.each([
        ['a path', `<p>{ cart.item ${ BLOCK } }</p>`],
        ['a path on the line after', `<p>{ ${ LINE }cart.item }</p>`],
        ['a list', `<p>{ ${ BLOCK } [cart.item] }</p>`],
        ['a list in an attribute', `<p>{ '' }</p><i title={ ${ BLOCK } [cart.item] }>i</i>`],
        ['a path in a branch', `<Show when={ on }><p>{ cart.item ${ BLOCK } }</p></Show>`]
    ])('leaves what a getter behind it gives live, as it is for %s', (_what, markup) =>
    {
        const html = mounted(`${ page(`<button onClick={ pick }>x</button>${ markup }`).replace('const fixed = 3;', 'const fixed = 3;\n    const cart = { get item() { return name; } };') }`);
        expect(html).toMatch(/<p>click<\/p>|<i title="click">/);
    });

    it('leaves a function what it is called with', () =>
    {
        const failing = (fallback: string): string => mounted(page(`<ErrorBoundary fallback={ ${ fallback } }>{ (() => { throw new Error('failed'); })() }</ErrorBoundary>`));
        const message = 'function (error) { return error.message; }';
        expect(failing(message)).toContain('failed');
        for (const [how, noted] of Object.entries(beside))
        {
            expect(failing(noted(message)), how).toBe(failing(message));
        }
    });

    it('hides no warning of an element that is placed twice', () =>
    {
        const warned = (...placed: string[]): string[] =>
        {
            const source = page(`<p>${ placed.map((name) => `{ ${ name } }`).join('') }</p>`).replace('const fixed = 3;', 'const fixed = <b>x</b>;');
            return diagnoseModule(source).map(({ code, start, end }) => `${ code } ${ source.slice(start, end) } after ${ source.slice(0, start).split('fixed').length - 1 }`);
        };
        for (const [how, noted] of Object.entries(beside))
        {
            expect(warned(noted('fixed'), noted('fixed')), how).toEqual(['azeroth/markup-value-reused fixed after 2']);
            expect(warned(noted('fixed')), how).toEqual([]);
            expect(warned(noted('name'), noted('name'), noted('fixed')), how).toEqual([]);
        }
    });

    it('may stand before the dots of a spread', () =>
    {
        for (const comment of [`${ BLOCK } `, LINE])
        {
            for (const spread of ['<p { ...{ title: name } }>x</p>', '<Card { ...{ title: name } } />', '<div>{ on ? <p { ...{ title: name } }>x</p> : null }</div>'])
            {
                const noted = page(spread.replace('...', `${ comment }...`));
                expect(mounted(noted)).toBe(mounted(page(spread)));
                expect(typeCheckModuleTS(noted, { fileName: '/notes/Page.azeroth' })).toEqual([]);
            }
        }
    });

    it('is not taken for the argument of the spread it stands in', () =>
    {
        const source = page('<p { /* Object(last = 1) */ ...Object(last = 1) }>x</p>').replace('const fixed = 3;', 'const fixed = 3;\n    derived last = fixed;');
        expect(diagnoseModule(source).filter(({ severity }) => severity === 'error')).toMatchObject([{ code: 'azeroth/assign-to-derived', start: source.lastIndexOf('last = 1') }]);
    });

    it.each([['CR LF', '\r\n'], ['CR', '\r'], ['U+2028', '\u2028']])('ends with its line in a hole of a file whose lines end in %s', (_name, lineEnd) =>
    {
        expect(mounted(page('<p>{ // note\n        name }</p>').replaceAll('\n', lineEnd))).toContain('<p>a</p>');
        expect(mounted(page('<p>b{ // note\n        }</p>').replaceAll('\n', lineEnd))).toContain('<p>b</p>');
    });

    it('leaves a handler that may be false beside a binding', () =>
    {
        const typed = (handler: string): string => mounted(`${ page(`<Field bind:value={ name } onInput={ ${ handler } } />`) }const given = { none: false };\n`);
        expect(typed('given.none /* none for now */')).toBe(typed('given.none'));
        expect(typed('given.none')).toContain('<output>typed</output>');
        // Without a comment the path is written as its author did.
        expect(generateModule(page('<input bind:value={ name } onInput={ box . onselect } />'), 'Page.azeroth').code).toContain('$handler.call(box , $event)');
    });
});
