// @vitest-environment node
//
// The shared language vocabulary's own invariants. Every backend consumes these facts, so
// the facts themselves carry the contracts: classifier round-trips, the pinned delegated
// event set, and the name-domain boundaries.
import { describe, it, expect } from 'vitest';
import { h, renderToString } from 'azerothjs';
import {
    DELEGATED_EVENTS,
    hostEventType,
    isReservedHostAttribute,
    isEventNamespace,
    canonicalHandlerName,
    reservedHostAttributeMessage,
    attributeText,
    markupValue,
    ATTRIBUTES,
    bindWriteBack,
    CONTENT_PROPERTIES,
    VOID_ELEMENTS,
    contentModel,
    hostChildContext,
    resolveMarkupContext,
    leadingNewlinePad,
    escapeText,
    escapeAttr,
    normalizeLineBreaks,
    textValue,
    isTextValueProperty,
    isChildResolvedProperty,
    isDelegatedEvent,
    BUILTIN_COMPONENTS,
    BUILTIN_SET,
    isComponentTag,
    isTagName,
    isFactoryProp,
    isBindingAttr
} from 'azerothjs/semantics';

describe('hostEventType - the one handler classifier', () =>
{
    it('classifies handler-form names to their lowercase event type', () =>
    {
        expect(hostEventType('onClick')).toBe('click');
        expect(hostEventType('onMouseDown')).toBe('mousedown');
        expect(hostEventType('onDblClick')).toBe('dblclick');
    });

    it('returns null for everything outside handler form', () =>
    {
        expect(hostEventType('onclick')).toBeNull();
        expect(hostEventType('online')).toBeNull();
        expect(hostEventType('on')).toBeNull();
        expect(hostEventType('ONCLICK')).toBeNull();
        expect(hostEventType('title')).toBeNull();
    });

    it('round-trips through canonicalHandlerName for every lowercase type', () =>
    {
        for (const type of ['click', 'dblclick', 'paste', 'pointercancel', 'x'])
        {
            expect(hostEventType(canonicalHandlerName(type))).toBe(type);
        }
    });
});

describe('the reserved namespace', () =>
{
    it('is exactly the on* family minus handler form', () =>
    {
        for (const name of ['onclick', 'once', 'ONCLICK', 'oNcLiCk', 'onward-link', 'on'])
        {
            expect(isEventNamespace(name)).toBe(true);
            expect(isReservedHostAttribute(name)).toBe(true);
        }
        for (const name of ['onClick', 'on-retry', 'onX'])
        {
            expect(isEventNamespace(name)).toBe(true);
            expect(isReservedHostAttribute(name)).toBe(false);
        }
        expect(isEventNamespace('title')).toBe(false);
        expect(isReservedHostAttribute('title')).toBe(false);
    });

    it('the rule text carries the mechanical camelCase repair when one exists', () =>
    {
        expect(reservedHostAttributeMessage('onpaste')).toContain('onPaste');
        expect(reservedHostAttributeMessage('ONCLICK')).toContain('onClick');
        expect(reservedHostAttributeMessage('on')).toContain('data-');
    });
});

describe('the delegated event set', () =>
{
    it('isDelegatedEvent mirrors the set', () =>
    {
        expect(isDelegatedEvent('click')).toBe(true);
        expect(isDelegatedEvent('focus')).toBe(false);
        expect(isDelegatedEvent('scroll')).toBe(false);
    });

    it('holds the documented bubbling types, each a lowercase host event type', () =>
    {
        expect([...DELEGATED_EVENTS]).toEqual([
            'click', 'dblclick', 'contextmenu',
            'input', 'change',
            'keydown', 'keyup', 'keypress',
            'mousedown', 'mouseup', 'mousemove', 'mouseover', 'mouseout',
            'pointerdown', 'pointerup', 'pointermove',
            'touchstart', 'touchend', 'touchmove'
        ]);
        for (const type of DELEGATED_EVENTS)
        {
            expect(hostEventType(canonicalHandlerName(type))).toBe(type);
        }
    });
});

