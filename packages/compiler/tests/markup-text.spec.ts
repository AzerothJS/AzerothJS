// @vitest-environment happy-dom
//
// Text in markup says what the same text says in an HTML file. What only a browser's own parser shows is in
// browser/markup-text.test.mjs.
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { generateModule } from '../src/codegen.ts';
import { diagnoseModule } from '../src/diagnostics.ts';
import { parseMarkup } from '../src/markup-parser.ts';
import { NAMED_REFERENCES } from '../src/named-references.ts';
import { generateVirtualCode } from '../src/project.ts';
import { quoteString } from '../src/markup-util.ts';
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

describe('a character reference', () =>
{
    it('has every name of the HTML standard that ends with a semicolon', () =>
    {
        const list = Array.from(NAMED_REFERENCES, ([name, text]) => `${ name } ${ text }`);
        expect(list).toHaveLength(2125);
        // The names and characters of https://html.spec.whatwg.org/entities.json, which the standard says will not change.
        expect(createHash('sha256').update(list.join('\n')).digest('hex')).toBe('76cb0ee2c9022cafc1851157002ace6cd5b9aefbf245626ebc96be972beb7c71');
    });

    it.each([
        ['letters with accents, arrows and signs', '&Eacute;&acirc;&rArr;&alpha;&minus;&le;&lrm;', '\u00c9\u00e2\u21d2\u03b1\u2212\u2264\u200e'],
        ['stars', '&star;&starf;&check;&cross;', '\u2606\u2605\u2713\u2717'],
        ['names with digits', '&frac12;&sup2;&there4;', '\u00bd\u00b2\u2234'],
        ['white space', '&NewLine;&Tab;&nbsp;&ZeroWidthSpace;', '\n\t\u00a0\u200b'],
        ['two characters by one name', '&NotEqualTilde;&fjlig;&ThickSpace;', '\u2242\u0338fj\u205f\u200a'],
        ['characters of markup', '&AMP;&LT;&lt;&gt;&lbrace;&amp;eacute;', '&<<>{&eacute;'],
        ['numbers', '&#65;&#x42;&#X43;&#x1F600;&#x10ffff;&#00065;', 'ABC\u{1F600}\u{10FFFF}A'],
        ['white space by its number', '&#13;&#10;&#9;&#32;', '\r\n\t '],
        ['the numbers of Windows-1252', '&#127;&#128;&#130;&#146;&#150;&#x9F;&#160;&#129;&#x8D;', '\u007f\u20ac\u201a\u2019\u2013\u0178\u00a0\u0081\u008d'],
        ['numbers without a character', '&#0;&#x0;&#xD800;&#xDFFF;&#x110000;&#99999999999999999999;', '\ufffd'.repeat(6)],
        ['nothing that is none', '&nosuch; &constructor; &toString; &; &#; &#x; &#xG; &#a; &-;', '&nosuch; &constructor; &toString; &; &#; &#x; &#xG; &#a; &-;'],
        ['nothing without its semicolon', 'AT&T ?a=1&copy=2&lang=en &eacute &#65 &amp', 'AT&T ?a=1&copy=2&lang=en &eacute &#65 &amp']
    ])('is read in text and in an attribute, for the page and for the type check: %s', (_what, written, read) =>
    {
        const { node } = parseMarkup(`<p title="${ written }">${ written }</p>`, 0);
        expect(node).toMatchObject({ attributes: [{ value: { kind: 'static', value: read } }], children: [{ kind: 'text', value: read }] });
        const source = app(`<Label text="${ written }" />`);
        const label = `Label({ text: ${ quoteString(read) } })`;
        expect(generateModule(source).code).toContain(label);
        expect(generateVirtualCode(source).code).toContain(label);
    });

    it('is the character of Windows-1252 for each number from 128 to 159', () =>
    {
        const bytes = Uint8Array.from({ length: 32 }, (_, i) => 128 + i);
        const { node } = parseMarkup(`<p>${ Array.from(bytes, (byte) => `&#${ byte };`).join('') }</p>`, 0);
        expect(node.children).toMatchObject([{ kind: 'text', value: new TextDecoder('windows-1252').decode(bytes) }]);
    });

    it.each(MODES)('is its character in the page: %s', (mode) =>
    {
        const { host } = open(compile(app('<p title="&Eacute;t&eacute;">&rArr; &star; &NotEqualTilde; &#150;<b>&fjlig;</b></p>')), mode);
        expect([host.querySelector('p')?.title, host.textContent]).toEqual(['\u00c9t\u00e9', '\u21d2 \u2606 \u2242\u0338 \u2013fj']);
    });

    it('hides no address that is refused', () =>
    {
        for (const address of ['javascript&colon;void(0)', 'java&Tab;script&#58;void(0)', '&NewLine;javascript:void(0)', 'data&colon;text/html,x'])
        {
            expect(diagnoseModule(app(`<a href="${ address }">x</a>`)).map((d) => d.code), address).toEqual(['azeroth/unsafe-url']);
        }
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
