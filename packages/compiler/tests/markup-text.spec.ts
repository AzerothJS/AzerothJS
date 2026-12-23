// @vitest-environment happy-dom
//
// Text in markup says what the same text says in an HTML file. What only a browser's own parser shows is in
// browser/markup-text.test.mjs.
import { afterEach, describe, expect, it } from 'vitest';
import { generateModule } from '../src/codegen.ts';
import { diagnoseModule } from '../src/diagnostics.ts';
import { parseMarkup } from '../src/markup-parser.ts';
import { generateVirtualCode } from '../src/project.ts';
import { compile, MODES, open } from './page.ts';

/** What a markup holds, without its places in the source. */
const held = (markup: string): unknown => JSON.parse(JSON.stringify(parseMarkup(markup, 0).node, (key, value: unknown) => key === 'start' || key === 'end' ? undefined : value));

const app = (markup: string): string => `component Label(props: { text: string })
{
    <b title={ props.text }>{ props.text }</b>
}

export default component App()
{
    <main>${ markup }</main>
}
`;

afterEach(() => document.body.replaceChildren());

describe.each([['CR LF', '\r\n'], ['CR', '\r']])('a source whose lines end in %s', (_name, lineBreak) =>
{
    it.each([
        ['text', '<p>a\nb</p>'],
        ['text in a pre and in a textarea', '<div><pre>a\nb</pre><textarea>a\nb</textarea></div>'],
        ['indentation', '<div>\n    <b>x</b>\n\n    <i>y</i>\n</div>'],
        ['an attribute', '<p title="a\n  b">x</p>'],
        ['an attribute of a component', '<Label text=\'a\nb\' />'],
        ['a style', '<style>\n.a { color: red }\n</style>'],
        ['data in a script', '<script type="application/json">{\n"a": 1 }</script>'],
        ['a style in an svg', '<svg><style><![CDATA[\n.a { color: red }\n]]></style></svg>']
    ])('reads like one whose lines end in LF: %s', (_what, markup) =>
    {
        expect(held(markup.replaceAll('\n', lineBreak))).toEqual(held(markup));
    });

    it('serves and shows the same page, and checks the same text', () =>
    {
        const source = app('<p title="a\nb">c\nd</p>\n<Label text="e\nf" />\n<style>\n.g {}\n</style>');
        const other = source.replaceAll('\n', lineBreak);
        const pages = (from: string): unknown => MODES.map((mode) =>
        {
            const { host, served } = open(compile(from), mode);
            return [host.innerHTML, served];
        });
        expect(pages(other)).toEqual(pages(source));
        expect(generateVirtualCode(other).code.replaceAll(lineBreak, '\n')).toBe(generateVirtualCode(source).code);
    });

    it('quotes text beside a row on one line', () =>
    {
        const source = app('<For each={ [1] } key={ (n) => n } let={ n }>\n    &nbsp;\n    &nbsp;\n    <i>{ n }</i>\n</For>');
        const messages = (from: string): string[] => diagnoseModule(from).map((d) => d.message);
        expect(messages(source)[0]).toContain('`&nbsp; &nbsp;`');
        expect(messages(source.replaceAll('\n', lineBreak))).toEqual(messages(source));
    });
});

describe('a CR that is meant', () =>
{
    const source = app('<pre title="a&#13;b">c&#13;d<i>{ "\\re" }</i></pre>');

    it.each(MODES)('is the same in every page: %s', (mode) =>
    {
        const { host, served } = open(compile(source), mode);
        const pre = host.querySelector('pre');
        expect([pre?.title, pre?.textContent]).toEqual(['a\rb', 'c\rd\re']);
        // The parser reads a raw CR as a line feed, in the served page as in the template.
        const written = '<pre title="a&#13;b">c&#13;d<i>&#13;e</i></pre>';
        expect(served).toContain(written);
        expect(generateModule(source).code).toContain(`tmpl('<main>${ written }</main>')`);
    });
});

