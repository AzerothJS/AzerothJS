/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * The language's shared vocabulary: the single owner of every markup fact that more than one implementation consumes: the
 * compiler (lowering, diagnostics, the type-checking projection) and the runtime (h(), the SSR
 * serializer, hydration, delegation).
 * A rule defined here is defined NOWHERE else; two backends that each restate a
 * language rule can drift into assigning one program two meanings, and one module cannot.
 *
 * Zero imports by construction - this file must be consumable from any package without
 * dragging either the compiler or the renderer along.
 */

/**
 * Classifies a HOST-element attribute name as an event handler and returns the DOM event
 * type it denotes, or null when the name is not handler-form. Handler-form is `on` followed
 * by a character that is not a lowercase letter: `onClick` and `on-retry` are handler-form
 * (`click`, `-retry`); `onclick` and `online` are not.
 *
 * Component attributes never pass through this classifier - a component attribute is a
 * props-object KEY, preserved verbatim.
 *
 * @param name - The attribute or prop name.
 * @returns The lowercase DOM event type, or null when `name` is not handler-form.
 * @example
 * ```ts
 * hostEventType('onClick'); // 'click'
 * hostEventType('onclick'); // null (reserved, see isReservedHostAttribute)
 * hostEventType('online');  // null
 * ```
 */
export function hostEventType(name: string): string | null
{
    const third = name[2];
    if (name.length > 2 && name.startsWith('on') && third !== undefined && third === third.toUpperCase())
    {
        return name.slice(2).toLowerCase();
    }
    return null;
}

/** Development advice for an implicit reactive read in a fetcher's synchronous body. */
export function fetcherReadMessage(name: string): string
{
    return `[azeroth] '${ name }' read reactive data inside its fetcher. To reload when that value changes, `
        + 'include it in the fetch source, cached arguments or route inputs. For an intentional snapshot, use untrack(() => value()).';
}

/** The whole `on*` name family, case-insensitive - handler-form plus the reserved remainder. */
const EVENT_NAMESPACE = /^on/i;

/**
 * True for any name in the `on*` family, handler-form or not. This is the SSR safety
 * boundary and hydration's attribute-strip domain: a server-rendered `on*` attribute string
 * is compiled by the browser into a live handler, so no path may ever emit one.
 */
export function isEventNamespace(name: string): boolean
{
    return EVENT_NAMESPACE.test(name);
}

/**
 * True for a host attribute name that sits in the `on*` namespace WITHOUT being
 * handler-form (`onclick`, `once`, `ONCLICK`). These names are reserved: HTML compiles
 * `on*` content attributes into handlers, so they cannot "pass through as attributes",
 * and they are not handler-form, so they name no event. A program using one is rejected
 * at compile time and refused by every runtime entry point with the same rule.
 */
export function isReservedHostAttribute(name: string): boolean
{
    return isEventNamespace(name) && hostEventType(name) === null;
}

/** The mechanical camelCase repair for a reserved name, or null when none exists. */
function camelHandlerSuggestion(name: string): string | null
{
    const first = name[2];
    if (first === undefined)
    {
        return null;
    }
    const camel = `on${ first.toUpperCase() }${ name.slice(3).toLowerCase() }`;
    return camel !== name && hostEventType(camel) !== null ? camel : null;
}

/** The one rule text for a reserved host `on*` name, shared by compiler and runtime. */
export function reservedHostAttributeMessage(name: string): string
{
    const camel = camelHandlerSuggestion(name);
    const hint = camel === null
        ? 'use a data-* attribute for data'
        : `write '${ camel }' to handle the '${ hostEventType(camel) }' event, or use a data-* attribute for data`;
    return `'${ name }' - the on* namespace on host elements is reserved for event handlers; ${ hint }.`;
}

/** The one rule text for a handler-form attribute whose value is not a function. */
export function handlerValueMessage(name: string, got: string): string
{
    return `'${ name }' expects a function handler (or null/undefined/false for none); got ${ got }.`;
}

/** The one rule text for a `ref` whose value is not a callback, a createRef box, or "no ref". */
export function refValueMessage(got: string): string
{
    return `'ref' expects a callback or a createRef box (or null/undefined/false for none); got ${ got }.`;
}

/**
 * The canonical handler-form name for a lowercase event type: `click` -> `onClick`.
 * Provably lossless - `hostEventType(canonicalHandlerName(t)) === t` for every lowercase
 * type - so emitters and error messages may reconstruct the name without carrying it.
 */
export function canonicalHandlerName(type: string): string
{
    return `on${ (type[0] ?? '').toUpperCase() }${ type.slice(1) }`;
}

/**
 * The two-way binding write-back rule: which native event a bound prop writes back on, and
 * the callback key a bound COMPONENT receives. `checked` writes back on `change`;
 * everything else on `input`.
 */
export function bindWriteBack(prop: string): { event: 'input' | 'change'; callback: 'onInput' | 'onChange' }
{
    return prop === 'checked'
        ? { event: 'change', callback: 'onChange' }
        : { event: 'input', callback: 'onInput' };
}

/**
 * The DOM properties that OWN an element's content. They are mutually exclusive with
 * children in every mode (see {@link contentChildrenMessage}); as attributes they would be
 * inert strings, so every path writes them as properties and none may bake them into a
 * static template.
 */
export const CONTENT_PROPERTIES: ReadonlySet<string> = new Set(['innerHTML', 'textContent']);

/** The one rule text for combining a content property with children. */
export function contentChildrenMessage(prop: string): string
{
    return `'${ prop }' and element children are mutually exclusive - the content property owns the element's content.`;
}

/** The words an attribute has for true and for false. */
type Words = readonly [yes: string, no: string];

const TRUE_FALSE: Words = ['true', 'false'];

/** What a value says on one attribute, where that is more than its text. */
export interface AttributeRow
{
    /**
     * How a value is read:
     *
     *  - words: a boolean is the word for it;
     *  - `presence`: a boolean attribute, on while it is there. `0` and `NaN` are off, `''` is on;
     *  - `truth`: a boolean attribute the browser has as a property, for which `''` is off too;
     *  - `text`: data, so a boolean is its text;
     *  - `number`: `NaN` and `Infinity` are none;
     *  - `content`: what the element holds, which is no attribute.
     */
    readonly value: 'presence' | 'truth' | 'text' | 'number' | 'content' | Words;

