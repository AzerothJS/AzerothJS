// @vitest-environment happy-dom
//
// What a value is written as, asked of every writer of the runtime: h(), the server's string, the page hydrated from that
// string, and an update of either. A row states the answer once. What an element does with its attribute, such as a drag,
// is seen in a browser only: the browser tests of the compiler look there.
import { describe, it, expect, vi } from 'vitest';
import { createSignal, h, hydrate, render, renderToString } from 'azerothjs';
import { setProp } from 'azerothjs/internal';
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

/** The boolean attributes of the HTML standard that are written as attributes, and `hidden`, whose property takes a boolean. */
const PRESENT = [
    'allowfullscreen', 'alpha', 'async', 'autofocus', 'autoplay', 'controls', 'customelementregistry', 'default', 'defer', 'formnovalidate',
    'headingreset', 'hidden', 'inert', 'ismap', 'itemscope', 'loop', 'multiple', 'muted', 'nomodule', 'novalidate', 'open', 'playsinline',
    'readonly', 'required', 'reversed', 'shadowrootclonable', 'shadowrootcustomelementregistry', 'shadowrootdelegatesfocus',
    'shadowrootserializable', 'switch'
];

const ROWS: Row[] = [
    ...['draggable', 'translate', 'aria-pressed', 'aria-label', 'hidden', 'title', 'disabled']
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

    // A boolean attribute is on while it is there. No number that is false switches it on, as in `hidden={ row.done }`.
    ...PRESENT.flatMap((name): Row[] => [['div', name, true, ''], ['div', name, false, null], ['div', name, 0, null], ['div', name, NaN, null], ['div', name, '', '']]),
    ['div', 'hidden', 0n, null], ['div', 'hidden', 1, '1'], ['div', 'hidden', 'until-found', 'until-found'], ['input', 'readOnly', 0, null],
    ['x-card', 'hidden', 0, '0'], ['svg', 'hidden', 0, '0'],

    // The three the browser takes as properties count a value by its truth, so the empty text is off as well.
    ...[['input', 'disabled'], ['input', 'checked'], ['option', 'selected'], ['a', 'disabled'], ['div', 'checked']].flatMap(([tag, name]): Row[] => [
        [tag as string, name as string, true, ''], [tag as string, name as string, false, null], [tag as string, name as string, 0, null],
        [tag as string, name as string, NaN, null], [tag as string, name as string, '', null], [tag as string, name as string, null, null]
    ]),
    ['input', 'disabled', ['a', 'b'], ''], ['input', 'checked', { a: 1 }, ''], ['a', 'disabled', ['a', 'b'], ''],
    ['input', 'disabled', 'disabled', 'disabled'], ['input', 'disabled', 1, '1'], ['a', 'disabled', 'false', 'false'], ['input', 'checked', 'false', 'false'],

    // A value is data where HTML has it for a text, so a boolean is its text.
    ...['input', 'option', 'button'].flatMap((tag): Row[] => [
        [tag, 'value', null, null], [tag, 'value', undefined, null], [tag, 'value', false, 'false'], [tag, 'value', true, 'true'],
        [tag, 'value', 0, '0'], [tag, 'value', NaN, 'NaN'], [tag, 'value', '', ''], [tag, 'value', 'x', 'x']
    ]),
    // On a list item and a bar it is a number, which NaN, Infinity and a boolean are not. Without one a bar shows no progress yet.
    ...['li', 'progress', 'meter'].flatMap((tag): Row[] => [
        [tag, 'value', null, null], [tag, 'value', undefined, null], [tag, 'value', false, null], [tag, 'value', true, ''], [tag, 'value', NaN, null],
        [tag, 'value', Infinity, null], [tag, 'value', -Infinity, null],
        [tag, 'value', 0, '0'], [tag, 'value', 3, '3']
    ]),
    ['div', 'value', 5, '5'], ['div', 'value', false, null], ['div', 'value', NaN, 'NaN'], ['input', 'VALUE', false, 'false'],

    // Every other attribute is there or not. "false" would open a popover, or stand for no autofill.
    ['div', 'popover', false, null], ['input', 'autocomplete', false, null], ['div', 'tabindex', 0, '0'],
    ['img', 'crossorigin', false, null], ['div', 'data-x', false, null], ['div', 'data-x', true, ''], ['div', 'data-x', NaN, 'NaN'],
    ['div', 'title', { toString: () => 'text' }, 'text'], ['div', 'title', ['a', 'b'], 'a,b'],

    // A custom or a foreign element defines its own attributes.
    ['x-card', 'draggable', false, null], ['x-card', 'draggable', true, ''], ['svg', 'translate', false, null], ['svg', 'draggable', true, '']
];

