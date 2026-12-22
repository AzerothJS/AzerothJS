// @vitest-environment happy-dom
//
// A line comment may end an expression in markup. Whatever the compiler or the projection writes after the expression
// then has to start on a line of its own.
import { describe, it, expect } from 'vitest';
import { generateModule } from '../src/codegen.ts';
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