    /**
     * The HTML elements on which the property of this name holds the state, so the client assigns it. With
     * `presence` the attribute only starts that state, and both are written.
     */
    readonly property?: ReadonlySet<string>;

    /** Where a `text` is a `number`. On an element of neither set it is an attribute like any other. */
    readonly number?: ReadonlySet<string>;

    /** Whether every element has it. A custom or a foreign element defines its other attributes itself. */
    readonly everywhere?: true;
}

/** The same row for each of the names. */
function rows(names: Iterable<string>, row: AttributeRow): [string, AttributeRow][]
{
    return Array.from(names, name => [name, row]);
}

/**
 * What the HTML standard and WAI-ARIA 1.2 make of a value, by the attribute's lower-case name, and the
 * content properties by theirs. On an attribute without a row `true` is the empty text and `false` is
 * no attribute.
 */
export const ATTRIBUTES: ReadonlyMap<string, AttributeRow> = /* @__PURE__ */ (() => new Map<string, AttributeRow>([
    // The words of HTML. The empty text says true too, except on draggable, but Firefox reads an empty
    // spellcheck or translate as none: only the first two keep it.
    ...rows(['contenteditable', 'writingsuggestions'], { value: ['', 'false'] }),
    ...rows(['draggable', 'spellcheck'], { value: TRUE_FALSE }),
    ['translate', { value: ['yes', 'no'] }],
    ['autocorrect', { value: ['on', 'off'] }],
    // The other attributes of ARIA are texts, numbers and ids, which no boolean is.
    ...rows([
        'aria-atomic', 'aria-busy', 'aria-checked', 'aria-current', 'aria-disabled', 'aria-expanded', 'aria-grabbed', 'aria-haspopup', 'aria-hidden',
        'aria-invalid', 'aria-modal', 'aria-multiline', 'aria-multiselectable', 'aria-pressed', 'aria-readonly', 'aria-required', 'aria-selected'
    ], { value: TRUE_FALSE, everywhere: true }),
    // The boolean attributes of HTML, and hidden, whose property takes 0 and NaN for off as well.
    ['checked', { value: 'truth', property: new Set(['input']) }],
    ['selected', { value: 'truth', property: new Set(['option']) }],
    ['disabled', { value: 'truth', property: new Set(['button', 'fieldset', 'input', 'link', 'optgroup', 'option', 'select', 'style', 'textarea']) }],
    ...rows([
        'allowfullscreen', 'alpha', 'async', 'autofocus', 'autoplay', 'controls', 'customelementregistry', 'default', 'defer', 'formnovalidate',
        'headingreset', 'hidden', 'inert', 'ismap', 'itemscope', 'loop', 'multiple', 'nomodule', 'novalidate', 'open', 'playsinline', 'readonly',
        'required', 'reversed', 'shadowrootclonable', 'shadowrootcustomelementregistry', 'shadowrootdelegatesfocus', 'shadowrootserializable', 'switch'
    ], { value: 'presence' }),
    ['muted', { value: 'presence', property: new Set(['audio', 'video']) }],
    // A select and a textarea take a value, too, but have no such attribute (see isChildResolvedProperty and isTextValueProperty).
    ['value', {
        value: 'text',
        property: new Set(['button', 'data', 'input', 'option', 'output', 'select', 'textarea']),
        number: new Set(['li', 'meter', 'progress'])
    }],
    ...rows(CONTENT_PROPERTIES, { value: 'content' })
]))();

/** How a value is read on this element, or undefined where no row says so. */
function meaningOf(name: string, value: unknown, tag: string, place: HostPlace): AttributeRow['value'] | undefined
{
    const row = ATTRIBUTES.get(name) ?? ATTRIBUTES.get(name.toLowerCase());
    // A boolean is the same text on a boolean attribute as on one without a row, so the element is not asked.
    if (row === undefined || (typeof value === 'boolean' && (row.value === 'presence' || row.value === 'truth')))
    {
        return undefined;
    }
    if (row.everywhere)
    {
        return row.value;
    }
    if (tag.includes('-') || (typeof place === 'string' ? place !== 'html' : place.namespaceURI !== HTML_NAMESPACE))
    {
        return undefined;
    }
    if (row.value !== 'text')
    {
        return row.value;
    }
    const element = tag.toLowerCase();
    return row.property?.has(element) ? 'text' : row.number?.has(element) ? 'number' : undefined;
}

/** The text of a value that is read this way, or null for none. */
export function valueText(value: unknown, meaning: AttributeRow['value'] | undefined): string | null
{
    if (value === null || value === undefined)
    {
        return null;
    }
    if (typeof value === 'boolean' && meaning !== 'text')
    {
        return typeof meaning === 'object' ? meaning[value ? 0 : 1] : value ? '' : null;
    }
    const off = meaning === 'truth' ? !value
        : meaning === 'presence' ? !value && value !== ''
            : meaning === 'number' && typeof value === 'number' && !Number.isFinite(value);
    // An object counts by its truth as well, and not every one has a text.
    return off ? null : meaning === 'truth' && typeof value === 'object' ? '' : String(value);
}

/**
 * The text a value is written as in an attribute, or null for no attribute: the one answer of the
 * client, the server and the compiler's templates.
 *
 * @param name - The attribute, in any case.
 * @param tag - The element's tag.
 * @param place - The element's namespace, or the element. Its tag tells it for `<svg>`, `<math>` and HTML.
 * @example
 * ```ts
 * attributeText('hidden', true, 'div');       // ''
 * attributeText('hidden', false, 'div');      // null
 * attributeText('draggable', false, 'img');   // 'false'
 * attributeText('translate', false, 'p');     // 'no'
 * attributeText('disabled', 0, 'button');     // null
 * attributeText('value', false, 'option');    // 'false'
 * ```
 */
export function attributeText(name: string, value: unknown, tag: string, place: HostPlace = hostNamespaceForTag(tag)): string | null
{
    // Any other text or number is itself on every attribute, so only these are looked up.
    const read = typeof value === 'string' ? value === ''
        : typeof value === 'number' ? value === 0 || !Number.isFinite(value)
            : value !== null && value !== undefined;
    return valueText(value, read ? meaningOf(name, value, tag, place) : undefined);
}

/**
 * The value an attribute written without braces hands on. A bare one is `true`, or the word for it,
 * but a bare `value` is empty. A text is HTML's own, so `disabled=""` is on, where a value of `''`
 * is off.
 */