const label = ([tag, name, value, text]: Row): string =>
    `<${ tag } ${ name }={ ${ typeof value === 'string' ? `'${ value }'` : String(value) } }> is ${ text === null ? 'no attribute' : `"${ text }"` }`;

/** Whether the element holds the state in a property, which a client render assigns without the attribute. */
const live = (tag: string, name: string): boolean => (tag === 'input' && name === 'checked') || (tag === 'option' && name === 'selected');

/** What the element says: the attribute, or the state its property holds. A text field shows no value as an empty one. */
function said(el: Element, name: string): string | null
{
    if (live(el.localName, name))
    {
        return (el as unknown as Record<string, unknown>)[name] === true ? 'on' : null;
    }
    return el.localName === 'input' && name === 'value' ? (el as HTMLInputElement).value : el.getAttribute(name);
}

describe('a value is written as the same text by every writer', () =>
{
    it.each(ROWS.map((row): [string, Row] => [label(row), row]))('%s', (_label, [tag, name, value, text]) =>
    {
        expect(attributeText(name, value, tag)).toBe(text);

        const state = live(tag, name) && text !== null ? 'on' : tag === 'input' && name === 'value' ? text ?? '' : text;
        expect(said(h(tag, { [name]: value }), name), 'h()').toBe(state);

        const html = renderToString(() => h(tag, { [name]: value }));
        expect(html, 'the string').toBe(html.replace(/^<[^>]*>/, text === null ? `<${ tag }>` : `<${ tag } ${ name }="${ text }">`));

        const served = document.createElement('div');
        served.innerHTML = html;
        const node = served.firstElementChild as Element;
        hydrate(() => h(tag, { [name]: value }), served);
        expect(served.firstElementChild, 'the served node is kept').toBe(node);
        expect(said(node, name), 'hydrated').toBe(state);

        for (const mount of [render, hydrate])
        {
            const [get, set] = createSignal<unknown>('before');
            const app = (): HTMLElement => h(tag, { [name]: () => get() });
            const host = document.createElement('div');
            host.innerHTML = mount === hydrate ? renderToString(app) : '';
            mount(app, host);
            set(() => value);
            expect(said(host.firstElementChild as Element, name), 'updated').toBe(state);
        }
    });
});

describe('an object that has no text', () =>
{
    it.each([['button', 'disabled'], ['input', 'checked'], ['option', 'selected']])('counts by its truth on <%s %s>', (tag, name) =>
    {
        const groups: unknown = Object.create(null);
        expect((h(tag, { [name]: groups }) as unknown as Record<string, unknown>)[name]).toBe(true);
        expect(renderToString(() => h(tag, { [name]: groups }))).toContain(`${ name }=""`);
    });
});

describe('an element that defines its own properties', () =>
{
    it.each(['value', 'checked', 'selected', 'disabled'])('gets %s as it was given, and no attribute', (name) =>
    {
        for (const tag of ['x-field', 'svg'])
        {
            const given = { some: 'object' };
            const el = h(tag, { [name]: given });
            expect((el as unknown as Record<string, unknown>)[name]).toBe(given);
            expect(el.hasAttribute(name)).toBe(false);
        }
    });
});

describe('a control the person has changed', () =>
{
    it('gets its state from the next update, which its attribute alone would not give it', () =>
    {
        const [on, setOn] = createSignal<unknown>(false, { equals: () => false });
        const box = h('input', { type: 'checkbox', checked: () => on() }) as HTMLInputElement;
        const list = h('select', { multiple: true }, h('option', { selected: () => on() }, 'a')) as HTMLSelectElement;
        const option = list.options[0] as HTMLOptionElement;
        for (const value of [false, 0, true, 1])
        {
            box.checked = !value;
            option.selected = !value;
            setOn(value);
            expect([box.checked, option.selected], String(value)).toEqual([Boolean(value), Boolean(value)]);
        }
    });
});

describe('a stylesheet', () =>
{
    it('is switched by its property, as the element has no such attribute', () =>
    {
        for (const [value, off] of [[true, true], ['x', true], [0, false], ['', false], [undefined, false]])
        {
            const sheet = document.createElement('style');
            const given = vi.fn();
            Object.defineProperty(sheet, 'disabled', { set: given });
            setProp(sheet, 'disabled', value);
            expect([given.mock.calls, sheet.hasAttribute('disabled')]).toEqual([[[off]], false]);
        }
    });
});