describe('what a value is written as', () =>
{
    // The writers are held to these answers in renderer/attribute-values.spec.ts.
    it('asks the element for its namespace only about a boolean on an attribute that has words', () =>
    {
        let asked = 0;
        const place = {
            get namespaceURI(): string
            {
                asked += 1;
                return 'http://www.w3.org/1999/xhtml';
            }
        };
        const all: [string, unknown][] = [
            ['title', 'x'], ['draggable', 'false'], ['draggable', null], ['tabindex', 0], ['hidden', true], ['hidden', false], ['disabled', true], ['disabled', 1],
            ['aria-busy', true], ['value', 'x'], ['value', 1]
        ];
        expect(all.map(([name, value]) => attributeText(name, value, 'div', place))).toEqual(['x', 'false', null, '0', '', null, '', '1', 'true', 'x', '1']);
        expect(asked).toBe(0);
        expect(attributeText('draggable', false, 'x-card', place)).toBeNull();
        expect(asked).toBe(0);
        expect(attributeText('draggable', false, 'div', place)).toBe('false');
        expect(asked).toBe(1);
        expect(attributeText('hidden', 0, 'div', place)).toBeNull();
        expect(asked).toBe(2);
    });

    it('leaves the words of HTML to HTML elements', () =>
    {
        expect((['html', 'svg', 'math'] as const).map(namespace => attributeText('draggable', false, 'mi', namespace))).toEqual(['false', null, null]);
        expect((['html', 'svg', 'math'] as const).map(namespace => attributeText('aria-hidden', false, 'mi', namespace))).toEqual(['false', 'false', 'false']);
    });

    it('takes a bare attribute for true, in its word, and a text in quotes for itself', () =>
    {
        expect(['draggable', 'translate', 'contenteditable', 'hidden', 'aria-pressed', 'aria-label'].map(name => markupValue(name, true, 'p')))
            .toEqual(['true', 'yes', true, true, 'true', true]);
        expect(markupValue('draggable', true, 'g', 'svg')).toBe(true);
        expect(['', 'no', 'x'].map(written => markupValue('translate', written, 'p'))).toEqual(['', 'no', 'x']);
        // In quotes the empty text is HTML's own, where a value of '' is off.
        expect(['disabled', 'checked', 'selected', 'hidden'].map(name => markupValue(name, '', 'input'))).toEqual([true, true, true, '']);
        expect([markupValue('disabled', 'disabled', 'input'), markupValue('disabled', '', 'x-field')]).toEqual(['disabled', '']);
        // A bare value is empty, as in HTML, where it is a text.
        expect(['input', 'oPtion', 'textarea', 'li', 'div', 'x-field'].map(tag => markupValue('value', true, tag))).toEqual(['', '', '', true, true, true]);
    });
});