export function markupValue(name: string, written: string | true, tag: string, namespace: HostNamespace = 'html'): string | true
{
    if (written === '')
    {
        return meaningOf(name, written, tag, namespace) === 'truth' ? true : written;
    }
    if (written !== true)
    {
        return written;
    }
    return meaningOf(name, true, tag, namespace) === 'text' ? '' : attributeText(name, true, tag, namespace) || true;
}

/**
 * Whether a property's value is resolved by the element's CHILDREN rather than by the element
 * itself. `value` on `<select>` is the only one, and it breaks three assumptions at once:
 *
 * - It has NO content attribute. `<select value="de">` is meaningless HTML, so the server must
 *   express the selection as `selected` on the matching `<option>` instead.
 * - Assigning it while no matching `<option>` exists is a SILENT no-op, so a writer that runs
 *   before the children are in place writes nothing and reports no error.
 * - It therefore must not bake into a static template, where there is no writer left to re-run.
 *
 * Keyed on BOTH name and tag deliberately: `value` on `<input>` and `<option>` is genuinely
 * attribute-backed, so a name-only check would break both.
 *
 * @param prop - The property name.
 * @param tag - The element's tag name, in any case.
 * @returns true when the property must be written after children and serialized onto them.
 */
export function isChildResolvedProperty(prop: string, tag: string): boolean
{
    // `prop` first: the common case fails on one string compare and never lowercases the tag.
    return prop === 'value' && tag.toLowerCase() === 'select';
}

/**
 * Whether a property is the element's TEXT: `value` on `<textarea>`, which has no attribute, wins
 * over children and never bakes into a template. Disjoint from {@link isChildResolvedProperty}.
 *
 * @param prop - The property name.
 * @param tag - The element's tag name, in any case.
 */
export function isTextValueProperty(prop: string, tag: string): boolean
{
    return prop === 'value' && tag.toLowerCase() === 'textarea';
}

/** The text a textarea shows for a value: none for no value, as in an `<input>`. */
export function textValue(value: unknown): string
{
    return valueText(value, 'text') ?? '';
}

/** The one rule text for a textarea `value` beside another owner of its text. */
export function textValueOwnerMessage(other: string): string
{
    const owner = other === 'children' ? 'children' : `'${ other }'`;
    return `'value' and ${ owner } both set a <textarea>'s text - keep one: value={ text } or bind:value={ text } `
        + 'for text the state controls, or the text as children for a default the user can edit.';
}

/** The one rule text for `value` on a `<title>`. */
export function titleValueMessage(attr: string): string
{
    return `'${ attr }' does nothing on <title> - a title's text is its content: write <title>{ text }</title>.`;
}

/** HTML void elements: no closing tag and no children (`<br>`, `<img>`, ...). */
export const VOID_ELEMENTS: ReadonlySet<string> = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
    'link', 'meta', 'param', 'source', 'track', 'wbr'
]);

/** The one rule text for children (or a closing tag) on a void element. */
export function voidChildrenMessage(tag: string): string
{
    return `Void element <${ tag }> cannot have children or a closing tag; write <${ tag } />.`;
}

export type HostNamespace = 'html' | 'svg' | 'math';

/** The namespace of every HTML element. */
export const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';

/** Where an element stands: its namespace, or the element itself, which is asked only when it matters. */
export type HostPlace = HostNamespace | { readonly namespaceURI: string | null };

/** Standalone foreign host names used when no parent establishes a markup namespace. */
const SVG_TAGS = new Set
([
    'svg', 'g', 'defs', 'symbol', 'use', 'switch', 'foreignObject', 'marker', 'mask',
    'pattern', 'clipPath', 'filter', 'view', 'desc', 'metadata',
    'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan',
    'textPath', 'image', 'animate', 'animateMotion', 'animateTransform', 'mpath', 'set',
    'linearGradient', 'radialGradient', 'stop', 'feBlend', 'feColorMatrix',
    'feComponentTransfer', 'feComposite', 'feConvolveMatrix', 'feDiffuseLighting',
    'feDisplacementMap', 'feDistantLight', 'feDropShadow', 'feFlood', 'feFuncA',
    'feFuncB', 'feFuncG', 'feFuncR', 'feGaussianBlur', 'feImage', 'feMerge',
    'feMergeNode', 'feMorphology', 'feOffset', 'fePointLight', 'feSpecularLighting',
    'feSpotLight', 'feTile', 'feTurbulence'
]);

/** Standalone MathML host names. */
const MATHML_TAGS = new Set
([
    'math', 'mrow', 'mi', 'mn', 'mo', 'ms', 'mtext', 'mspace', 'mfrac', 'msqrt',
    'mroot', 'mstyle', 'merror', 'mpadded', 'mphantom', 'mfenced', 'menclose', 'msub',
    'msup', 'msubsup', 'munder', 'mover', 'munderover', 'mmultiscripts', 'mtable',
    'mtr', 'mtd', 'maction', 'annotation', 'semantics'
]);

/** An independently constructed host has no parent to establish a namespace. */
export function hostNamespaceForTag(tag: string): HostNamespace
{
    return SVG_TAGS.has(tag) ? 'svg' : MATHML_TAGS.has(tag) ? 'math' : 'html';
}

// The HTML tokenizer lowercases tag names before it adjusts SVG element spellings.
// Include the five historical SVG names outside the standalone host vocabulary.
const SVG_NAMES = new Map<string, string>();
for (const tag of [...SVG_TAGS, 'altGlyph', 'altGlyphDef', 'altGlyphItem', 'animateColor', 'glyphRef'])
{
    if (tag !== tag.toLowerCase())
    {
        SVG_NAMES.set(tag.toLowerCase(), tag);
    }
}

/** Match the element's parsed localName when building a compiled host with createElementNS. */
export function canonicalForeignTag(tag: string, namespace: HostNamespace): string
{
    const lower = tag.toLowerCase();
    return namespace === 'svg' ? SVG_NAMES.get(lower) ?? lower : lower;
}

/** Enter a foreign root from an HTML parsing context. */
export function elementNamespace(tag: string, context: HostNamespace): HostNamespace
{
    const name = tag.toLowerCase();
    return context === 'html' && (name === 'svg' || name === 'math') ? name : context;
}

const MATH_TEXT_POINTS: ReadonlySet<string> = new Set(['mi', 'mo', 'mn', 'ms', 'mtext']);

export type MarkupContext = HostNamespace | 'math-text' | 'math-annotation';