describe('an update of src', () =>
{
    /** The texts written to `name` of an element while `ids` go through it, each in an object of its own. */
    function written(tag: string, name: string, ids: readonly (number | null)[], props: Record<string, unknown> = {}, served = false): string[]
    {
        const [item, setItem] = createSignal<{ id: number | null }>({ id: 1 });
        const app = (): HTMLElement => h(tag, { ...props, [name]: () => (item().id === null ? null : `/x?${ item().id }`) });
        const host = document.createElement('div');
        host.innerHTML = served ? renderToString(app) : '';
        (served ? hydrate : render)(app, host);
        const el = host.firstElementChild as Element;
        const seen: string[] = [];
        const set = el.setAttribute.bind(el);
        el.setAttribute = (key: string, value: string): void =>
        {
            seen.push(value);
            set(key, value);
        };
        ids.forEach(id => setItem({ id }));
        return seen;
    }

    it('writes nothing where the text is the same, so nothing loads again', () =>
    {
        for (const served of [false, true])
        {
            for (const tag of ['iframe', 'audio', 'img'])
            {
                expect(written(tag, 'src', [1, 1, 2, 2, 1], {}, served), tag).toEqual(['/x?2', '/x?1']);
                expect(written(tag, 'src', [1, 2], { onLoad: () => undefined, onLoadedData: () => undefined }, served), tag).toEqual(['/x?2']);
            }
            expect(written('iframe', 'src', [null, null, 1], {}, served)).toEqual(['/x?1']);
        }
    });

    it('writes any other attribute, and the src of a custom element, each time', () =>
    {
        expect(written('p', 'title', [1, 2])).toEqual(['/x?1', '/x?2']);
        expect(written('x-player', 'src', [1, 2])).toEqual(['/x?1', '/x?2']);
    });

    it('is the same for a compiled binding', () =>
    {
        const frame = document.createElement('iframe');
        setProp(frame, 'src', '/a');
        let sets = 0;
        frame.setAttribute = (): void =>
        {
            sets += 1;
        };
        setProp(frame, 'src', '/a');
        setProp(frame, 'src', () => '/a');
        expect(sets).toBe(0);
        setProp(frame, 'src', '/b');
        expect(sets).toBe(1);
    });
});

describe('the value of a <data> and an <output>', () =>
{
    it.each(['data', 'output'])('is a text on <%s>, so a boolean is its text', (tag) =>
    {
        expect([true, false, null, '', NaN].map((value) => attributeText('value', value, tag))).toEqual(['true', 'false', null, '', 'NaN']);
        const el = h(tag, { value: false }) as HTMLDataElement;
        expect(el.value).toBe('false');
    });
});

describe('no value', () =>
{
    it('leaves a checkbox what it posts without one, and an option its text', () =>
    {
        for (const value of [null, undefined])
        {
            const box = h('input', { type: 'checkbox', value }) as HTMLInputElement;
            const option = h('option', { value }, 'Any') as HTMLOptionElement;
            expect([box.hasAttribute('value'), box.value, option.hasAttribute('value'), option.value]).toEqual([false, 'on', false, 'Any']);
        }
    });

    it('takes a value away again', () =>
    {
        const [get, set] = createSignal<string | undefined>('a');
        const option = h('option', { value: () => get() }, 'Any') as HTMLOptionElement;
        const box = h('input', { type: 'checkbox', value: () => get() }) as HTMLInputElement;
        const field = h('input', { value: () => get() }) as HTMLInputElement;
        const seen = (): string[] => [option.value, box.value, field.value];
        expect(seen()).toEqual(['a', 'a', 'a']);
        set(undefined);
        expect(seen()).toEqual(['Any', 'on', '']);
        set('b');
        expect(seen()).toEqual(['b', 'b', 'b']);
    });

    it('is no text in a textarea, and no content', () =>
    {
        for (const value of [null, undefined])
        {
            expect((h('textarea', { value }) as HTMLTextAreaElement).value).toBe('');
            expect(renderToString(() => h('textarea', { value }))).toBe('<textarea></textarea>');
            expect(h('p', { innerHTML: value }).innerHTML).toBe('');
            expect(h('p', { textContent: value }).textContent).toBe('');
        }
    });
});

describe('a multiple select', () =>
{
    const served = (multiple: unknown): number => (renderToString(() => h('select', { multiple, value: ['a', 'c'] },
        h('option', {}, 'a'), h('option', {}, 'b'), h('option', {}, 'c'))).match(/selected=""/g) ?? []).length;

    it('is served with every wanted option selected, however the attribute says so', () =>
    {
        expect([true, '', 'multiple', 1].map(served)).toEqual([2, 2, 2, 2]);
        expect([false, null, 0].map(served)).toEqual([0, 0, 0]);
    });
});