describe('a space other than those of ASCII', () =>
{
    const SPACES = ['\u00a0', '\u202f', '\u2003', '\u3000', '\u2028', '\ufeff'];
    const named = SPACES.map((space) => [`U+${ space.charCodeAt(0).toString(16).padStart(4, '0').toUpperCase() }`, space]);

    /** The children of an element: a text as it is, any other as its kind. */
    const children = (markup: string): string[] =>
    {
        const { node } = parseMarkup(markup, 0);
        return node.children.map((child) => child.kind === 'text' ? child.value : child.kind);
    };

    it.each(named)('is text on a line and beside other text: %s', (_name, space) =>
    {
        expect(children(`<p><b/>${ space }<b/></p>`)).toEqual(['element', space, 'element']);
        expect(children(`<p>{ a }${ space }{ b }</p>`)).toEqual(['expression', space, 'expression']);
        expect(children(`<p> ${ space } </p>`)).toEqual([` ${ space } `]);
        expect(children(`<p>a${ space }\n    ${ space }b</p>`)).toEqual([`a${ space } ${ space }b`]);
        expect(children(`<p>\n    ${ space }a\n</p>`)).toEqual([` ${ space }a `]);
    });

    it.each(named)('is indentation where it stands alone with a line break: %s', (_name, space) =>
    {
        expect(children(`<p>\n    ${ space }<b/>\n    ${ space }\n    { a }${ space }\r</p>`)).toEqual(['element', 'expression']);
    });

    it.each(['table', 'colgroup', 'thead', 'tBody', 'tfoot', 'tr'])('is dropped straight in a <%s>, typed or as a reference, as no text can stand there', (tag) =>
    {
        for (const space of [...SPACES, '&nbsp;', '&#160;', '\u00a0 &emsp;'])
        {
            expect(children(`<${ tag }>${ space }<tr/> ${ space }<tr/>${ space }</${ tag }>`), space).toEqual(['element', 'element']);
        }
        // The white space of HTML may stand there, and a word stays where it is written.
        expect(children(`<${ tag }> <tr/>&#32;<tr/>&#10;<tr/>a&nbsp;</${ tag }>`)).toEqual([' ', 'element', ' ', 'element', '\n', 'element', 'a\u00a0']);
    });

    it('is kept in a cell, a caption, an option and a <tr> of an svg', () =>
    {
        expect(['td', 'th', 'caption', 'select', 'option', 'ul', 'my-table'].map((tag) => children(`<${ tag }>\u00a0<b/>&nbsp;</${ tag }>`))).toEqual(Array(7).fill(['\u00a0', 'element', '\u00a0']));
        expect(parseMarkup('<svg><tr>\u00a0</tr></svg>', 0).node.children).toMatchObject([{ tag: 'tr', children: [{ value: '\u00a0' }] }]);
    });

    it('is no spacing that a row or a branch may lose', () =>
    {
        expect(parseMarkup('<p>\u00a0<b/> </p>', 0).node.children).toMatchObject([{ value: '\u00a0' }, { kind: 'element' }, { value: ' ', spacing: true }]);
        expect(parseMarkup('<p>\u00a0<b/> </p>', 0).node.children[0]).not.toHaveProperty('spacing');
    });

    it('leaves the ASCII ones to collapse (control)', () =>
    {
        expect(children('<p><b/> \t\f\v <b/>\n \t\f\v\r\n<b/></p>')).toEqual(['element', ' ', 'element', 'element']);
        expect(children('<p>a \t\f\v b \t\f\v\n c</p>')).toEqual(['a \t\f\v b c']);
    });

    it('keeps white space that is written as a reference (control)', () =>
    {
        expect(children('<p>&#10;a&#13;&#10; b&#9;\n    c</p>')).toEqual(['\na\r\n b\t c']);
        expect(children('<p>&#10;</p>')).toEqual(['\n']);
    });

    it.each(MODES)('shows as its reference does: %s', (mode) =>
    {
        const page = (space: string): string[] =>
        {
            const { host, served } = open(compile(app(`<p><b>a</b>${ space }<b>b</b>\n    c${ space }\n    <i>d</i></p>`)), mode);
            return [host.textContent, host.innerHTML, served];
        };
        expect(page('\u00a0')[0]).toBe('a\u00a0b c\u00a0 d');
        expect(page('\u00a0')).toEqual(page('&nbsp;'));
    });

    it.each(MODES)('changes nothing in the indentation of what takes no text: %s', (mode) =>
    {
        const page = (space: string): string[] =>
        {
            const markup = `<Switch>
    ${ space }
    <Match when={ on }><b>x</b></Match>
${ space }</Switch>
<Rows items={ [1, 2] }>
    ${ space }{ (n: number) => <li>{ n }</li> }
</Rows>
<Box>
    ${ space }
</Box>
<table><tbody>
    ${ space }<tr><td>{ on }</td>
    ${ space }<td>y</td></tr>
</tbody></table>`;
            const { host, served } = open(compile(`component Rows(props: { items: number[]; children: (n: number) => unknown }) { <ul>{ props.items.map((n) => props.children(n)) }</ul> }
component Box(props: { children?: unknown }) { <p>{ props.children ?? 'nothing' }</p> }
export default component App() { state on = 'v'; <main>${ markup }</main> }`), mode);
            return [host.innerHTML, served];
        };
        expect(page('\u00a0')).toEqual(page(''));
        expect(page('')[0]?.replace(/<!--.*?-->/g, '')).toBe('<main><b>x</b><ul><li>1</li><li>2</li></ul><p>nothing</p><table><tbody><tr><td>v</td><td>y</td></tr></tbody></table></main>');
    });
});