/** Keep child-dependent MathML integration rules until the child host's tag is known. */
export function hostChildContext(tag: string, namespace: HostNamespace, encoding?: string): MarkupContext
{
    const name = tag.toLowerCase();
    if (namespace === 'svg' && (name === 'foreignobject' || name === 'desc' || name === 'title'))
    {
        return 'html';
    }
    if (namespace === 'math')
    {
        if (MATH_TEXT_POINTS.has(name))
        {
            return 'math-text';
        }
        if (name === 'annotation-xml')
        {
            const type = encoding?.toLowerCase();
            return type === 'text/html' || type === 'application/xhtml+xml' ? 'html' : 'math-annotation';
        }
    }
    return namespace;
}

/** Resolve the parent context when an immediate or deferred child host is encountered. */
export function resolveMarkupContext(context: MarkupContext, childTag?: string): HostNamespace
{
    const child = childTag?.toLowerCase();
    if (context === 'math-text')
    {
        return child === 'mglyph' || child === 'malignmark' ? 'math' : 'html';
    }
    if (context === 'math-annotation')
    {
        return child === 'svg' ? 'html' : 'math';
    }
    return context;
}

/**
 * How the HTML parser reads content that is not markup: verbatim (script, style), as one decoded
 * text (textarea, title), as raw text (iframe, noembed, noframes, xmp), or server-only (noscript).
 */
export type ContentModel = 'raw-text' | 'escapable-raw-text' | 'raw-text-parsed' | 'server-only' | 'foreign-text';

const CONTENT_MODELS: ReadonlyMap<string, ContentModel> = new Map<string, ContentModel>([
    ['script', 'raw-text'],
    ['style', 'raw-text'],
    ['textarea', 'escapable-raw-text'],
    ['title', 'escapable-raw-text'],
    ['iframe', 'raw-text-parsed'],
    ['noembed', 'raw-text-parsed'],
    ['noframes', 'raw-text-parsed'],
    ['xmp', 'raw-text-parsed'],
    ['noscript', 'server-only']
]);

/**
 * A foreign style or script contains authored text, which the foreign-content parser
 * decodes like ordinary text. An SVG title can contain markup.
 */
export function contentModel(tag: string): ContentModel | null;
// The original unary callback also accepts Array.map's unused numeric index.
export function contentModel(tag: string, namespace: HostNamespace | undefined): ContentModel | null;
export function contentModel(tag: string, namespace: HostNamespace = 'html'): ContentModel | null
{
    const name = tag.toLowerCase();
    if (namespace === 'svg' || namespace === 'math')
    {
        return name === 'style' || name === 'script' ? 'foreign-text' : null;
    }
    return CONTENT_MODELS.get(name) ?? null;
}

const RAW_TEXT_ENDS: ReadonlyMap<string, RegExp> = new Map(
    ['iframe', 'noembed', 'noframes', 'xmp'].map(tag => [tag, new RegExp(`</${ tag }(?=[\\t\\n\\f\\r />])`, 'i')])
);

/** No raw content, including trusted markup, can end the surrounding legacy element. */
function rawMarkupRefusal(tag: string, content: string): string | null
{
    const close = RAW_TEXT_ENDS.get(tag.toLowerCase());
    if (close !== undefined && (close.test(content) || content.includes('\r') || content.includes('\0')))
    {
        return `The text of <${ tag }> cannot contain its own end tag, a carriage return, or a null character.`;
    }
    return null;
}

/** Plain fallback may also be placed in foreign markup, where references and tags would parse. */
export function rawTextParsedRefusal(tag: string, content: string): string | null
{
    const refusal = rawMarkupRefusal(tag, content);
    if (refusal !== null)
    {
        return refusal;
    }
    if (RAW_TEXT_ENDS.has(tag.toLowerCase()) && /[<&](?=[^\t\n\f\r ])/.test(content))
    {
        return `In the text of <${ tag }>, a '<' or '&' must be followed by whitespace or the end of the text.`;
    }
    return null;
}

/** Write character data in an HTML raw-text element, preserving its CSS or script spelling. */
export function neutralizeRawText(tag: string, content: string, kind: 'text' | 'markup' = 'text'): string
{
    const name = tag.toLowerCase();
    if (name === 'script')
    {
        return content.replace(/<(?=\/script|script|!--)/gi, '\\u003c');
    }
    if (name === 'style')
    {
        return content.replace(/<(?=\/style)/gi, '\\3c');
    }
    const refusal = kind === 'markup' ? rawMarkupRefusal(name, content) : rawTextParsedRefusal(name, content);
    if (refusal !== null)
    {
        throw new TypeError(refusal);
    }
    return content;
}

/**
 * The LF an element's content needs in front: the parser drops one line break right after an HTML
 * `<textarea>`, `<pre>` and `<listing>`, written as it is or as a reference (`&#10;`, `&NewLine;`),
 * so content that starts with one gets one more.
 */
