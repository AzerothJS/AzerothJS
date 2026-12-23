// @vitest-environment happy-dom
//
// One value in every place it can stand in markup and in every render mode. A literal the compiler folds, a variable, a
// bare attribute and a text in quotes take different ways to the page, and have to be the same attribute at the end of each.
import { describe, it, expect } from 'vitest';
import { hydrate, render, renderToString } from 'azerothjs';
import { compileComponent } from './executor.ts';

const BOX = 'component Box(props) { <section>{ props.children }</section> }';

/** Where an element can stand; `@` is the element. */
const PLACES: Record<string, string> = {
    'the top of a component': '@',
    'a Show branch': '<div><Show when={ true }>@</Show></div>',
    'a Match branch': '<div><Switch><Match when={ true }>@</Match></Switch></div>',
    'a For row': '<div><For each={ [1] } key={ (r) => r } let={ r }>@</For></div>',
    'a component\'s children': '<div><Box>@</Box></div>',
    'a hole': '<div>{ props.yes ? @ : null }</div>'
};

type Case = readonly [tag: string, given: string, name: string, text: string | null, value?: unknown];

const CASES: Case[] = [
    // A boolean is the word the attribute has for it, and a bare attribute is true. A text in quotes stays as it is.
    ['img', 'draggable={ false }', 'draggable', 'false'], ['img', 'draggable={ true }', 'draggable', 'true'],
    ['img', 'draggable={ props.v }', 'draggable', 'false', false], ['img', '{...props.v}', 'draggable', 'false', { draggable: false }],
    ['img', 'draggable', 'draggable', 'true'], ['img', 'draggable=""', 'draggable', ''], ['img', 'draggable="false"', 'draggable', 'false'],
    ['p', 'translate={ false }', 'translate', 'no'], ['p', 'translate', 'translate', 'yes'], ['p', 'translate=""', 'translate', ''],
    ['p', 'spellCheck={ true }', 'spellcheck', 'true'], ['p', 'autocorrect={ false }', 'autocorrect', 'off'],
    ['p', 'contenteditable', 'contenteditable', ''], ['p', 'contenteditable={ false }', 'contenteditable', 'false'],
    ['button', 'aria-pressed', 'aria-pressed', 'true'], ['button', 'aria-pressed={ false }', 'aria-pressed', 'false'],
    ['button', 'aria-label', 'aria-label', ''], ['button', 'aria-label={ false }', 'aria-label', null], ['button', 'aria-label={ props.v }', 'aria-label', null, false],

    // A boolean attribute is on while it is there, and off for a number that is false.
    ['p', 'hidden', 'hidden', ''], ['p', 'hidden=""', 'hidden', ''], ['p', 'hidden={ true }', 'hidden', ''], ['p', 'hidden={ "" }', 'hidden', ''],
    ['p', 'hidden={ false }', 'hidden', null], ['p', 'hidden={ 0 }', 'hidden', null], ['p', 'hidden={ props.v }', 'hidden', null, 0],

    // disabled, checked and selected count a value by its truth. In quotes the empty text is HTML's, and on.
    ['button', 'disabled', 'disabled', ''], ['button', 'disabled=""', 'disabled', ''], ['button', 'disabled="disabled"', 'disabled', 'disabled'],
    ['button', 'disabled={ 0 }', 'disabled', null], ['button', 'disabled={ props.v }', 'disabled', null, 0],
    ['button', 'disabled={ "" }', 'disabled', null], ['button', 'disabled={ props.v }', 'disabled', null, ''],
    ['input', 'type="checkbox" checked=""', 'checked', 'on'], ['input', 'type="checkbox" checked={ props.v }', 'checked', null, 0],
    ['option', 'selected=""', 'selected', 'on'], ['option', 'selected={ 0 }', 'selected', null],
    ['a', 'disabled={ props.v }', 'disabled', '', true], ['a', 'disabled={ 0 }', 'disabled', null],

    // A value is data where HTML has it for a text: a boolean is its text, and a bare one is empty.
    ['option', 'value', 'value', ''], ['option', 'value=""', 'value', ''], ['option', 'value={ false }', 'value', 'false'], ['option', 'value={ true }', 'value', 'true'],
    ['option', 'value={ props.v }', 'value', 'false', false], ['option', 'value={ null }', 'value', null], ['oPtion', 'value={ false }', 'value', 'false'],
    ['input', 'value', 'value', ''], ['input', 'value={ true }', 'value', 'true'], ['input', 'value={ false }', 'value', 'false'],
    ['input', 'value={ props.v }', 'value', 'true', true], ['input', 'value={ props.v }', 'value', '', undefined],
    ['textarea', 'value', 'value', ''], ['textarea', 'value={ props.v }', 'value', '', undefined], ['textarea', 'value={ true }', 'value', 'true'],
    ['li', 'value={ 3 }', 'value', '3'], ['li', 'value={ false }', 'value', null], ['progress', 'value={ props.v }', 'value', null, NaN], ['p', 'value={ 5 }', 'value', '5'],

    // A custom or a foreign element defines its own attributes, ARIA's apart.
    ['x-card', 'draggable={ false }', 'draggable', null], ['x-card', 'draggable', 'draggable', ''], ['x-card', 'aria-busy', 'aria-busy', 'true'],
    ['svg', 'translate={ false }', 'translate', null], ['svg', 'draggable', 'draggable', ''], ['svg', 'aria-hidden', 'aria-hidden', 'true']
];

