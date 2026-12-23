// @vitest-environment happy-dom
//
// Text in markup says what the same text says in an HTML file. What only a browser's own parser shows is in
// browser/markup-text.test.mjs.
import { afterEach, describe, expect, it } from 'vitest';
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