export function leadingNewlinePad(tag: string, html: string, namespace: HostNamespace = 'html'): string
{
    return namespace === 'html' && /^(?:[\n\r]|&[#N])/.test(html) && /^(?:textarea|pre|listing)$/i.test(tag) ? '\n' : '';
}

/** What the HTML parser would read as markup, or a CR as a line feed, by the reference that stands for it. */
const REFERENCES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\r': '&#13;' };

/**
 * Escapes `&`, `<`, `>` and a CR for HTML text content between tags. The parser would read a raw CR
 * as a line feed.
 *
 * Not sufficient for an attribute value, which also needs the quote escaped: use
 * {@link escapeAttr} there.
 */
export function escapeText(value: string): string
{
    return value.replace(/[&<>\r]/g, ch => REFERENCES[ch] ?? ch);
}

/**
 * Escapes `&`, `"`, `<`, `>` and a CR for a DOUBLE-QUOTED attribute value. Single-quoted or
 * unquoted attributes are not covered, and neither is a URL context, where a `javascript:` scheme
 * survives escaping intact.
 */
export function escapeAttr(value: string): string
{
    return value.replace(/[&<>"\r]/g, ch => REFERENCES[ch] ?? ch);
}

/**
 * Reads each CRLF and each lone CR as LF, as the parser reads a line break in the source and as a
 * textarea's value property reads its text.
 */
export function normalizeLineBreaks(text: string): string
{
    return text.replace(/\r\n?/g, '\n');
}

/** The one rule text for markup inside an escapable raw-text element. */
export function textOnlyChildMessage(tag: string, child: string): string
{
    return `<${ tag }> holds text only - the browser never renders ${ child } inside it as an element. `
        + `Write text and { holes } here, or move ${ child } outside the <${ tag }>.`;
}

/** The one rule text for a hole inside an escapable raw-text element whose value is not text. */
export function textHoleValueMessage(tag: string, got: string): string
{
    return `A hole inside <${ tag }> gives text - a string, a number, or a list of them; got ${ got }. `
        + `Render it outside the <${ tag }>.`;
}

/** The one rule text for a hole or markup inside a raw-text-parsed element. */
export function rawTextParsedMessage(tag: string): string
{
    return `The browser reads <${ tag }> content as raw text, so a hole or an element inside it can never render. `
        + 'Only static text is accepted here.';
}

/**
 * Event types attached through the shared document-level dispatcher instead of a
 * per-element listener. This set is part of the OBSERVABLE event contract, identical in
 * every render mode: for these types, a non-framework ancestor listener that calls
 * stopPropagation() suppresses the handler (the event never reaches the document); types
 * outside the set attach directly and fire at the element. Everything here reliably
 * bubbles in browsers and happy-dom; non-bubbling types (focus, blur, mouseenter, ...)
 * must stay per-element.
 */
export const DELEGATED_EVENTS: ReadonlySet<string> = new Set([
    'click', 'dblclick', 'contextmenu',
    'input', 'change',
    'keydown', 'keyup', 'keypress',
    'mousedown', 'mouseup', 'mousemove', 'mouseover', 'mouseout',
    'pointerdown', 'pointerup', 'pointermove',
    'touchstart', 'touchend', 'touchmove'
]);

/** Whether handlers for this (lowercase) event type go through the document dispatcher. */
export function isDelegatedEvent(type: string): boolean
{
    return DELEGATED_EVENTS.has(type);
}

/** The built-in components the compiler auto-imports. */
export const BUILTIN_COMPONENTS: readonly string[] = [
    'Show', 'For', 'Switch', 'Match', 'Portal', 'Dynamic',
    'Suspense', 'ErrorBoundary', 'Transition', 'Outlet'
];

/** Set form of {@link BUILTIN_COMPONENTS} for membership tests. */
export const BUILTIN_SET: ReadonlySet<string> = new Set(BUILTIN_COMPONENTS);

/**
 * Builtins that take one markup child: a `<For>` row, moved by element identity, and the child
 * `<Transition>` animates or `<Portal>` relocates. Same-line spacing beside that child is dropped.
 */
export const ONE_ELEMENT_COMPONENTS: ReadonlySet<string> = new Set(['For', 'Transition', 'Portal']);

/**
 * The tag-domain rule: a capitalized or dotted tag is a COMPONENT reference (attributes
 * are verbatim props keys); anything else is a host element (attributes follow the DOM
 * rules above).
 */
export function isComponentTag(tag: string): boolean
{
    return /[A-Z]/.test(tag[0] ?? '') || tag.includes('.');
}

/** What a component is called by: an identifier, or a dotted path of them. */
const COMPONENT_NAME = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;

/**
 * A legal HTML/SVG element name: a letter, then letters, digits, `-`, `_`, `.` or `:`. Covers
 * custom elements (`my-widget`) and the camelCase SVG names (`foreignObject`, `clipPath`),
 * and admits nothing that can carry an attribute, close a tag, or open one.
 */
const ELEMENT_NAME = /^[A-Za-z][A-Za-z0-9._:-]*$/;

/**
 * Whether a tag is a name of its kind.
 *
 * @param tag - The tag as written.
 * @param component - Whether it stands for a component, as {@link isComponentTag} says of one in markup.
 * @example
 * ```ts
 * isTagName('Ui.Widget', true);  // true
 * isTagName('My-Widget', true);  // false, a subtraction in JavaScript
 * isTagName('my-widget', false); // true
 * isTagName('_x', false);        // false, text to the browser's parser
 * ```
 */
export function isTagName(tag: string, component: boolean): boolean
{
    return (component ? COMPONENT_NAME : ELEMENT_NAME).test(tag);
}

/**
 * Component props that are lazy render factories (called when shown), not reactive
 * values: `fallback` for Show/Switch/Suspense, `component` for Dynamic.
 */
export const FACTORY_ATTRS: ReadonlySet<string> = new Set(['fallback', 'component']);

/**
 * The components whose props may BE factories: the builtins plus Routes
 * (framework-shipped but user-imported, so deliberately not auto-imported). Factory
 * emission is part of a COMPONENT's contract, never a prop NAME's - a user component
 * with a prop that happens to be called `fallback` receives the plain value.
 */
export const FACTORY_COMPONENTS: ReadonlySet<string> = new Set([...BUILTIN_COMPONENTS, 'Routes']);

/** True when `tag`'s `name` prop follows the lazy-factory contract. */
export function isFactoryProp(tag: string, name: string): boolean
{
    return FACTORY_COMPONENTS.has(tag) && FACTORY_ATTRS.has(name);
}

/**
 * Control-flow binding attributes: the narrowed reactive NAMES a builtin declares for
 * its subtree - `<Show when={x} let={x}>`, `<For each={xs} let={item} index={i}>`,
 * and Match like Show. The attribute value is a BARE IDENTIFIER, not an expression;
 * a declared name reads like state (bare, compiler-unwrapped) inside the subtree.
 *
 * Gated per TAG for the same reason as {@link FACTORY_ATTRS}: binding is part of a
 * builtin's contract, never an attribute NAME's - a user component with a prop that
 * happens to be called `let` receives the plain value.
 */
export const BINDING_ATTRS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
    ['Show', new Set(['let'])],
    ['Match', new Set(['let'])],
    ['For', new Set(['let', 'index'])]
]);

/** True when `tag`'s `name` attribute declares a subtree binding. */
export function isBindingAttr(tag: string, name: string): boolean
{
    return BINDING_ATTRS.get(tag)?.has(name) ?? false;
}

/**
 * The positions a framework component builds once, under untrack. A markup hole there lowers as a
 * hole inside the branch so it tracks under its own effect; an explicit arrow stays the branch itself.
 */
const BRANCH_POSITIONS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
    ['Show', new Set(['children', 'fallback'])],
    ['Match', new Set(['children'])],
    ['Switch', new Set(['fallback'])],
    ['Suspense', new Set(['children', 'fallback'])],
    ['ErrorBoundary', new Set(['children', 'fallback'])],
    ['RouterProvider', new Set(['children'])]
]);