describe('write-back, content, and property facts', () =>
{
    it('checked writes back on change; everything else on input', () =>
    {
        expect(bindWriteBack('checked')).toEqual({ event: 'change', callback: 'onChange' });
        expect(bindWriteBack('value')).toEqual({ event: 'input', callback: 'onInput' });
    });

    it('the table knows the content properties', () =>
    {
        expect([...ATTRIBUTES].filter(([, row]) => row.value === 'content').map(([name]) => name)).toEqual([...CONTENT_PROPERTIES]);
    });

    it('the void set carries the HTML table', () =>
    {
        expect(VOID_ELEMENTS.has('input')).toBe(true);
        expect(VOID_ELEMENTS.has('div')).toBe(false);
    });

    it('selects the parsing context for MathML integration children', () =>
    {
        const text = hostChildContext('mi', 'math');
        const annotation = hostChildContext('annotation-xml', 'math', 'text/plain');
        expect(resolveMarkupContext(text, 'style')).toBe('html');
        expect(resolveMarkupContext(text, 'mglyph')).toBe('math');
        expect(resolveMarkupContext(text, 'malignmark')).toBe('math');
        expect(resolveMarkupContext(annotation, 'svg')).toBe('html');
        expect(resolveMarkupContext(annotation, 'style')).toBe('math');
        expect(hostChildContext('annotation-xml', 'math', 'APPLICATION/XHTML+XML')).toBe('html');
    });

    it('one content-model table names how the parser reads each element, in any case', () =>
    {
        expect(['script', 'style'].map(contentModel)).toEqual(['raw-text', 'raw-text']);
        expect(['textarea', 'title'].map(contentModel)).toEqual(['escapable-raw-text', 'escapable-raw-text']);
        expect(['iframe', 'noembed', 'noframes', 'xmp'].map(contentModel))
            .toEqual(['raw-text-parsed', 'raw-text-parsed', 'raw-text-parsed', 'raw-text-parsed']);
        expect(contentModel('noscript')).toBe('server-only');
        expect(['TEXTAREA', 'textArea', 'tiTle', 'sTyle', 'noScript', 'xMp'].map(contentModel))
            .toEqual(['escapable-raw-text', 'escapable-raw-text', 'escapable-raw-text', 'raw-text', 'server-only', 'raw-text-parsed']);
        expect(['div', 'textPath', 'pre'].map(contentModel)).toEqual([null, null, null]);
    });

    it('a textarea value is its text, disjoint from the select rule', () =>
    {
        expect(isTextValueProperty('value', 'textarea')).toBe(true);
        expect(isTextValueProperty('value', 'textArea')).toBe(true);
        expect(isTextValueProperty('value', 'input')).toBe(false);
        expect(isTextValueProperty('defaultValue', 'textarea')).toBe(false);
        expect(isChildResolvedProperty('value', 'select')).toBe(true);
        for (const tag of ['textarea', 'select', 'input', 'option'])
        {
            expect(isTextValueProperty('value', tag) && isChildResolvedProperty('value', tag)).toBe(false);
        }
    });

    it('textValue is no text for no value, and the text of any other', () =>
    {
        expect([null, undefined, false, 0, 'x', ['a', 'b']].map(textValue)).toEqual(['', '', 'false', '0', 'x', 'a,b']);
    });

    it('leadingNewlinePad answers content that starts with a line break or a reference that can be one, after the tags whose first LF is dropped', () =>
    {
        for (const tag of ['textarea', 'pre', 'listing', 'textArea', 'PRE'])
        {
            expect(['\nx', '\rx', '\n', '&#10;x', '&#xA;x', '&NewLine;x', '&#13;x'].map((html) => leadingNewlinePad(tag, html)), tag).toEqual(Array(7).fill('\n'));
            expect(['x', ' \n', '', '<b>\n</b>', '<!--[-->\n', '&amp;', '&lt;b&gt;'].map((html) => leadingNewlinePad(tag, html)), tag).toEqual(Array(7).fill(''));
        }
        expect(['title', 'div', 'xmp', 'present', 'x-pre'].map((tag) => leadingNewlinePad(tag, '\nx'))).toEqual(['', '', '', '', '']);
        // Inside <svg> and <math> it is no field, and nothing is dropped.
        expect((['html', 'svg', 'math'] as const).map((namespace) => leadingNewlinePad('textarea', '\nx', namespace))).toEqual(['\n', '', '']);
    });

    it('escapeText and escapeAttr write each CR as a reference and leave line feeds, so a leading CR gets the pad', () =>
    {
        for (const escape of [escapeText, escapeAttr])
        {
            expect(['a\rb', 'a\r\nb', '\r\r', 'a\nb', ''].map(escape)).toEqual(['a&#13;b', 'a&#13;\nb', '&#13;&#13;', 'a\nb', '']);
        }
        expect(leadingNewlinePad('textarea', escapeText('\rx'))).toBe('\n');
    });

    it('normalizeLineBreaks reads each CRLF and each lone CR as LF and leaves everything else', () =>
    {
        expect(['a\r\nb', 'a\rb', '\r\r\n', '\n\r', 'a\nb', 'a&#13;b', ''].map(normalizeLineBreaks))
            .toEqual(['a\nb', 'a\nb', '\n\n', '\n\n', 'a\nb', 'a&#13;b', '']);
    });
});

