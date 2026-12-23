// @vitest-environment happy-dom
//
// What a value is written as, asked of every writer of the runtime: h(), the server's string, the page hydrated from that
// string, and an update of either. A row states the answer once. What an element does with its attribute, such as a drag,
// is seen in a browser only: the browser tests of the compiler look there.
import { describe, it, expect } from 'vitest';
import { createSignal, h, hydrate, render, renderToString } from 'azerothjs';
import { attributeText } from 'azerothjs/semantics';

type Row = readonly [tag: string, name: string, value: unknown, text: string | null];

/** The ARIA attributes whose values in WAI-ARIA 1.2 include true and false. */
const ARIA_WORDS = [
    'atomic', 'busy', 'checked', 'current', 'disabled', 'expanded', 'grabbed', 'haspopup', 'hidden', 'invalid', 'modal', 'multiline',
    'multiselectable', 'pressed', 'readonly', 'required', 'selected'
].map(name => `aria-${ name }`);

/** The other ARIA attributes: names, numbers, ids and words of their own. */
const ARIA_TEXTS = [
    'activedescendant', 'autocomplete', 'colcount', 'colindex', 'colspan', 'controls', 'describedby', 'details', 'dropeffect',
    'errormessage', 'flowto', 'keyshortcuts', 'label', 'labelledby', 'level', 'live', 'orientation', 'owns', 'placeholder', 'posinset',
    'relevant', 'roledescription', 'rowcount', 'rowindex', 'rowspan', 'setsize', 'sort', 'valuemax', 'valuemin', 'valuenow', 'valuetext'
].map(name => `aria-${ name }`);

const ROWS: Row[] = [
    ...['draggable', 'translate', 'aria-pressed', 'aria-label', 'hidden', 'title']
        .flatMap((name): Row[] => [['div', name, null, null], ['div', name, undefined, null]]),

    // The words of HTML. Firefox reads an empty spellcheck or translate as "what the parent says", so true is written out there.
    ['img', 'draggable', false, 'false'], ['img', 'draggable', true, 'true'], ['a', 'draggable', false, 'false'],
    ['div', 'contenteditable', false, 'false'], ['div', 'contenteditable', true, ''],
    ['input', 'spellcheck', false, 'false'], ['input', 'spellcheck', true, 'true'],
    ['input', 'writingsuggestions', false, 'false'], ['input', 'writingsuggestions', true, ''],
    ['div', 'translate', false, 'no'], ['div', 'translate', true, 'yes'],
    ['input', 'autocorrect', false, 'off'], ['input', 'autocorrect', true, 'on'],
    // HTML reads attribute names in any case.
    ['div', 'contentEditable', false, 'false'], ['input', 'spellCheck', true, 'true'],
    // Only a boolean is looked up. A text and a number are what they are.
    ['img', 'draggable', 'false', 'false'], ['div', 'contenteditable', 'plaintext-only', 'plaintext-only'], ['div', 'translate', 'no', 'no'],
    ['div', 'translate', '', ''], ['div', 'translate', 0, '0'],

    // The words of ARIA, on every element.
    ...ARIA_WORDS.flatMap((name): Row[] => [['div', name, false, 'false'], ['div', name, true, 'true']]),
    ['button', 'aria-pressed', 'mixed', 'mixed'], ['button', 'Aria-Pressed', false, 'false'],
    ['svg', 'aria-hidden', false, 'false'], ['math', 'aria-hidden', true, 'true'], ['x-card', 'aria-busy', false, 'false'],
    // The other ARIA attributes have no word for a boolean.
    ...ARIA_TEXTS.map((name): Row => ['div', name, false, null]),
    ['button', 'aria-label', true, ''], ['button', 'aria-label', 'false', 'false'], ['div', 'aria-valuenow', 0, '0'],

    // Every other attribute is there or not. "false" would hide the element, open a popover, or stand for no autofill.
    ['div', 'hidden', true, ''], ['div', 'hidden', false, null], ['div', 'popover', false, null], ['input', 'autocomplete', false, null],
    ['img', 'crossorigin', false, null], ['div', 'data-x', false, null], ['div', 'data-x', true, ''], ['div', 'data-x', NaN, 'NaN'],
    ['div', 'title', { toString: () => 'text' }, 'text'], ['div', 'title', ['a', 'b'], 'a,b'],

    // A custom or a foreign element defines its own attributes.
    ['x-card', 'draggable', false, null], ['x-card', 'draggable', true, ''], ['svg', 'translate', false, null], ['svg', 'draggable', true, '']
];

const label = ([tag, name, value, text]: Row): string =>
    `<${ tag } ${ name }={ ${ typeof value === 'string' ? `'${ value }'` : String(value) } }> is ${ text === null ? 'no attribute' : `"${ text }"` }`;

describe('a value is written as the same text by every writer', () =>
{
    it.each(ROWS.map((row): [string, Row] => [label(row), row]))('%s', (_label, [tag, name, value, text]) =>
    {
        expect(attributeText(name, value, tag)).toBe(text);

        expect(h(tag, { [name]: value }).getAttribute(name), 'h()').toBe(text);

        const html = renderToString(() => h(tag, { [name]: value }));
        expect(html, 'the string').toBe(html.replace(/^<[^>]*>/, text === null ? `<${ tag }>` : `<${ tag } ${ name }="${ text }">`));

        const served = document.createElement('div');
        served.innerHTML = html;
        const node = served.firstElementChild as Element;
        hydrate(() => h(tag, { [name]: value }), served);
        expect(served.firstElementChild, 'the served node is kept').toBe(node);
        expect(node.getAttribute(name), 'hydrated').toBe(text);

        for (const mount of [render, hydrate])
        {
            const [get, set] = createSignal<unknown>('before');
            const app = (): HTMLElement => h(tag, { [name]: () => get() });
            const host = document.createElement('div');
            host.innerHTML = mount === hydrate ? renderToString(app) : '';
            mount(app, host);
            set(() => value);
            expect((host.firstElementChild as Element).getAttribute(name), 'updated').toBe(text);
        }
    });
});