/** True when `tag` builds its `name` prop once, as an untracked branch. */
export function isBranchPosition(tag: string, name: string): boolean
{
    return BRANCH_POSITIONS.get(tag)?.has(name) ?? false;
}

/**
 * djb2 to base36 over CSS rule text: the scope suffix appended to every class name the text
 * defines. Deterministic across runs and across processes, which is the whole mechanism -
 * identical rules dedupe to one stylesheet, and the server and the client independently
 * compute the SAME class names for the same rules.
 *
 * Nothing but the rule text may enter the input. A filename, module id or counter would make
 * the two sides disagree, and the failure is silent: hydration writes the client's `class` over
 * the server's without a warning, so the page would simply render unstyled.
 *
 * @param input - The raw CSS text.
 * @returns A short base36 scope suffix.
 * @see {@link scopeSelectors} - the rewrite that consumes the scope.
 */
export function hashCss(input: string): string
{
    let hash = 5381;
    for (let i = 0; i < input.length; i++)
    {
        hash = (((hash << 5) + hash) + input.charCodeAt(i)) | 0;
    }
    return (hash >>> 0).toString(36);
}

/** A class-selector identifier after the `.`; sticky, so it matches in place. */
const CLASS_IDENT = /-?[_a-zA-Z][\w-]*/y;

/**
 * Rewrites every `.name` class selector in `cssText` to `.name_<scope>`, recording each base
 * name against its scoped form in `classMap`.
 *
 * Only CLASS selectors are rewritten. Element, id, attribute and custom-property names stay
 * global, so `div { margin: 0 }` inside a scoped block still applies page-wide - the scoping
 * unit is the class, not the block.
 *
 * Quoted strings, `url(...)` bodies and comments are copied VERBATIM, because a dotted token
 * inside them is content rather than a selector. Rewriting `url(./logo.png)` or
 * `content: ".done"` would 404 the asset or corrupt the value while the class names kept
 * working, so the breakage would be silent.
 *
 * The CSS is never parsed, so nesting, `@media`, `@layer`, `@supports`, `@keyframes` and any
 * future syntax pass through untouched.
 *
 * Lives here rather than in the renderer because BOTH the runtime `css` template and the
 * compiler's `style { }` section run it - over the same text, to the same scope - and the two
 * agreeing is what makes a class written in markup resolve to the rule that styles it.
 *
 * @param cssText - The raw CSS.
 * @param scope - The suffix from {@link hashCss}.
 * @param classMap - Filled in place: base class name to scoped class name.
 * @returns The rewritten CSS.
 * @example
 * ```ts
 * const map: Record<string, string> = {};
 * scopeSelectors('.btn:hover { color: red }', 'a1b2', map);
 * // '.btn_a1b2:hover { color: red }', map.btn === 'btn_a1b2'
 * ```
 */