describe('tag domain and builtins', () =>
{
    it('capitalized or dotted tags are components; the rest are hosts', () =>
    {
        expect(isComponentTag('Show')).toBe(true);
        expect(isComponentTag('Foo.Bar')).toBe(true);
        expect(isComponentTag('div')).toBe(false);
        expect(isComponentTag('my-widget')).toBe(false);
    });

    it('classifies the edges an inline copy gets wrong', () =>
    {
        // Every re-implementation of this rule found in the tree tested `/^[A-Z]/` or
        // its `/^[a-z]/` inverse, which answer differently from the owner on a tag that
        // starts with neither. Pinned here so the next copy fails a test instead of
        // splitting the compiler, the runtime and the parser three ways.
        expect(isComponentTag('')).toBe(false);
        expect(isComponentTag('_private')).toBe(false);
        expect(isComponentTag('9lives')).toBe(false);
        // A dotted tag is a component whatever its first character.
        expect(isComponentTag('ns.widget')).toBe(true);
    });

    it('a component is called by an identifier or a dotted path', () =>
    {
        for (const tag of ['Widget', 'Ui.Widget', 'ui.Widget', 'a.b.c', '_.x', '$.x', 'My$Widget', 'My_Widget', 'X1'])
        {
            expect(isTagName(tag, true), tag).toBe(true);
        }
        for (const tag of ['', 'My-Widget', 'Ui.', '.Ui', 'Ui..x', 'Ui.1', 'ui.my-widget', 'my-ui.x', 'Svg:Rect', '1X', 'A b', 'A\n', '\u00c9cole'])
        {
            expect(isTagName(tag, true), tag).toBe(false);
        }
    });

    it('an element name is one the server writes as a tag, and no other', () =>
    {
        const NAMES = ['div', 'h1', 'my-widget', 'x-', 'my_widget', 'MY-WIDGET', 'svg:rect', 'a.b'];
        const REFUSED = ['', '$x', '_x', 'a$b', '1a', '-a', ':a', 'a b', 'a>', 'a/', 'a=b', 'a"', 'a\n', 'caf\u00e9'];
        expect([...NAMES, ...REFUSED].filter((tag) => isTagName(tag, false))).toEqual(NAMES);
        for (const tag of NAMES)
        {
            expect(renderToString(() => h(tag, null)), tag).toBe(`<${ tag }></${ tag }>`.toLowerCase());
        }
        for (const tag of REFUSED)
        {
            expect(() => renderToString(() => h(tag, null)), tag).toThrow('refusing to render');
        }
    });

    it('the builtin list and its Set form agree, with no duplicates', () =>
    {
        expect(BUILTIN_SET.size).toBe(BUILTIN_COMPONENTS.length);
        for (const tag of ['Show', 'For', 'Switch', 'Match', 'Portal', 'Dynamic', 'Suspense', 'ErrorBoundary', 'Transition', 'Outlet'])
        {
            expect(BUILTIN_SET.has(tag)).toBe(true);
        }
        expect(BUILTIN_SET.has('Counter')).toBe(false);
    });

    it('factory props belong to the component contract, not the prop name', () =>
    {
        expect(isFactoryProp('Show', 'fallback')).toBe(true);
        expect(isFactoryProp('Dynamic', 'component')).toBe(true);
        expect(isFactoryProp('Routes', 'fallback')).toBe(true);
        expect(isFactoryProp('Card', 'fallback')).toBe(false);
    });

    it('binding attrs belong to the component contract, not the attribute name', () =>
    {
        expect(isBindingAttr('Show', 'let')).toBe(true);
        expect(isBindingAttr('Match', 'let')).toBe(true);
        expect(isBindingAttr('For', 'let')).toBe(true);
        expect(isBindingAttr('For', 'index')).toBe(true);

        // `index` narrows nothing outside a row, and a user component's `let` is a prop.
        expect(isBindingAttr('Show', 'index')).toBe(false);
        expect(isBindingAttr('Transition', 'let')).toBe(false);
        expect(isBindingAttr('Card', 'let')).toBe(false);
    });
});