function element([tag, given]: Case): string
{
    return `<${ tag } id="it" ${ given }${ ['img', 'input', 'textarea'].includes(tag) ? ' />' : `>x</${ tag }>` }`;
}

/** What the element says: the attribute, or the state of a control, which a client render gives no attribute. */
function said(root: ParentNode, name: string): string | null
{
    const el = root.querySelector('#it') as Element;
    const state = (el as unknown as Record<string, unknown>)[name];
    if (name === 'value' && ['input', 'textarea'].includes(el.localName))
    {
        return state as string;
    }
    return name === 'checked' || name === 'selected' ? (state === true ? 'on' : null) : el.getAttribute(name);
}

const shown = (value: unknown): string => (typeof value === 'object' || typeof value === 'string' ? JSON.stringify(value) : String(value));
const label = (row: Case): string => `<${ row[0] } ${ row[1] }>${ row.length > 4 ? ` with ${ shown(row[4]) }` : '' }`;

/** What a client render, the server and hydration make of `app`, each read by `read`. */
function everyMode<T>(app: () => HTMLElement, read: (root: ParentNode) => T): { client: T; served: T; hydrated: T }
{
    const client = document.createElement('div');
    render(app, client);
    const page = document.createElement('div');
    page.innerHTML = renderToString(app);
    const served = read(page);
    const node = page.querySelector('*');
    hydrate(app, page);
    expect(page.querySelector('*'), 'the served node is kept').toBe(node);
    return { client: read(client), served, hydrated: read(page) };
}

describe('a value in markup is the same attribute in every place and mode', () =>
{
    describe.each(Object.entries(PLACES))('%s', (_place, around) =>
    {
        it.each(CASES.map((row): [string, Case] => [label(row), row]))('%s', (_label, row) =>
        {
            const [, , name, text, value] = row;
            const component = compileComponent(`${ BOX }\ncomponent Case(props) { ${ around.replace('@', () => element(row)) } }`, 'Case');
            const app = (): HTMLElement => component({ yes: true, v: value }) as HTMLElement;
            expect(everyMode(app, root => said(root, name))).toEqual({ client: text, served: text, hydrated: text });
        });
    });

    it('says true in words inside an element that says false', () =>
    {
        const component = compileComponent(`component Note(props) {
            <form spellcheck={ props.off } translate={ false }><textarea spellcheck={ props.on } translate={ true }></textarea></form>
        }`, 'Note');
        const text = '<form spellcheck="false" translate="no"><textarea spellcheck="true" translate="yes"></textarea></form>';
        const sorted = (root: ParentNode): string => [...root.querySelectorAll('*')]
            .map(el => `${ el.localName } ${ el.getAttributeNames().sort().map(name => `${ name }="${ el.getAttribute(name) }"`).join(' ') }`).join(', ');
        const wanted = document.createElement('div');
        wanted.innerHTML = text;
        const all = everyMode(() => component({ off: false, on: true }) as HTMLElement, sorted);
        expect(all).toEqual({ client: sorted(wanted), served: sorted(wanted), hydrated: sorted(wanted) });
    });
});