export function scopeSelectors(cssText: string, scope: string, classMap: Record<string, string>): string
{
    const n = cssText.length;
    let out = '';
    let i = 0;

    // Copies a quoted string verbatim, honouring backslash escapes, and returns the index one
    // past the closing quote.
    const copyString = (from: number): number =>
    {
        const quote = cssText.charAt(from);
        let j = from + 1;
        while (j < n)
        {
            const c = cssText.charAt(j);
            if (c === '\\')
            {
                j += 2;
                continue;
            }
            j++;
            if (c === quote)
            {
                break;
            }
        }
        out += cssText.slice(from, j);
        return j;
    };

    while (i < n)
    {
        const ch = cssText.charAt(i);

        if (ch === '"' || ch === '\'')
        {
            i = copyString(i);
            continue;
        }

        if (ch === '/' && cssText.charAt(i + 1) === '*')
        {
            const end = cssText.indexOf('*/', i + 2);
            const stop = end === -1 ? n : end + 2;
            out += cssText.slice(i, stop);
            i = stop;
            continue;
        }

        // url( token (not the tail of a longer identifier): copy through the closing paren,
        // still honoring a quoted body so `url("a)b.png")` does not end early.
        if ((ch === 'u' || ch === 'U')
            && /^url\(/i.test(cssText.slice(i, i + 4))
            && !/[\w-]/.test(cssText.charAt(i - 1)))
        {
            out += cssText.slice(i, i + 4);
            i += 4;
            while (i < n && cssText.charAt(i) !== ')')
            {
                const inner = cssText.charAt(i);
                if (inner === '"' || inner === '\'')
                {
                    i = copyString(i);
                    continue;
                }
                out += inner;
                i++;
            }
            continue;
        }

        if (ch === '.')
        {
            CLASS_IDENT.lastIndex = i + 1;
            const match = CLASS_IDENT.exec(cssText);
            if (match !== null)
            {
                const name = match[0];
                const scoped = `${ name }_${ scope }`;
                classMap[name] = scoped;
                out += `.${ scoped }`;
                i += 1 + name.length;
                continue;
            }
        }

        out += ch;
        i++;
    }

    return out;
}

/**
 * THE RENDER-SAFETY POLICY - the markup a browser turns into EXECUTION or into a
 * page-wide retarget, judged by one set of predicates so no writer can drift from
 * another. Three consumers apply them to the same strings: the SSR serializer and the
 * DOM writer at runtime, and the compiler at build time over the values it FOLDS into a
 * clone template (a folded value reaches the document without passing any runtime
 * writer, so a policy stated only at runtime would not bind it).
 *
 * The predicates take plain strings. The `unsafeUrl`/`unsafeTag` opt-out markers are a
 * RUNTIME concept and stay in the renderer, which unwraps them before asking anything
 * here - so a marker can never be forged into this layer, and the compiler, which can
 * never meet one, does not need to know they exist.
 */

/**
 * Attributes the browser resolves as a URL and then FETCHES or NAVIGATES to. A scheme it
 * treats as code (`javascript:`, `vbscript:`) or as a document it will run script from
 * (`data:text/html`, `data:image/svg+xml`) turns a rendered value into execution - which is
 * what every "user-supplied link" injection reduces to. Names are matched lowercased, as
 * HTML attribute names are case-insensitive.
 */
export const URL_ATTRIBUTES: ReadonlySet<string> = new Set
([
    'href',
    'src',
    'action',
    'formaction',
    'poster',
    'xlink:href',
    'data'
]);

/**
 * ASCII whitespace and C0 controls, which browsers STRIP before resolving a URL: `java\tscript:`
 * and a leading-newline scheme both reach the parser as a real `javascript:` scheme. Testing the
 * raw string instead of the normalized one is exactly how a scheme classifier gets bypassed, so
 * the candidate is normalized the way the browser normalizes it first.
 */
// Stripping control characters is the point: browsers remove them from a URL before resolving its scheme.
const URL_CONTROL_CHARS = /[\x00-\x20]/g;

/** The scheme of a URL candidate, or no match for a relative URL. */
const URL_SCHEME = /^([a-z][a-z0-9+.-]*):/i;

/** A `data:` URL carrying a non-SVG image, which is inert everywhere. */
const DATA_IMAGE_URL = /^data:image\/(?!svg)[a-z0-9.+-]+[;,]/i;

/** An `image/svg+xml` data URL, which is inert in an image context and scripted everywhere else. */
const DATA_SVG_URL = /^data:image\/svg\+xml[;,]/i;

/**
 * Tag+attribute pairs where the browser renders the URL as an IMAGE and nothing else. SVG
 * loaded there runs in the spec's secure static mode: no script, no external references, no
 * navigation - a guarantee every engine implements. Anywhere else (`<a href>`, `<iframe src>`,
 * a `<use xlink:href>`) an SVG document keeps its scripting, so the refusal stands there.
 */
const IMAGE_URL_CONTEXT: ReadonlyMap<string, ReadonlySet<string>> = new Map([
    ['img', new Set(['src'])],
    ['video', new Set(['poster'])]
]);

/** Whether `tag[attribute]` is one of the image-only contexts above. */
export function rendersAsImage(tag: string | undefined, name: string): boolean
{
    return tag !== undefined && IMAGE_URL_CONTEXT.get(tag.toLowerCase())?.has(name) === true;
}

/**
 * Whether a URL hands the browser CODE rather than a resource, judged on the string the
 * browser would actually resolve.
 */
export function isExecutableUrl(value: string, imageContext = false): boolean
{
    const candidate = value.replace(URL_CONTROL_CHARS, '');
    const scheme = URL_SCHEME.exec(candidate)?.[1]?.toLowerCase();

    if (scheme === undefined)
    {
        return false;
    }

    // Every data: URL is same-origin-ish content the browser parses; only a real image is
    // inert, so the allowance is stated positively. SVG joins that allowance ONLY where the
    // browser renders it as an image, which strips its scripting.
    if (scheme === 'data')
    {
        return !DATA_IMAGE_URL.test(candidate) && !(imageContext && DATA_SVG_URL.test(candidate));
    }

    return scheme === 'javascript' || scheme === 'vbscript';
}

/**
 * Tags refused outright: `<base>` rewrites where every relative URL on the page resolves to
 * (one injected tag re-points every link, form and script), and `<object>`/`<embed>` load a
 * document that runs script in this origin. `<iframe>` is deliberately NOT here - every video
 * and payment embed is one, and it is sandboxable and origin-isolated.
 */
export const REFUSED_TAGS: ReadonlySet<string> = new Set(['base', 'object', 'embed']);

/**
 * The `type` values a `<script>` can carry and still EXECUTE: the HTML JavaScript-MIME set,
 * plus `module` and the empty value (both mean "run this"). Any OTHER type is a data block the
 * browser never runs - `application/ld+json` is the documented case, and the SSR serializer has
 * dedicated escaping for its content.
 */
const JAVASCRIPT_MIME_TYPES: ReadonlySet<string> = new Set
([
    '',
    'module',
    'text/javascript',
    'application/javascript',
    'text/ecmascript',
    'application/ecmascript',
    'text/jscript',
    'text/livescript',
    'text/x-javascript',
    'text/x-ecmascript',
    'application/x-javascript',
    'application/x-ecmascript'
]);

/**
 * Whether a `<script>` carrying this RESOLVED type would run. An absent type means yes; a
 * caller that cannot resolve its type to a string must also treat it as yes, since a value
 * that cannot be proven inert must fail closed.
 */
export function scriptTypeExecutes(type: string | undefined): boolean
{
    if (type === undefined)
    {
        return true;
    }

    // A MIME's parameters (`;charset=utf-8`) do not change what it is.
    return JAVASCRIPT_MIME_TYPES.has(type.trim().toLowerCase().split(';')[0] ?? '');
}

/** The one rule text for a URL whose scheme the browser would execute. */
export function executableUrlMessage(key: string, written: string): string
{
    return `refusing ${ JSON.stringify(key) }=${ JSON.stringify(written) } - the browser would `
        + 'execute this URL rather than fetch it (javascript:/vbscript:, or a data: URL that is not an image - '
        + 'an SVG data URL is accepted only on <img src> and <video poster>, where it cannot script). '
        + 'Validate the value, or pass unsafeUrl(...) if it is deliberate.';
}

/** The one rule text for `srcdoc`, whose value is an inline document rather than a URL. */
export function srcdocMessage(key: string): string
{
    return `refusing the ${ JSON.stringify(key) } attribute - srcdoc is an inline DOCUMENT, `
        + 'so its value is markup that runs with the embedding page\'s privileges. Point the frame at a real URL, '
        + 'or pass unsafeUrl(...) if the content is yours.';
}

/** The one rule text for a tag that loads a document or retargets the page. */
export function refusedTagMessage(name: string): string
{
    return `refusing to render <${ name }> - it loads a document that runs script in this origin `
        + '(or, for <base>, silently re-targets every relative URL on the page). Use <iframe> for an embed, '
        + `or unsafeTag('${ name }') if it is deliberate.`;
}

/** The one rule text for a `<script>` whose type means the browser runs its content. */
export function executableScriptMessage(): string
{
    return 'refusing to render an executable <script> - its content would run with the page\'s '
        + 'privileges. A data block (type="application/ld+json" or any other non-JavaScript type) renders as-is; '
        + 'pass unsafeTag(\'script\') if the execution is deliberate.';
}

/**
 * Matches a string starting with a URL scheme (`https:`, `mailto:`, `tel:`, ...) or a
 * protocol-relative URL. Such targets are EXTERNAL: they leave the app's origin rather than
 * address a route within it.
 *
 * A BACKSLASH COUNTS AS A SLASH in the authority position, because that is what the URL
 * parser does: for a special scheme WHATWG folds `\` to `/`, so `/\host`, `\\host`, `\/host`
 * and `/\/host` all resolve to `host` exactly as `//host` does. Matching only on `//` left
 * every one of those spellings classified as an internal path while a browser navigated
 * off-origin - an open redirect through the boundary that exists to refuse them. Only the
 * leading PAIR is treated this way, so an ordinary path or query carrying a backslash
 * (`/search?q=a\b`) is untouched.
 */
const EXTERNAL_URL = /^(?:[a-z][a-z0-9+.-]*:|[/\\]{2})/i;

/**
 * Whether a navigation target is EXTERNAL (scheme or protocol-relative), judged on the
 * string a browser would actually resolve: control characters and whitespace are stripped
 * before the scheme test, so the classifier and the rendered `href` can never disagree.
 *
 * Shared because more than the router needs it: the link's click logic, the router's
 * base-resolution, and the redirect boundaries that must refuse an app-derived target
 * pointing off-origin all answer to ONE definition of external.
 *
 * @example
 * ```ts
 * isExternalUrl('https://example.com'); // -> true
 * isExternalUrl('java\tscript:x');      // -> true (the browser sees a scheme; so do we)
 * isExternalUrl('/users/42');           // -> false (internal app path)
 * ```
 */
export function isExternalUrl(candidate: string): boolean
{
    return EXTERNAL_URL.test(candidate.replace(URL_CONTROL_CHARS, ''));
}

/**
 * Whether a target is an absolute path INSIDE the app: not external, and its control-stripped
 * spelling starts with a slash or a backslash (a browser resolves a leading backslash
 * root-relative). This is the one test that decides whether a url prefix is joined onto a
 * `<Form action>` or a server redirect; a relative spelling is left for the browser to resolve.
 */
export function isAbsoluteAppPath(candidate: string): boolean
{
    const spelled = candidate.replace(URL_CONTROL_CHARS, '');
    return !EXTERNAL_URL.test(spelled) && /^[/\\]/.test(spelled);
}

/**
 * The one rule text for a redirect whose target leaves the app's origin. A guard or loader
 * redirect is an AUTOMATIC navigation whose target is app-derived, so an off-origin one is
 * either a mistake or an attacker-supplied `?next=` reaching the wire - the open-redirect
 * shape. A deliberate one says so with `unsafeUrl(...)`.
 */
export function externalRedirectMessage(target: string): string
{
    return `refusing to redirect to ${ JSON.stringify(target) } - it leaves this app's origin, and a `
        + 'guard/loader redirect target is app-derived, so an off-origin one is the open-redirect shape. '
        + 'Redirect to a path, or wrap a deliberate off-origin target in unsafeUrl(...).';
}

/** ASCII whitespace, per the HTML spec's definition (not JS `\s`). */
const HTML_WHITESPACE = new Set([' ', '\t', '\n', '\r', '\f']);

/**
 * The URL a `<meta http-equiv="refresh">` directive would navigate to, or null when the
 * directive carries no target (a self-refresh, which navigates nowhere new) or is invalid
 * (in which case the browser performs no refresh at all).
 *
 * Implements HTML's shared declarative refresh steps, because a naive `url=` scan is wrong
 * in three ways the spec allows and an attacker uses: the `url=` prefix is OPTIONAL
 * (`0;https://evil.example/`), the separator may be `;`, `,` or bare whitespace, and the
 * target may be quoted. Anything that only looks for `url=` misses the majority of legal
 * spellings.
 */
export function refreshTarget(content: string): string | null
{
    let i = 0;
    const skipSpace = (): void =>
    {
        while (i < content.length && HTML_WHITESPACE.has(content[i] ?? ''))
        {
            i++;
        }
    };
    skipSpace();
    const isDigit = (at: number): boolean =>
    {
        const ch = content[at] ?? '';
        return ch >= '0' && ch <= '9';
    };
    // The time component: digits, optionally followed by a fraction the browser ignores.
    const timeStart = i;
    while (i < content.length && isDigit(i))
    {
        i++;
    }
    if (content[i] === '.')
    {
        while (i < content.length && (content[i] === '.' || isDigit(i)))
        {
            i++;
        }
    }
    if (i === timeStart && content[timeStart] !== '.')
    {
        return null;
    }
    if (i >= content.length)
    {
        return null;
    }
    // A separator is required here; anything else makes the whole directive invalid.
    const separator = content[i] ?? '';
    if (separator !== ';' && separator !== ',' && !HTML_WHITESPACE.has(separator))
    {
        return null;
    }
    skipSpace();
    if (content[i] === ';' || content[i] === ',')
    {
        i++;
        skipSpace();
    }
    if (i >= content.length)
    {
        return null;
    }
    // The `url=` prefix is optional: consume it when present, rewind entirely when not.
    const beforePrefix = i;
    if (content.slice(i, i + 3).toLowerCase() === 'url')
    {
        i += 3;
        skipSpace();
        if (content[i] === '=')
        {
            i++;
            skipSpace();
        }
        else
        {
            i = beforePrefix;
        }
    }
    let target = content.slice(i);
    const quote = target[0];
    if (quote === '"' || quote === '\'')
    {
        const end = target.indexOf(quote, 1);
        target = end === -1 ? target.slice(1) : target.slice(1, end);
    }
    return target.length === 0 ? null : target;
}

/**
 * The refusal for a `<meta http-equiv="refresh">` whose target leaves the app's origin, or
 * null when there is nothing to refuse.
 *
 * BOTH halves are needed to judge either: `content` alone is inert markup, and `refresh` with
 * no target navigates nowhere. So a writer calls this with the pair rather than with the one
 * attribute it happens to be writing - which is why the render gate takes a peer resolver
 * instead of judging attributes in isolation.
 *
 * The target is judged by the same rule a guard or loader redirect answers to: a refresh IS an
 * automatic navigation, so an off-origin one is the open-redirect shape whether it was built
 * from data or typed by hand.
 */
export function refreshRefusal(tag: string | undefined, pragma: unknown, content: string): string | null
{
    if (tag === undefined || tag.toLowerCase() !== 'meta')
    {
        return null;
    }
    if (typeof pragma !== 'string' || pragma.trim().toLowerCase() !== 'refresh')
    {
        return null;
    }
    const target = refreshTarget(content);
    return target !== null && isExternalUrl(target) ? externalRedirectMessage(target) : null;
}
