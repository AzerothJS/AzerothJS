/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * The hyperscript core. h() builds real DOM directly: no virtual DOM, no intermediate
 * nodes, no diffing. It returns a live element and wires reactive effects immediately, so a
 * signal change mutates that node in place rather than re-rendering a subtree.
 *
 * This module also hosts the shared child and attribute machinery, the compiler-emitted
 * runtime (setProp, bindProps, bindHole, bindSlot) and the hydration adopters. All three
 * render modes - build, serialize, adopt - funnel through here.
 *
 * Attributes seed initial state; DOM properties carry live state. An `<input>`'s
 * `el.value` and its `value` attribute are different things, so some props must be assigned
 * as properties rather than set as attributes. See ATTRIBUTES.
 */

import { createContentEffect } from '../reactivity/create-effect.ts';
import { createBranchRoot, isRetired } from '../reactivity/create-root.ts';
import type { Props, Child } from './types.ts';
import type { DisposeFn } from '../reactivity/index.ts';
import type { HydrationNode, HydrationCursor as HydrationCursorType } from '../reactivity/internal.ts';
import { createEffect, getOwner, isStringMode, isHydrating, onCleanup, onRootDispose, untrack } from '../reactivity/index.ts';
import { hydrationNode, isHydrationNode, placed, HydrationCursor, HydrationMismatchError, assertAdopting, transferCarriedSymbols, resolveThunks, isImpliedTbody } from '../reactivity/internal.ts';
import { filled, holdsRange, takeOff } from '../reactivity/range-fragment.ts';
import { attempt, drainDestroyHooks, endNode, reportTeardownErrors, snapshotDestroyTargets } from '../component/destroy-component.ts';
import { isSlotHandle, slotDriverOf, refuseSlotHandle } from '../reactivity/slot-handle.ts';
import type { SlotHandle } from '../reactivity/slot-handle.ts';
import { serializeElement, contentOwner, readContent, assertSafeAttribute, assertSafeTag, joinText, holdsGetter } from './ssr.ts';
import type { ContentOwner, PeerAttr } from './ssr.ts';
import { writeSelectValue, settleSelectValue, watchFormResets } from './select-value.ts';
import { boundText, setText, resetPending } from './text-value.ts';
import { attachEvent } from './delegate.ts';
import {
    canonicalForeignTag,
    neutralizeRawText,
    hostNamespaceForTag,
    attributeText,
    isDelegatedEvent,
    isChildResolvedProperty,
    isTextValueProperty,
    contentModel,
    textValue,
    valueText,
    normalizeLineBreaks,
    hostEventType,
    isReservedHostAttribute,
    isEventNamespace,
    refValueMessage,
    reservedHostAttributeMessage,
    contentChildrenMessage,
    textValueOwnerMessage,
    voidChildrenMessage,
    ATTRIBUTES,
    CONTENT_PROPERTIES,
    VOID_ELEMENTS
} from '../semantics.ts';
import type { AttributeRow, HostNamespace } from '../semantics.ts';
import { createElementByTag, NAMESPACE_URIS } from './namespace.ts';

/**
 * Creates a real DOM element with the given props and children, wiring every reactive prop
 * and child to an effect that updates the node in place. This is both the manual element
 * API and the runtime target the compiler lowers markup to.
 *
 * REACTIVITY IS BY FUNCTION. A function value on a non-event prop is a reactive attribute,
 * and a function child is a reactive hole; passing a value eagerly binds it once and it
 * never updates again. A reactive child patches a text node's data in place where it can
 * and rebuilds only when the value's shape changes, and each one runs in its own root, so
 * nested effects are owned and torn down on swap.
 *
 * Children may be elements, strings, numbers, arrays, or functions. `null`, `undefined` and
 * `false` render nothing, which is what makes `cond && <x/>` work. A DocumentFragment child
 * - how `<For>` returns its rows - is moved in directly, so the rows become this element's
 * own children with no wrapper.
 *
 * Event handlers use the language's single attachment model: bubbling types share one
 * document listener per type, identically for h(), compiled markup and hydration.
 *
 * The call is mode-dispatched. In string mode it serializes to HTML with no document; in
 * hydrate mode it returns a descriptor that adopts the matching server node. Both are cast
 * to HTMLElement so they compose exactly like a built element.
 *
 * @param tag - An HTML tag name.
 * @param props - Attributes, `on*` handlers, DOM properties, and `ref`, which takes a
 *                callback or a ref object. Pass null for none.
 * @param children - Zero or more children to append.
 * @returns The element, with every binding already active.
 * @throws {Error} If the tag or an attribute is refused by the safety rules - an executable
 *                 tag, a reserved lowercase `on*` spelling, children on a void element,
 *                 children alongside a content property, or a textarea value beside one.
 * @example
 * h('div', { class: () => isActive() ? 'on' : 'off' },
 *     h('span', {}, () => `Count: ${ count() }`),
 *     h('button', { onClick: () => setCount(n => n + 1) }, 'Inc')
 * );
 *
 * @see {@link Show} and {@link For} for control flow, which manage mounting, disposal and
 *      the SSR markers h() does not.
 */
export function h(tag: string, props: Props | null, ...children: Child[]): HTMLElement
{
    return buildHost(undefined, tag, props, children);
}

/** Build a compiled host whose namespace was established by its lexical parent. */
export function hNS(namespace: HostNamespace, tag: string, props: Props | null, ...children: Child[]): HTMLElement
{
    return buildHost(namespace, tag, props, children);
}

/** Where the children of an element stand: in the content of an HTML template, else in the element. @internal */
function childrenHost(el: HTMLElement): HTMLElement | DocumentFragment
{
    return el instanceof HTMLTemplateElement ? el.content : el;
}

function buildHost(namespace: HostNamespace | undefined, tag: string, props: Props | null, children: Child[]): HTMLElement
{
    // null is the conventional "no props" spelling (createElement muscle memory, and the natural
    // shape for element-only nodes). Normalized ONCE here so every path below - including
    // string-mode serialization, which iterates entries - sees an object.
    const properties = props ?? {};
    const owner = contentOwner(properties);

    // Ahead of the mode dispatch, so an executable tag is refused identically whether it would
    // be serialized, adopted, or built. Returns the concrete name (an unsafeTag() marker is not
    // a string), which is what every mode below builds with.
    const vettedTag = assertSafeTag(tag, properties);
    const tagName = namespace === 'svg' || namespace === 'math' ? canonicalForeignTag(vettedTag, namespace) : vettedTag;
    const host = namespace ?? hostNamespaceForTag(tagName);

    // Structural rules, also ahead of the dispatch so all three modes accept the same calls:
    // a void element owns no content, and a content property owns ALL of it.
    if (host === 'html' && VOID_ELEMENTS.has(tagName) && hasRenderableChildren(children))
    {
        throw new TypeError(voidChildrenMessage(tagName));
    }
    if (owner !== null)
    {
        if (hasRenderableChildren(children))
        {
            throw new TypeError(contentChildrenMessage(owner.key));
        }
        if (Object.hasOwn(properties, 'value') && isTextValueProperty('value', tagName))
        {
            throw new TypeError(textValueOwnerMessage(owner.key));
        }
    }

    // Server-side rendering: in string mode there is no document, so emit HTML
    // directly. The SSRNode is cast to HTMLElement so it flows through
    // composition (parent h() calls, control-flow children) exactly like a real
    // element would in the DOM path.
    if (isStringMode())
    {
        return serializeElement(tagName, properties, children, host, owner) as unknown as HTMLElement;
    }

    // Hydration: don't build DOM. Return a descriptor that, when walked by
    // hydrate(), adopts the matching server-rendered element in place.
    if (isHydrating())
    {
        return createHydrationNode(tagName, properties, children, namespace, owner) as unknown as HTMLElement;
    }

    // DOM-build path (not the compiled hot path - that clones tmpl()). A missing `document` here
    // means the tree is being built OUTSIDE string mode on the server - almost always
    // `renderToString(App())` where the `() =>` thunk was forgotten, so App() ran and reached h()
    // before string mode was active. Name that instead of the raw "document is not defined".
    if (typeof document === 'undefined')
    {
        throw new ReferenceError(`h(<${ tagName }>) needs a DOM, but \`document\` is undefined. On the server, `
            + 'render with a THUNK - renderToString(() => App(props)) - so the tree builds in string mode; '
            + 'building it eagerly (renderToString(App())) runs h() against a missing DOM.');
    }

    const el = createElementByTag(tagName, host);

    applyProps(el, properties, owner);

    // A textarea's or a title's children are its one text; a noscript's content is the server's.
    const model = contentModel(tagName, host);
    if (model === 'escapable-raw-text' || model === 'foreign-text')
    {
        if (hasRenderableChildren(children))
        {
            driveText(el, children, false);
        }
    }
    else if (model !== 'server-only')
    {
        appendChildren(childrenHost(el), children);
    }

    // The element's own children are in place, so a <select value> written above can apply. This
    // is targeted at THIS element: a global walk here would cost O(tracked selects) per element.
    settleSelectValue(el);

    return el;
}

/**
 * Dispatches each prop by the language's name-domain rules: ref, handler-form event,
 * reactive attribute, or static attribute. Reserved `on*` names are refused here exactly as
 * the compiler and the serializer refuse them, so no entry path accepts one.
 *
 * @internal
 */
function applyProps(el: HTMLElement, props: Props, owner: ContentOwner | null = contentOwner(props), adopting = false): void
{
    const keep = adopting && mayKeepServed(el.localName, props);
    const body = owner === null ? undefined : readContent(props, owner);
    let bodyApplied = false;
    // Untracked: reading a sibling to JUDGE a write must not subscribe the writing effect to
    // it, which would re-run this attribute whenever an unrelated one changed.
    const peer = (attr: string): unknown =>
    {
        const raw = props[attr];
        return typeof raw === 'function' ? untrack(() => resolveReactive(raw)) : raw;
    };

    // A textarea's value owns its text from here, before its first write may be queued behind
    // the children's.
    if (Object.hasOwn(props, 'value') && isTextValueProperty('value', el.localName))
    {
        boundText.set(el, '');
    }

    // for...in rather than Object.entries: this runs once per element created, and entries()
    // allocates an array of tuples each call.
    for (const key in props)
    {
        // for...in also walks INHERITED enumerable keys, so one prototype-pollution gadget
        // (`Object.prototype.onclick = '...'`) would inject its attribute onto every element ever
        // created. Own properties only, matching the serializer.
        if (!Object.hasOwn(props, key))
        {
            continue;
        }
        if (adopting)
        {
            // A ref or a getter before this one can have mounted something else over the page.
            assertAdopting(el, el);
        }

        if (CONTENT_PROPERTIES.has(key))
        {
            if (key === owner?.key)
            {
                bindProperty(el, key, body, peer, adopting, keep);
                bodyApplied = true;
            }
            continue;
        }
        const value = props[key];
        // `ref` is never a DOM attribute: it hands the element back to the caller. Must run
        // before the reactive-function branch below, or a ref callback would be mistaken for a
        // reactive attribute.
        if (key === 'ref')
        {
            applyRef(el, value);
            continue;
        }

        const eventType = hostEventType(key);
        if (eventType !== null)
        {
            attachEvent(el, eventType, value);
            continue;
        }
        if (isReservedHostAttribute(key))
        {
            throw new TypeError(reservedHostAttributeMessage(key));
        }

        bindProperty(el, key, value, peer, adopting, keep);
    }
    // A non-enumerable owner, or one removed by an earlier getter, still owns the captured value.
    if (owner !== null && !bodyApplied)
    {
        bindProperty(el, owner.key, body, peer, adopting, keep);
    }
}

/**
 * Whether hydration may leave a served element's attributes alone where they are right. Not where a
 * component has a ref to it or a handler for an event of its own: the element may have loaded before
 * hydration, and writing `src` again makes it tell once more. Not a custom element, which keeps its
 * state where it likes. Nor a frame on a page the person came back to: the browser shows the document
 * it had then, whatever `src` says now.
 *
 * @internal
 */
function mayKeepServed(tag: string, props: Props): boolean
{
    if (tag.includes('-') || (/^(?:iframe|object|embed)$/.test(tag) && cameBack()))
    {
        return false;
    }
    return !Object.keys(props).some(key =>
    {
        const type = hostEventType(key);
        if (type === null ? key !== 'ref' : isDelegatedEvent(type))
        {
            return false;
        }
        // Behind a getter it counts as given: reading it here would run the getter twice.
        const own = Object.getOwnPropertyDescriptor(props, key);
        return own?.get !== undefined || Boolean(own?.value);
    });
}

/** Whether the person reached this page by going back or forward. @internal */
function cameBack(): boolean
{
    // Optional, because a DOM without a browser may not have the entries.
    const visit = performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
    return visit?.type === 'back_forward';
}

function bindProperty(el: HTMLElement, key: string, value: unknown, peer: PeerAttr, adopting: boolean, keep: boolean): void
{
    if (typeof value === 'function')
    {
        createEffect(() =>
        {
            const resolved = resolveReactive(value);
            if (adopting)
            {
                // The getter can have mounted something else over the page.
                assertAdopting(el, el);
            }
            setProperty(el, key, resolved, peer, adopting, keep);
            // An update writes as on an element that was built here.
            adopting = false;
        });
    }
    else
    {
        setProperty(el, key, value, peer, adopting, keep);
    }
}

/**
 * Calls a reactive value while it is still a function, down to a concrete result.
 *
 * One `() =>` wrapper is the common case, but some wrapped expressions already evaluate to
 * a getter themselves - `classList()` returns `() => string`, and `{ p.title }` where
 * `p.title` is a getter compiles to `() => (p.title)`. Calling once would hand the inner
 * function to setProperty or buildNode, which stringify it, rendering source text into the
 * DOM.
 *
 * Reads happen inside the caller's effect, so every signal touched on the way down is
 * tracked and the binding stays fine-grained.
 *
 * @internal
 */
export const resolveReactive: (value: unknown) => unknown = resolveThunks;

/**
 * Hands the created element back to the caller, through a ref object's `.current` or a
 * callback. A ref is never rendered as an attribute.
 *
 * It fires at CONSTRUCTION, before the element is inserted, so layout reads here return
 * zeros and connection-dependent widgets fail. Capture the element in the ref and do
 * connected-time work in onMount, which runs once the synchronous render has inserted it.
 *
 * @internal
 */
function applyRef(el: HTMLElement, ref: unknown): void
{
    // The handler-value convention holds for refs too: null, undefined and false all mean "no
    // ref", so a conditional ref needs no ternary. Anything else throws the same rule text the
    // serializer uses, so no mode accepts a program another refuses.
    if (ref === null || ref === undefined || ref === false)
    {
        return;
    }
    if (typeof ref === 'function')
    {
        (ref as (element: HTMLElement) => void)(el);
        return;
    }
    if (typeof ref === 'object' && 'current' in ref)
    {
        (ref as { current: HTMLElement | null }).current = el;
        return;
    }
    throw new TypeError(refValueMessage(typeof ref));
}

/**
 * Sets a single property or attribute on a DOM element. What a value is written as is
 * {@link attributeText}'s answer, as on the server. Where a property holds the state it is assigned,
 * with what the parser would make of that text.
 *
 * Every attribute write is gated by the same {@link assertSafeAttribute} policy the SSR
 * serializer enforces: an invalid NAME throws the framework's error instead of letting
 * setAttribute abort the render with a bare InvalidCharacterError, and a non-function
 * `on*` VALUE throws instead of being written as a live inline handler. The throw is
 * deliberate (not a drop-and-warn): the serializer already fails loud for the identical
 * input, and a divergence between the two paths would let the same props render on one
 * side and vanish on the other.
 *
 * @param el - The DOM element
 * @param key - The property/attribute name
 * @param value - The value to set
 * @param adopting - Whether this is hydration's write over what the server wrote
 * @param keep - Whether it may leave an attribute alone that is right (see {@link mayKeepServed})
 *
 * @internal
 */
function setProperty(el: HTMLElement, key: string, value: unknown, peer: PeerAttr, adopting = false, keep = false): void
{
    const tag = el.localName;
    const row = ATTRIBUTES.get(key);
    // Most rows only say how a value is read, and are written as an attribute.
    if (row !== undefined && typeof row.value === 'string' && row.value !== 'presence' && assignProperty(el, key, value, tag, row))
    {
        return;
    }
    const text = attributeText(key, value, tag, el);
    assertSafeAttribute(key, value, text, tag, peer);
    // Writing `src` again loads a frame, a sound or an image again, also with the text it has, and a sound
    // stays as the person has switched it until `muted` changes. Any other attribute is compared at
    // hydration only, as reading each before its write costs more than it saves.
    const sound = row?.value === 'presence' && row.property?.has(tag) === true;
    const right = (adopting || sound || key === 'src') && el.getAttribute(key) === text;
    if (right && (keep || (!adopting && !tag.includes('-'))))
    {
        return;
    }
    if (text === null)
    {
        el.removeAttribute(key);
    }
    else
    {
        el.setAttribute(key, text);
    }

    // The `muted` attribute mutes an element only until its property is set, and in Chromium only as the
    // element is created. A served element is as its attribute says, or as the person left it since.
    if (sound && !right)
    {
        (el as unknown as Record<string, unknown>)[key] = text !== null;
    }
}

/**
 * Assigns a value to the property that takes it, and says whether that is all there is to write.
 *
 * @internal
 */
function assignProperty(el: HTMLElement, key: string, value: unknown, tag: string, row: AttributeRow): boolean
{
    const target = el as unknown as Record<string, unknown>;
    if (row.value === 'content')
    {
        const content = value ?? '';
        const holder = (key === 'textContent' ? childrenHost(el) : el) as unknown as Record<string, unknown>;
        // textContent coerces non-null values as DOM strings.
        holder[key] = key === 'textContent' && el.namespaceURI === NAMESPACE_URIS.html && contentModel(tag) === 'raw-text-parsed'
            ? neutralizeRawText(tag, String(content))
            : content;
        return true;
    }
    if (!row.property?.has(tag))
    {
        // A custom or a foreign element defines what its property takes. On any other this is an attribute.
        const own = tag.includes('-') || el.namespaceURI !== NAMESPACE_URIS.html;
        if (own)
        {
            target[key] = value;
        }
        return own;
    }
    // `<select>.value` cannot simply be assigned: with no matching <option> yet the write is a
    // silent no-op, so it is parked and re-tried when children arrive. See select-value.ts.
    if (isChildResolvedProperty(key, tag))
    {
        writeSelectValue(el as HTMLSelectElement, value);
        return true;
    }
    if (isTextValueProperty(key, tag))
    {
        writeTextValue(el as HTMLTextAreaElement, value);
        return true;
    }
    const text = valueText(value, row.value);
    if (row.value === 'truth')
    {
        // `disabled` is its attribute, so a text such as `disabled="disabled"` is written there, as it is
        // served. Of a <style> it is the property alone.
        if (text && key === 'disabled' && tag !== 'style')
        {
            return false;
        }
        target[key] = text !== null;
        return true;
    }
    target[key] = text ?? '';
    if (text === null)
    {
        // Most of these keep the value in the attribute. Without it a checkbox posts "on" and an option is its text.
        el.removeAttribute(key);
    }
    if (tag === 'option')
    {
        // An <option>'s value is what RESOLVES its select's value, and a property assignment produces no
        // mutation record, so no MutationObserver can see it: the owning select is settled here. While the
        // option is detached, the select's own childList observer covers it when it attaches.
        // Walked explicitly rather than with `closest('select')`: an option's only valid
        // parents are <select>, <optgroup>, and <datalist>, so this is exact - and `closest`
        // is not reliable across the DOM implementations the suite runs on.
        const parent = el.parentElement;
        const owner = parent === null ? null
            : parent.localName === 'select' ? parent
                : parent.localName === 'optgroup' ? parent.parentElement : null;
        settleSelectValue(owner);
    }
    return true;
}

/**
 * Sets one prop on an element the way the compiled `dom` target does: resolve
 * any getter-chain to a concrete value, then apply it with the same
 * property-vs-attribute semantics as {@link applyProps}. This is the trimmed
 * counterpart to a pass through applyProps - the compiler knows the dependencies,
 * so it emits one `setProp` per binding with no props object and no dispatch
 * loop. Wrap reactive bindings in createEffect; call it once for static ones.
 *
 * @example
 * ```ts
 * createEffect(() => setProp(el, 'href', url())); // reactive attribute
 * setProp(el, 'class', 'card');                    // static, set once
 * ```
 *
 * @internal Compiler-emitted runtime; not part of the application API.
 */
export function setProp(el: HTMLElement, name: string, value: unknown): void
{
    setProperty(el, name, resolveReactive(value), (attr) => el.getAttribute(attr));
}

/**
 * Whether a children list contains anything that would render: nullish and `false`
 * entries are skip markers in every mode, so a list of only those is "no children"
 * for the structural rules h() enforces before dispatch.
 *
 * @internal
 */
function hasRenderableChildren(children: readonly Child[]): boolean
{
    for (const child of children)
    {
        if (child === null || child === undefined || child === false)
        {
            continue;
        }
        if (Array.isArray(child))
        {
            if (hasRenderableChildren(child))
            {
                return true;
            }
            continue;
        }
        return true;
    }
    return false;
}

/**
 * Appends multiple children to a parent, flattening arrays.
 *
 * @param parent - The DOM element to append to
 * @param children - The children to append (may contain arrays)
 *
 * @internal
 */
function appendChildren(parent: HTMLElement | DocumentFragment, children: Child[]): void
{
    for (const child of children)
    {
        appendChild(parent, child);
    }
}

/**
 * Appends a single child to a parent DOM element, handling all child types:
 *   - null/undefined/false -> skip (conditional rendering)
 *   - Child[] -> flatten and process each item
 *   - HTMLElement -> append directly
 *   - string/number -> create Text node
 *   - function -> reactive child, wrapped in effect
 *
 * @param parent - The DOM element to append to
 * @param child - The child to render
 *
 * @internal
 */
/**
 * Appends ONE child, normalising every shape the renderer can produce: an array (a
 * fragment), a getter (a reactive text node), any DOM node, a slot handle, or a primitive
 * (a text node). Exported because the ROOT append in `render` must use this same routine -
 * a fragment-rooted component returns the array form, whose static text children are plain
 * strings, and a hand-rolled root loop that only knew about Nodes crashed on them.
 *
 * @internal
 */
export function appendChild(parent: HTMLElement | DocumentFragment, child: Child): void
{
    if (child === null || child === undefined || child === false)
    {
        return;
    }

    if (Array.isArray(child))
    {
        appendChildren(parent, child);
        return;
    }

    if (typeof child === 'function')
    {
        const textNode = document.createTextNode('');
        parent.appendChild(textNode);
        driveReactiveChild(textNode, child);
        return;
    }

    // Any DOM node is appended directly. This covers HTMLElement, SVG/MathML elements
    // (which are SVGElement/Element, NOT HTMLElement - checking only HTMLElement would
    // stringify them to "[object SVG...Element]"), Text/Comment nodes, and a
    // DocumentFragment (how <For> mounts its rows with no wrapper: appending the
    // fragment moves its markers + rows directly into `parent`). <For> reaches here via
    // its `as unknown as HTMLElement` return, so `child` isn't statically a Node.
    const type = domNodeType(child);
    if (type !== undefined)
    {
        const node = child as unknown as Node;
        parent.appendChild(type === 11 ? filled(node as DocumentFragment) : node);
        return;
    }

    // A route slot handle placed in a hand-written h() tree: it places its own markers
    // and effect. Checked before the coercion fallback, which would stringify it.
    if (isSlotHandle(child))
    {
        slotDriverOf(child).place(parent, null);
        return;
    }

    if (isHydrationNode(child))
    {
        appendChild(parent, child.node() as unknown as Child);
        return;
    }

    // Last-resort child coercion: primitives stringify correctly; a plain object is caller error surfaced visibly rather than thrown mid-render.
    parent.appendChild(document.createTextNode(String(child)));
}

/**
 * Materialises a MULTI-NODE reactive value - an array (`{ items().map(...) }`) or a
 * DocumentFragment (a `<For>`, or a branch's node group) - as DIRECT siblings in front of `anchor`,
 * never inside a wrapper element. A `display:contents` wrapper would be ignored by `<select>`'s
 * option model, break `<table>` row parsing, and be invalid inside `<ul>`/`<svg>`, so the value's
 * nodes must be direct children of the real parent. The items of an array are built into the live parent
 * first (so any reactive binding inside an item anchors to that real parent, not a throwaway fragment),
 * then moved into place. A `null` anchor appends, for a static value that fills its element
 * ({@link placeStatic}). The ONE multi-node materialiser every reactive-hole driver shares.
 *
 * @internal
 */
function spliceMultiNode(parent: Node, value: unknown[] | Node, anchor: ChildNode | null): void
{
    if (!Array.isArray(value))
    {
        // A fragment empties into the parent, so its children become direct children with no
        // wrapper - the same guarantee the array branch gives, for a `<For>`/branch node group.
        parent.insertBefore(isFragment(value) ? filled(value) : value, anchor);
        return;
    }
    // A LITERAL handle among a reactive array's members would place, but the hole
    // then owns the slot's markers as plain disposable nodes: the next swap strands
    // the segment's root and leaves the handle claimed forever. Refused (DEV throw,
    // prod warn); a getter member resolving to a handle is fine - it gets its own
    // binding with full slot support.
    refuseArraySlotMembers(value);
    if (anchor === null)
    {
        appendChildren(parent as HTMLElement, value as Child[]);
        return;
    }
    // Kept markup can come from this very parent, so a mark tells what was added, not a count.
    const mark = parent.appendChild(document.createTextNode(''));
    try
    {
        appendChildren(parent as HTMLElement, value as Child[]);
    }
    finally
    {
        // Half a value goes into the range too, which is emptied before the next one.
        while (mark.nextSibling !== null)
        {
            parent.insertBefore(mark.nextSibling, anchor);
        }
        parent.removeChild(mark);
    }
}

/** Whether all there is from `first` up to `close` is this value already: the nodes, or the range a fragment stands for. @internal */
function stands(value: unknown, first: ChildNode, close: ChildNode): boolean
{
    if (isFragment(value))
    {
        return holdsRange(value, first, close);
    }
    let at: ChildNode | null = first;
    for (const item of Array.isArray(value) ? value as unknown[] : [value])
    {
        if (at === null || at === close || placed(item) !== at)
        {
            return false;
        }
        at = at.nextSibling;
    }
    return at === close;
}

/** Refuses LITERAL slot handles among a reactive array's members, recursively. @internal */
function refuseArraySlotMembers(children: readonly unknown[]): void
{
    for (const child of children)
    {
        if (Array.isArray(child))
        {
            refuseArraySlotMembers(child);
        }
        else if (isSlotHandle(child))
        {
            refuseSlotHandle(child, 'a reactive array value',
                'Place the slot directly ({ props.children }), not inside an array the hole rebuilds.');
        }
    }
}

/**
 * Removes every node strictly between `open` and `close`, read live, so nodes an inner hole or For
 * added after the last swap go too.
 *
 * @internal
 */
function clearRange(parent: Node, open: ChildNode, close: ChildNode): void
{
    let node = open.nextSibling;
    let range: DocumentFragment | null = null;
    while (node !== null && node !== close)
    {
        const next = node.nextSibling;
        range = takeOff(node, parent, range);
        node = next;
    }
}

/**
 * Ends the scope of a multi-node value, then the destroy hooks of each node between the bounds,
 * read live like {@link clearRange}.
 *
 * @internal
 */
function endRange(open: ChildNode, close: ChildNode, dispose: DisposeFn): void
{
    const errors: unknown[] = [];
    attempt(dispose, errors);
    for (let node = open.nextSibling; node !== null && node !== close; node = node.nextSibling)
    {
        drainDestroyHooks(snapshotDestroyTargets(node), errors);
    }
    reportTeardownErrors(errors);
}

/** A route slot that a hole shows, and what takes it out again. @internal */
interface PlacedSlot
{
    handle: SlotHandle;
    dispose: DisposeFn;
}

/**
 * Places a route slot in front of `before`, in a root of its own: it stays while later runs of
 * the hole resolve to the same handle.
 *
 * @internal
 */
function placeSlot(handle: SlotHandle, parent: Node, before: ChildNode): PlacedSlot
{
    return createBranchRoot((dispose) =>
    {
        slotDriverOf(handle).place(parent, before);
        return { handle, dispose };
    });
}

/**
 * Wires the reactive-child effect onto an existing node: evaluates `child`
 * per run inside a per-run root and patches `initialNode` (or its
 * replacement) in place. The parent is read from the current node on every
 * run, because a branch builds into a DocumentFragment that then moves, and
 * after the value is built, because that can take the node out of the page.
 *
 * @internal
 */
function driveReactiveChild(initialNode: ChildNode, child: () => unknown): void
{
    let currentNode: ChildNode = initialNode;
    // Set while the value is an array or a node: currentNode is then an empty text node opening the
    // range and this closes it. So a swap clears what the value's holes and Fors put between, and a
    // node that is shown elsewhere by then has left its place behind.
    let end: ChildNode | null = null;

    // A route slot handle this binding currently has PLACED (a hand-written conditional
    // outlet, `() => cond() ? props.children : <span/>`). Held OUTSIDE the per-run roots:
    // a same-handle re-resolution must be a no-op (the live-placement rule), and only a
    // genuine handle <-> non-handle transition disposes or places. The empty text node
    // stays as the binding's anchor; the slot's markers live in front of it.
    let placedSlot: PlacedSlot | null = null;
    onRootDispose(() =>
    {
        placedSlot?.dispose();
        placedSlot = null;
    });

    /** One update of this reactive child. */
    function update(): void
    {
        let localDispose!: DisposeFn;
        // Set once something fails. Taking a route slot away can, and the new value shows anyway.
        let errors: unknown[] | null = null;
        try
        {
            // Evaluate the child inside a per-run root. This is critical:
            // building an element here (e.g. `h('span', {}, () => count())`)
            // creates nested effects, and they must be owned by THIS root so
            // they die when we swap. Evaluating outside the root leaks them -
            // exactly what the leak-regression suite guards against.
            const value = createBranchRoot((d) =>
            {
                localDispose = d;
                return placed(resolveReactive(child));
            });
            const place = currentNode.parentNode;
            if (place === null && isRetired(getOwner()))
            {
                // Building the value closed the page this hole was on.
                localDispose();
                return;
            }
            const parent = place as Node;
            if (placedSlot !== null && placedSlot.handle !== value)
            {
                // Out of the hole, which re-arms the handle. The page in it can throw as it goes.
                errors = [];
                attempt(placedSlot.dispose, errors);
                placedSlot = null;
            }
            const nodes = Array.isArray(value) || domNodeType(value) !== undefined;
            if (end !== null && !nodes)
            {
                clearRange(parent, currentNode, end);
                parent.removeChild(end);
                end = null;
            }

            // Route slot handle resolved by a hand-written reactive child - the appendChild
            // analog of driveHoleRange's branded branch (EVERY writer carries
            // the dispatch; without this the coercion below renders '[object Object]').
            if (isSlotHandle(value))
            {
                if (placedSlot !== null)
                {
                    localDispose();
                    return;
                }
                // Reset the binding's anchor to an empty text node; the slot places its
                // marker pair (and content) immediately in front of it.
                if (currentNode.nodeType !== 3 || (currentNode as Text).data !== '')
                {
                    const placeholder = document.createTextNode('');
                    parent.replaceChild(placeholder, currentNode);
                    currentNode = placeholder;
                }
                placedSlot = placeSlot(value, parent, currentNode);
                localDispose();
                // NO per-run cleanup: it would run before every re-run and tear the
                // placement down under a same-handle re-resolution. Final teardown is the
                // onRootDispose above; a handle -> non-handle transition disposes in-body.
                return;
            }

            // Fast path: primitive into the existing text node. The common
            // reactive child is a string or number (`() => `Count: ${ count() }``).
            // Update the live text node in place rather than building a
            // replacement and swapping it - no DOM node churn per tick, matching
            // fine-grained renderers like Solid. A primitive owns nothing, so
            // dispose this run's (empty) root now and register no cleanup.
            //
            // Only taken when the current node is already a text node, so
            // element/text transitions still take the full rebuild path below
            // (which tears down the old subtree).
            if (currentNode.nodeType === 3 /* Node.TEXT_NODE */ && isPrimitiveValue(value))
            {
                (currentNode as Text).data = primitiveToText(value);
                localDispose();
                return;
            }

            // Nodes stand between the bounds as direct siblings, so a reactive list or `<For>` stays
            // valid inside `<select>`, `<table>`, `<ul>` and `<svg>`.
            if (nodes)
            {
                if (end === null)
                {
                    const start = document.createTextNode('');
                    end = document.createTextNode('');
                    parent.insertBefore(start, currentNode);
                    parent.replaceChild(end, currentNode);
                    currentNode = start;
                }
                const first = currentNode.nextSibling as ChildNode;
                if (!stands(value, first, end))
                {
                    clearRange(parent, currentNode, end);
                    spliceMultiNode(parent, value as unknown[] | Node, end);
                }
                const open = currentNode;
                const close = end;
                onCleanup(() => endRange(open, close, localDispose));
                return;
            }

            // Full path: materialise the value and swap it in. The root stays
            // alive - it owns the new subtree's effects until the next run or
            // dispose, when the cleanup below tears it (and the node's
            // components) down.
            const nextNode = buildNode(value);
            if (nextNode !== currentNode)
            {
                parent.replaceChild(nextNode, currentNode);
                currentNode = nextNode;
            }

            onCleanup(() => endNode(currentNode, localDispose));
        }
        catch (error)
        {
            // Half a value: its effects go with the run that failed.
            (errors ??= []).push(error);
            attempt(localDispose, errors);
        }
        finally
        {
            if (errors !== null)
            {
                reportTeardownErrors(errors);
            }
        }
    }

    createContentEffect(false, update);
}

/**
 * Whether a reactive value can be rendered as plain text in a single text
 * node: strings and numbers, plus the "render nothing" values that become an
 * empty string. Elements and arrays are not primitives; they need the full
 * build/swap path. Kept in sync with buildNode's primitive handling.
 *
 * @internal
 */
function isPrimitiveValue(value: unknown): value is string | number | null | undefined | false
{
    return (
        typeof value === 'string' ||
        typeof value === 'number' ||
        value === null ||
        value === undefined ||
        value === false
    );
}

/**
 * Converts a primitive reactive value to the text it should show.
 * `null` / `undefined` / `false` render as empty (the same "nothing here"
 * convention buildNode uses); strings and numbers stringify.
 *
 * @internal
 */
function primitiveToText(value: string | number | null | undefined | false): string
{
    if (value === null || value === undefined || value === false)
    {
        return '';
    }

    return String(value);
}

/**
 * Coerces a SINGLE-node reactive value (a scalar, an element, or any other DOM node) into one
 * ChildNode, for the reactive-child path to swap in place. MULTI-node values - arrays and
 * DocumentFragments - are NOT this function's job: every caller special-cases them through
 * {@link spliceMultiNode} first (direct children, no wrapper), so an array/fragment never reaches
 * here. This keeps a single honest contract - one value in, one node out - with no `display:contents`
 * wrapper smuggling N nodes past a single-node interface.
 *
 * @internal
 */
function buildNode(value: unknown): ChildNode
{
    if (value === null || value === undefined || value === false)
    {
        return document.createTextNode('');
    }

    if (domNodeType(value) !== undefined)
    {
        return value as ChildNode;
    }

    // Last-resort text coercion: primitives stringify correctly; a plain object is caller error surfaced visibly rather than thrown mid-render.
    return document.createTextNode(String(value));
}

/** Read the browser's own Node brand, including nodes adopted from another window. */
function domNodeType(value: unknown): number | undefined
{
    if (typeof value !== 'object' || value === null)
    {
        return undefined;
    }
    try
    {
        return Reflect.get(Node.prototype, 'nodeType', value);
    }
    catch
    {
        // The DOM getter rejects non-nodes, even objects with a nodeType of their own.
        return undefined;
    }
}

function isFragment(value: unknown): value is DocumentFragment
{
    // Skip the brand read for local elements and text nodes on the single-node path.
    if (value instanceof Element || value instanceof Text)
    {
        return false;
    }
    return domNodeType(value) === 11;
}

/**
 * Coerces a control-flow branch result (the value a `Show`/`Switch`/`Dynamic` branch thunk returns)
 * into something insertable into the branch's co-range, or null to insert nothing.
 *
 * A multi-child branch (`<Show when={x}><A/><B/></Show>`) or a list branch
 * (`<Show when={x}>{items().map(...)}</Show>`) produces an ARRAY; an array (and a
 * `<For>`-style DocumentFragment) is returned as a DocumentFragment whose items are
 * DIRECT children - never a `display:contents` span. The caller inserts it with
 * `insertBefore(fragment, endMarker)`, which moves those items straight into the real
 * parent between the co-range markers, so a branch list is valid inside `<select>`,
 * `<table>`, `<ul>` (a wrapper element is not). This is the same guarantee a reactive
 * array hole already gets; it now holds for control-flow branches too.
 *
 * `null`/`undefined`/`false` render nothing (no stray empty text node, matching SSR,
 * which skips them - so client and server agree and hydration does not mismatch). Any
 * other value becomes a single text/DOM node via buildNode.
 *
 * @internal Compiler/runtime helper; not part of the application API.
 */
export function materializeChild(value: unknown): Node | null
{
    if (value === null || value === undefined || value === false)
    {
        return null;
    }
    if (isHydrationNode(value))
    {
        return materializeChild(value.node());
    }

    // A route slot handle passes THROUGH: this function has no position data (one value
    // in, one node out), so the caller's appendToCo performs the actual placement - the
    // dispatch stays single-sited. The cast is the pass-through, not a coercion.
    if (isSlotHandle(value))
    {
        return value as unknown as Node;
    }

    if (Array.isArray(value))
    {
        const fragment = document.createDocumentFragment();
        // appendChildren resolves getters/nested arrays/nodes through the full pipeline;
        // items become the fragment's direct children, then move into the co-range as a
        // group when the fragment is inserted before the end marker.
        appendChildren(fragment, value as Child[]);
        return fragment;
    }

    // A <For> (and any branch returning a DocumentFragment) is moved in directly so its
    // rows become the co-range's own children - no wrapper element.
    if (isFragment(value))
    {
        return filled(value);
    }

    return buildNode(value);
}

// Template-clone bindings. The compiler's `dom` target hoists a region's
// static structure into a tmpl() and emits these two calls for the dynamic
// parts of each clone - the same machinery h() wires per element, applied
// to existing nodes.

/**
 * Applies props (events, reactive attributes, refs, DOM properties) to an
 * existing element - the template path's equivalent of the prop wiring h()
 * does at creation. Compiled `dom`-target code calls this on cloned nodes;
 * the dispatch (and the event-attachment model) is byte-identical to h()'s.
 *
 * @param el - The element inside a template clone
 * @param props - The dynamic props the compiler collected for it
 *
 * @internal Compiler-emitted runtime; not part of the application API.
 */
export function bindProps(el: HTMLElement, props: Props): void
{
    applyProps(el, props);
}

/**
 * Materialises an expression hole at a template `<!--[--><!--]-->` anchor pair.
 * The template clone carries an empty anchor range (the same scheme SSR emits
 * and hydration adopts); `openAnchor` is the `<!--[-->` comment and
 * its `nextSibling` is the matching `<!--]-->`. A function child becomes the
 * standard reactive child binding driven between the anchors (only that range
 * updates on change); any other value is placed once and the now-unneeded
 * anchors are removed so static holes leave clean DOM.
 *
 * @param openAnchor - The hole's open-anchor comment inside a template clone
 * @param child - The hole's compiled value
 *
 * @internal Compiler-emitted runtime; not part of the application API.
 */
export function bindHole(openAnchor: ChildNode, child: Child): void
{
    const parent = openAnchor.parentNode as HTMLElement;
    const closeAnchor = openAnchor.nextSibling as ChildNode;

    if (typeof child === 'function')
    {
        driveHoleRange(parent, openAnchor, closeAnchor, [], child);
        return;
    }

    // Static (non-function) child, placed once. A MULTI-node value (array or fragment) must go in as
    // DIRECT children before the close anchor - the same treatment the reactive path gives - because
    // buildNode coerces a SINGLE node only; passing it an array would stringify it (`[object ...]`).
    const value = placed(child);
    if (Array.isArray(value) || isFragment(value))
    {
        spliceMultiNode(parent, value, closeAnchor);
    }
    else
    {
        parent.insertBefore(buildNode(value), closeAnchor);
    }
    parent.removeChild(openAnchor);
    parent.removeChild(closeAnchor);
}

/**
 * Drives a hole that is its element's ONLY child (`<td>{ expr }</td>`): no anchor pair exists in
 * the clone. A reactive child is driven by the shared {@link driveHoleRange} with `null` bounds,
 * which it replaces with two empty text nodes the first time the value is not a primitive, so a
 * primitive-only cell never pays for them and a Portal targeting the element keeps its content. It
 * gets the exact same scalar fast-path, multi-node direct-children rendering (arrays and `<For>`
 * fragments, NO `display:contents` wrapper), swap teardown, and component-destroy hooks as an
 * anchored hole. A static (non-function) child is placed once with no effect at all.
 *
 * @param el - The element the hole fills, or the content of a template
 * @param child - The hole's value: a getter for a reactive hole, or the value itself
 *
 * @internal Compiler-emitted runtime; not part of the application API.
 */
export function bindContent(el: HTMLElement | DocumentFragment, child: Child): void
{
    if (typeof child === 'function')
    {
        driveHoleRange(el, null, null, [], child);
        return;
    }

    placeStatic(el, placed(child));
}

/**
 * Places a STATIC only-child value into `el` once, with no effect: a multi-node value (array or
 * fragment) as direct children (no wrapper), anything else as one coerced node.
 *
 * @internal
 */
function placeStatic(el: HTMLElement | DocumentFragment, value: unknown): void
{
    if (Array.isArray(value) || isFragment(value))
    {
        spliceMultiNode(el, value, null);
        return;
    }

    el.appendChild(buildNode(value));
}

/**
 * Drives a cloned `<textarea>`'s or `<title>`'s static text and holes as one text node, which one
 * effect keeps current; a textarea whose value owns its text is left to the value.
 *
 * @param el - The textarea or title inside a template clone
 * @param parts - Its children in order: strings, and each hole's value or getter
 *
 * @internal Compiler-emitted runtime; not part of the application API.
 */
export function bindText(el: HTMLElement, ...parts: Child[]): void
{
    driveText(el, parts, false);
}

/**
 * Keeps an escapable raw-text element's text equal to its joined children, holding no node, so a
 * node something else replaced is followed. A value-owned textarea is skipped.
 *
 * @internal
 */
function driveText(el: HTMLElement, parts: readonly Child[], adopting: boolean): void
{
    if (boundText.has(el))
    {
        return;
    }
    const tag = el.localName;
    const write = (): void =>
    {
        const text = joinText(tag, parts);
        if (adopting)
        {
            // A getter among them can have mounted something else over the page.
            assertAdopting(el, el);
        }
        setText(el, text);
    };
    if (holdsGetter(parts))
    {
        createEffect(write);
    }
    else
    {
        write();
    }
}

/**
 * Writes a textarea's value, then its default text, when the value differs: an echo writes nothing,
 * and the value first leaves the caret at the end; in a reset, an equal value writes the default.
 *
 * @internal
 */
function writeTextValue(el: HTMLTextAreaElement, value: unknown): void
{
    const text = textValue(value);
    boundText.set(el, text);
    if (el.value !== normalizeLineBreaks(text))
    {
        el.value = text;
        setText(el, text);
    }
    else if (resetPending(el))
    {
        // Written while its form's reset is dispatched: a reset that runs restores this text.
        setText(el, text);
    }
    watchFormResets();
}

/**
 * Wires one event handler through the language's single attachment model - the
 * same {@link attachEvent} h(), spreads, and hydration use, including its
 * handler-value rule (nullish is a no-op, any other non-function throws).
 *
 * @param el - The element the handler belongs to
 * @param type - The lowercase event type (`'click'`)
 * @param handler - The handler to invoke
 *
 * @internal Compiler-emitted runtime; not part of the application API.
 */
export function bindEvent(el: HTMLElement, type: string, handler: unknown): void
{
    attachEvent(el, type, handler);
}

/**
 * Places a component's result at the slot marker in a template clone.
 * A getter replaces the marker on its first run and continues updating there.
 * Arrays and fragments place their children directly inside the parent.
 *
 * @param marker - The slot's placeholder comment inside a template clone
 * @param made - The component invocation's return value
 *
 * @internal Compiler-emitted runtime; not part of the application API.
 */
export function bindSlot(marker: ChildNode, made: unknown): void
{
    const parent = marker.parentNode as Node;
    const result = placed(made);
    // A compiled <Outlet/> returns the route slot handle; it places its own markers and
    // effect at the slot position.
    if (isSlotHandle(result))
    {
        slotDriverOf(result).place(parent, marker);
    }
    else if (typeof result === 'function')
    {
        driveReactiveChild(marker, result as () => unknown);
        return;
    }
    else if (Array.isArray(result) || isFragment(result))
    {
        // A fragment-root component lowers to the array of its roots. The h()-tree path that
        // serves SSR and hydration already accepts one, so the clone path must too, or the same
        // component renders on the server and throws in the browser, blanking the page.
        spliceMultiNode(parent, result, marker);
    }
    else if (result !== null && result !== undefined && result !== false)
    {
        parent.insertBefore(buildNode(result), marker);
    }
    parent.removeChild(marker);
}

/**
 * Whether hydration takes over what a hole answered, a {@link HydrationNode} or a list of children, as it
 * is: built anew in hydrate mode, markup in it would read `[object Object]`. A list of values alone is built
 * anew, which corrects their text, and so is one that holds a getter beside some other object.
 *
 * @internal
 */
function containsHydrationNode(value: unknown): boolean
{
    if (!Array.isArray(value))
    {
        return isHydrationNode(value);
    }
    const items: unknown[] = value.flat(Infinity);
    return items.some(isHydrationNode) || (items.some((item) => typeof item === 'function')
        && !items.some((item) => typeof item === 'object' && item !== null));
}

/**
 * Drives a reactive hole and patches its content in place as `child` re-runs. The range is
 * everything strictly between `openAnchor` and `closeAnchor`: the `<!--[-->` and `<!--]-->`
 * comments for an anchored hole, two empty text nodes for a slot-hole, or `null` and `null` for the
 * anchor-free only-child case, which owns at most its text node until a non-primitive value gives
 * it two empty text bounds. A swap clears whatever lies between the bounds, including nodes a
 * value's own holes and Fors added. This is the ONE reactive-hole driver, shared by
 * {@link bindHole} (fresh template clone - range starts empty), {@link bindContent} (anchor-free,
 * `closeAnchor` null), {@link adoptReactiveHole} (hydration - range starts filled with server
 * content) and {@link adoptSlotHole}. Scalars patch the existing text node in place (no flash, node
 * identity preserved); multi-node values (arrays and fragments) render as direct children via
 * {@link spliceMultiNode}; single element/node values swap. `parent` holds an only-child hole's
 * text and bounds; a bounded range is found through its close bound, wherever the page moved it.
 *
 * When `hydrating`, the FIRST effect run adopts the server content: a hole that returns element/list
 * markup evaluates to hydration descriptors (h() runs in hydrate mode), which are claimed against the
 * server nodes via {@link hydrateChild} instead of being rebuilt. A primitive hole skips adoption and
 * reuses the server text node through the scalar fast-path. Later runs behave like the DOM path.
 *
 * @internal
 */
function driveHoleRange(parent: Node, openAnchor: ChildNode | null, closeAnchor: ChildNode | null, content: ChildNode[], child: () => unknown, hydrating = false, adoptedSlot: unknown = null, adoptedSlotDispose: DisposeFn | null = null): void
{
    // The range's lone text node while the hole shows a primitive, patched in place.
    let textNode: Text | null = content.length === 1 && content[0]?.nodeType === 3 ? content[0] as Text : null;
    // Whether the bounds are an only-child hole's own empty text nodes, which it drops again once
    // the range is empty, as at an initially empty hole.
    let lazyBounds = false;
    const dropEmptyBounds = (): void =>
    {
        if (lazyBounds && openAnchor !== null && closeAnchor !== null && openAnchor.nextSibling === closeAnchor)
        {
            parent.removeChild(openAnchor);
            parent.removeChild(closeAnchor);
            openAnchor = null;
            closeAnchor = null;
            lazyBounds = false;
        }
    };
    let firstRun = hydrating;

    // A route slot handle the hole currently has PLACED. Held OUTSIDE the per-run root:
    // a re-run that resolves the SAME handle must be a no-op (the live-placement rule
    // forbids re-placement while live), and only a genuine handle <-> non-handle
    // transition disposes or places. `adoptedSlot` seeds this for a hydrated slot-hole
    // whose range the adoption walk already claimed (the consumed first run below then
    // only re-reads to establish subscriptions and record the value).
    let placedSlot: PlacedSlot | null = null;
    let consumeFirstRun = false;
    if (adoptedSlot !== null && isSlotHandle(adoptedSlot))
    {
        // The REAL disposer (the root adoptSlotHole wrapped the adoption in): without
        // it a later handle -> non-handle transition cannot tear the adopted placement
        // down, and the old range survives beside the new value.
        placedSlot = { handle: adoptedSlot, dispose: adoptedSlotDispose ?? ((): void => undefined) };
        consumeFirstRun = true;
        firstRun = false;
    }

    // Final teardown for a placed slot: registered on the hole's OWNING scope (not as a
    // per-run cleanup, which fires before every re-run and would tear the placement down
    // under a same-handle re-resolution).
    onRootDispose(() =>
    {
        placedSlot?.dispose();
        placedSlot = null;
    });

    createContentEffect(firstRun, () =>
    {
        let localDispose!: DisposeFn;
        // Set once something fails. Taking a route slot away can, and the new value shows anyway.
        let errors: unknown[] | null = null;
        try
        {
            const value = createBranchRoot((d) =>
            {
                localDispose = d;
                const resolved = resolveReactive(child);
                if (firstRun)
                {
                    const at = closeAnchor?.parentNode ?? parent;
                    // The expression can mount something else over the page, on these very nodes.
                    assertAdopting(at, openAnchor);
                    // Hydration first run: an element/list hole built HydrationNode descriptors in
                    // hydrate mode. Adopt the server content between the anchors here (inside this run's
                    // root, so the listeners/effects the descriptors wire are owned and torn down on
                    // swap) rather than letting buildNode stringify the descriptor to `[object Object]`.
                    if (containsHydrationNode(resolved))
                    {
                        const cursor = new HydrationCursor(at, content);
                        hydrateChild(resolved as Child, cursor);
                        cursor.assertExhausted('reactive hole');
                    }
                    return resolved;
                }
                return placed(resolved);
            });

            if (placedSlot !== null && placedSlot.handle !== value)
            {
                // Out of the hole, which re-arms the handle. The page in it can throw as it goes.
                errors = [];
                attempt(placedSlot.dispose, errors);
                placedSlot = null;
            }

            if (openAnchor === null || closeAnchor === null)
            {
                // An only-child hole shows a primitive in at most one text node, with no bounds.
                if (isPrimitiveValue(value))
                {
                    const text = primitiveToText(value);
                    if (textNode === null && value !== null && value !== undefined && value !== false)
                    {
                        textNode = parent.appendChild(document.createTextNode(text));
                        onCleanup(localDispose);
                        return;
                    }
                    if (textNode !== null && textNode.data !== text)
                    {
                        textNode.data = text;
                    }
                    localDispose();
                    return;
                }
                // Any other value gives it real bounds, around its text node if it has one, so the
                // element's other children (a Portal's content) survive swaps.
                openAnchor = document.createTextNode('');
                closeAnchor = document.createTextNode('');
                lazyBounds = true;
                parent.insertBefore(openAnchor, textNode);
                parent.insertBefore(closeAnchor, textNode === null ? null : textNode.nextSibling);
            }
            const place = closeAnchor.parentNode;
            if (place === null && isRetired(getOwner()))
            {
                // Building the value closed the page this hole was on.
                localDispose();
                return;
            }
            // Read live: a hole in a table can move this range out of the tbody the parser implied.
            let host = place ?? parent;

            // Route slot handle resolved by the hole (a conditional outlet,
            // `{ cond() ? props.children : fallback }`). Same handle as the live
            // placement: nothing to do. Otherwise: clear whatever the hole holds, place
            // the handle's markers + segment in the hole's range, and record it.
            if (isSlotHandle(value))
            {
                if (firstRun)
                {
                    // The server serialized an ordinary [ ] hole; the client's first
                    // resolution yields a route slot - the condition flipped across the
                    // boundary. The symmetric rule: a MISMATCH, never a silent
                    // repair. (The legitimate hydrated slot-hole arrives pre-seeded via
                    // adoptedSlot, which clears firstRun before this effect exists.)
                    throw new HydrationMismatchError(
                        'reactive hole: the client resolved a route slot where the server serialized an ordinary hole (condition flipped across the render boundary)',
                        host, openAnchor);
                }
                if (placedSlot !== null)
                {
                    if (consumeFirstRun)
                    {
                        consumeFirstRun = false;
                    }
                    localDispose();
                    return;
                }
                clearRange(host, openAnchor, closeAnchor);
                textNode = null;
                // The page may hold a table section, or navigate to one later.
                host = leaveTbody(host, openAnchor, closeAnchor);
                placedSlot = placeSlot(value, host, closeAnchor);
                localDispose();
                // Deliberately NO per-run cleanup here: it would run before
                // EVERY re-run, and a same-handle re-resolution must keep the placement
                // (the live-placement rule). Final teardown is the onRootDispose
                // registered at hole creation below; transitions dispose in-body.
                return;
            }
            if (consumeFirstRun)
            {
                consumeFirstRun = false;
            }

            if (firstRun)
            {
                firstRun = false;
                if (containsHydrationNode(value))
                {
                    // The adopted server nodes ARE the live range; the next run clears it.
                    textNode = null;
                    const open = openAnchor;
                    const close = closeAnchor;
                    onCleanup(() => endRange(open, close, localDispose));
                    return;
                }
            }

            // Primitive into the existing text node. The dominant case: a
            // `() => `Count: ${ n() }`` hole. Keep the node and only touch `.data`
            // when it differs, so an adopted run that already matches is a no-op.
            if (textNode !== null && isPrimitiveValue(value))
            {
                const text = primitiveToText(value);
                if (textNode.data !== text)
                {
                    textNode.data = text;
                }
                localDispose();
                return;
            }

            // Materialise and swap: the range is cleared and refilled, unless it holds exactly the
            // node, or the control-flow range, that the value returned again.
            const first = openAnchor.nextSibling;
            const kept = first !== null && stands(value, first, closeAnchor);
            if (!kept)
            {
                clearRange(host, openAnchor, closeAnchor);
                textNode = null;
                if (holdsSection(value))
                {
                    host = leaveTbody(host, openAnchor, closeAnchor);
                }
            }

            // A multi-node value renders its nodes as direct children before the close anchor.
            if (Array.isArray(value) || isFragment(value))
            {
                if (!kept)
                {
                    spliceMultiNode(host, value, closeAnchor);
                }
                const open = openAnchor;
                const close = closeAnchor;
                dropEmptyBounds();
                onCleanup(() => endRange(open, close, localDispose));
                return;
            }

            // A nullish value renders nothing, so the range matches its server form and an
            // only-child hole drops its empty bounds.
            if (value === null || value === undefined || value === false)
            {
                dropEmptyBounds();
                localDispose();
                return;
            }

            const nextNode = buildNode(value);
            if (!kept)
            {
                host.insertBefore(nextNode, closeAnchor);
            }
            if (nextNode.nodeType === 3)
            {
                textNode = nextNode as Text;
            }

            onCleanup(() => endNode(nextNode, localDispose));
        }
        catch (error)
        {
            // resolveReactive()/buildNode() threw: dispose THIS run's root so its
            // effects don't orphan, then let the error reach the boundary.
            (errors ??= []).push(error);
            attempt(localDispose, errors);
        }
        finally
        {
            if (errors !== null)
            {
                reportTeardownErrors(errors);
            }
        }
    });
}

// Hydration: adopt server-rendered DOM instead of creating it.

/**
 * Removes every `on*` ATTRIBUTE from an element adopted from server markup. Adoption writes
 * the client's props over the server's node and keeps everything else, so an attribute the
 * server HTML carried and the client does not re-write survives onto the live page - and an
 * `on*` attribute is a live handler. The client never legitimately sets one (a function handler
 * goes through addEventListener; a string one is refused by {@link assertSafeAttribute}), so an
 * `on*` attribute on a server node was injected into the markup, never rendered by this
 * framework. Hydration only: a freshly created element cannot carry an attribute nobody set.
 *
 * @internal
 */
function stripEventAttributes(el: HTMLElement): void
{
    // getAttributeNames() returns a snapshot array, so removing during the walk is safe.
    for (const name of el.getAttributeNames())
    {
        if (isEventNamespace(name))
        {
            el.removeAttribute(name);
        }
    }
}

/**
 * Builds the hydration descriptor for an element. When walked by hydrate(),
 * it claims the matching server element, attaches its props (event listeners,
 * reactive-attribute effects, refs - via the same {@link applyProps} the DOM
 * path uses, which leaves an attribute that is right already alone),
 * transfers any carried component destroy hooks onto the live element, and
 * recurses into its children.
 *
 * @internal
 */
function createHydrationNode(tag: string, props: Props, children: Child[], namespace: HostNamespace | undefined, owner: ContentOwner | null): HydrationNode
{
    const node = hydrationNode((cursor: HydrationCursorType): HTMLElement =>
    {
        const el = cursor.takeElement(tag);
        if (namespace !== undefined && (el.namespaceURI !== NAMESPACE_URIS[namespace]
            || (namespace !== 'html' && el.localName !== tag)))
        {
            throw new HydrationMismatchError(`expected <${ tag }> in the ${ namespace } namespace`, cursor.parent, el);
        }

        stripEventAttributes(el);

        applyProps(el, props, owner, true);

        // Move any symbol-keyed teardown hooks the descriptor carried onto the
        // real element, so destroyComponent() finds them on the live node after
        // hydration.
        transferCarriedSymbols(node, el);

        // `innerHTML`/`textContent` OWN the element's content: the server rendered it from the
        // prop (raw HTML, or an escaped text node), not from child descriptors. applyProps above
        // already re-applied the prop onto the live element, so its content is correct - walking
        // the children (there are none) would (correctly) find the server-rendered content
        // unclaimed and trip the whole-page fallback. Skip the child walk.
        if (owner !== null)
        {
            return el;
        }

        const model = contentModel(tag, namespace ?? hostNamespaceForTag(tag));
        if (model === 'escapable-raw-text' || model === 'foreign-text')
        {
            // A textarea's value was served as its text, and applyProps wrote it on a difference.
            if (Object.hasOwn(props, 'value') && isTextValueProperty('value', tag))
            {
                return el;
            }
            // Text, and the comments an svg title served by an earlier build holds, which the
            // first write folds into one text node.
            for (const served of Array.from(el.childNodes))
            {
                if (served.nodeType !== 3 && served.nodeType !== 8)
                {
                    throw new HydrationMismatchError(`<${ tag }> holds text only`, el, served);
                }
            }
            driveText(el, children, true);
            return el;
        }

        // Read as raw text by the parser, so there is no tree to adopt.
        if (model === 'server-only' || model === 'raw-text-parsed')
        {
            return el;
        }

        const childCursor = new HydrationCursor(childrenHost(el));
        for (const child of children)
        {
            hydrateChild(child, childCursor);
        }

        // Every server child must be accounted for; a leftover means the server
        // rendered more than this element's tree expects (a mismatch take* can't
        // see). hydrate() turns this into its dev-warn + client-render fallback.
        childCursor.assertExhausted(`<${ tag }>`);

        // The child walk ran AFTER applyProps, so an adopted <option selected> was written on
        // top of the select's own value. Settling here restores the value's precedence - the
        // same targeted call h() makes after appending children, because adoption performs no
        // childList mutation for the observer to see.
        settleSelectValue(el);
        return el;
    }, () =>
    {
        const el = buildHost(namespace, tag, props, children);
        transferCarriedSymbols(node, el);
        return el;
    });

    return node;
}

/**
 * Adopts a single child from `cursor`, mirroring {@link appendChild}'s dispatch
 * but against existing server DOM:
 *
 *   - `null` / `undefined` / `false` -> nothing was rendered, skip
 *   - array -> adopt each item in order
 *   - {@link HydrationNode} -> delegate to its `hydrate`
 *   - function (reactive hole) -> {@link adoptReactiveHole}
 *   - string / number -> adopt the parsed static text run
 *
 * @param child - The child to adopt
 * @param cursor - The cursor over the parent's children
 *
 * @example
 * ```ts
 * // Adopt the children of a server-rendered element instead of rebuilding.
 * const cursor = new HydrationCursor(serverEl);
 * hydrateChild('Hello', cursor);            // consumes the existing text node
 * hydrateChild(() => count(), cursor);      // attaches the patch effect
 * ```
 *
 * @internal Framework plumbing (used by the control-flow components and the
 * router); not part of the application API.
 */
export function hydrateChild(child: Child, cursor: HydrationCursorType): void
{
    assertAdopting(cursor.parent, cursor.peek());

    if (child === null || child === undefined || child === false)
    {
        return;
    }

    if (Array.isArray(child))
    {
        for (const item of child)
        {
            hydrateChild(item, cursor);
        }
        return;
    }

    if (isHydrationNode(child))
    {
        child.hydrate(cursor);
        return;
    }

    if (typeof child === 'function')
    {
        // The compiled hole's value is a getter, so the handle cannot be seen without
        // running user code - which must not happen on this (tracked) stack. The
        // SERIALIZER already answered the question: peek the next comment. An
        // `azc:outlet` open anchor means the serialized value was a route slot handle;
        // the hole is then driven as a slot-hole (adopt inline, effect consumed) -
        // resolution happens ONCE, tracked, inside the hole's own effect. A `[` anchor
        // is an ordinary reactive hole, exactly as today.
        if (peeksSlotRange(cursor))
        {
            adoptSlotHole(child, cursor);
            return;
        }
        adoptReactiveHole(child, cursor);
        return;
    }

    // A BARE route slot handle: the compiled <Outlet/> emits an eager component call in
    // the hydrate h() tree, so Outlet's return value (the handle) sits bare among the
    // descriptor's children. Checked before the static-text fallback, which would
    // consume a text node that does not exist.
    if (isSlotHandle(child))
    {
        slotDriverOf(child).adopt(cursor);
        return;
    }

    if (typeof child !== 'object')
    {
        cursor.takeStaticText(child);
        return;
    }

    // Opaque values keep their own claim; adjacent text cannot stand in for a missing node.
    cursor.takeText();
}

/** Whether the cursor's next node is a route slot's serialized open anchor. @internal */
function peeksSlotRange(cursor: HydrationCursorType): boolean
{
    const next = cursor.peek();
    return next !== null && next.nodeType === 8 && (next as Comment).data === 'azc:outlet';
}

/**
 * The node a hole's marker sits in, which is not the cursor's parent when the cursor walked into a
 * table's parser-inserted tbody.
 *
 * @internal
 */
function markerHost(marker: ChildNode | null, cursor: HydrationCursorType): ParentNode
{
    const host = marker?.parentNode;
    if (host === null || host === undefined)
    {
        throw new HydrationMismatchError('reactive hole: the server marker has no parent', cursor.parent, marker);
    }
    return host;
}

/**
 * Moves the part of a hole range that sits in the parser's implied tbody, from its start to the end
 * of that tbody, into `host` right after the tbody. Returns whether the start sits in `host`.
 *
 * @internal
 */
function joinTableRange(start: ChildNode, host: ParentNode): boolean
{
    const section = start.parentNode;
    if (section !== host && section?.parentNode === host)
    {
        const after = section.nextSibling;
        let node: ChildNode | null = start;
        while (node !== null)
        {
            const next: ChildNode | null = node.nextSibling;
            moveNode(host, node, after);
            node = next;
        }
    }
    return start.parentNode === host;
}

/** Moves a node, keeping its focus, iframe and scroll state where the browser can. @internal */
function moveNode(host: ParentNode, node: ChildNode, before: ChildNode | null): void
{
    if ('moveBefore' in host)
    {
        try
        {
            host.moveBefore(node, before);
            return;
        }
        catch
        {
            // The engine refuses this move, so a plain insert places the node.
        }
    }
    host.insertBefore(node, before);
}

const TABLE_SECTIONS = new Set(['TBODY', 'THEAD', 'TFOOT', 'CAPTION', 'COLGROUP']);

/** Whether a value places a table section, directly, in an array or in a fragment. @internal */
function holdsSection(value: unknown): boolean
{
    if (Array.isArray(value))
    {
        return value.some(holdsSection);
    }
    if (isFragment(value))
    {
        return Array.from(filled(value).childNodes).some(holdsSection);
    }
    return domNodeType(value) === 1 && TABLE_SECTIONS.has((value as Element).tagName);
}

/**
 * Moves an empty range at the end of a tbody the parser implied into the table right after it,
 * where the parser puts a table section. Ranges that enclose it and end with it, such as a Show
 * branch, a component in a hole or an outer outlet, move whole with it, rows included, and so do
 * empty ranges after it. Returns the node the range sits in.
 *
 * @internal
 */
function leaveTbody(host: Node, open: ChildNode, close: ChildNode): Node
{
    const table = host.parentNode;
    if (table === null || !isImpliedTbody(host))
    {
        return host;
    }
    // Only empty ranges and the ends of enclosing ranges, with their bounds, may follow it.
    let depth = 0;
    let bound = false;
    for (let node = close.nextSibling; node !== null; node = node.nextSibling)
    {
        if (isEndMarker(node))
        {
            depth++;
            bound = false;
        }
        else if (depth > 0 && !bound && isEmptyText(node))
        {
            bound = true;
        }
        else if (node.nodeType === 8 && node.nextSibling !== null && isEndMarker(node.nextSibling))
        {
            // An empty sibling range (a hole, For or Show showing nothing) moves with the tail.
            node = node.nextSibling;
        }
        else
        {
            return host;
        }
    }
    // Back to the start of the outermost one, past whole ranges and rows inside it.
    let first: ChildNode = open;
    while (depth > 0 || bound)
    {
        const prev = first.previousSibling;
        if (prev === null || (depth === 0 && !isEmptyText(prev)))
        {
            return host;
        }
        if (depth === 0)
        {
            bound = false;
        }
        else if (isEndMarker(prev))
        {
            depth++;
        }
        else if (prev.nodeType === 8)
        {
            depth--;
        }
        first = prev;
    }
    const after = host.nextSibling;
    for (let node: ChildNode | null = first; node !== null;)
    {
        const next: ChildNode | null = node.nextSibling;
        moveNode(table, node, after);
        node = next;
    }
    return table;
}

/** Whether a node is the end marker of a hole or of a control-flow range. @internal */
function isEndMarker(node: Node): boolean
{
    return node.nodeType === 8 && ((node as Comment).data === ']' || (node as Comment).data.startsWith('/'));
}

/** Whether a node is an empty text node, the bound a hole or a slot-hole brings. @internal */
export function isEmptyText(node: Node): boolean
{
    return node.nodeType === 3 && (node as Text).data === '';
}

/**
 * Adopts a slot-hole: a reactive hole whose SERIALIZED value was a route slot handle.
 * The adoption walk claims the range inline through the handle's driver - obtained by an
 * UNTRACKED resolution, permitted for slot-holes only (a compiled children getter is
 * cheap and side-effect-free) - then the hole's effect is created with its first run
 * consumed: it performs the tracked re-read that establishes the hole's subscriptions
 * and records the placed handle as the hole's current value.
 *
 * @internal
 */
function adoptSlotHole(child: () => unknown, cursor: HydrationCursorType): void
{
    const resolved = untrack(() => resolveThunks(child));
    if (!isSlotHandle(resolved))
    {
        // The peek said slot, the resolution disagrees: SSR/CSR diverged.
        throw new HydrationMismatchError('slot hole: the serialized value was a route slot, the client value is not', cursor.parent, cursor.peek());
    }
    // The server emits no [ ] anchors around a slot-hole, so the hole brings its own bounds. The
    // cursor walks a snapshot of its nodes, so the inserts do not disturb the rest of the walk.
    const at = cursor.peek();
    assertAdopting(cursor.parent, at);
    const open = document.createTextNode('');
    markerHost(at, cursor).insertBefore(open, at);
    // The adoption runs in its OWN root so the hole can dispose the placement on a
    // later handle -> non-handle transition (the slot's machinery registers its
    // teardown on the current owner).
    let slotDispose: DisposeFn = () => undefined;
    createBranchRoot((dispose) =>
    {
        slotDispose = dispose;
        slotDriverOf(resolved).adopt(cursor);
    });
    const last = cursor.lastClaimed();
    const host = last?.parentNode ?? null;
    const split = last !== null && host !== null && !joinTableRange(open, host);
    // A range the hole cannot close is a mismatch, and the adopted page must not run beside it.
    if (last === null || host === null || split)
    {
        try
        {
            slotDispose();
        }
        catch
        {
            // Tearing down a split range can throw, and the mismatch is the error to report.
        }
        const reason = split ? 'the server markers sit in different table sections' : 'the slot claimed no server node in the page';
        throw new HydrationMismatchError(`slot hole: ${ reason }`, cursor.parent, last);
    }
    // Right after the slot's end marker: at the end of a nested range the cursor has no next node.
    const close = document.createTextNode('');
    host.insertBefore(close, last.nextSibling);
    driveHoleRange(cursor.parent, open, close, [], child, false, resolved, slotDispose);
}

/**
 * Adopts a reactive child hole. The server wrapped the hole's output in
 * comment anchors (`<!--[-->...<!--]-->`); this finds them, attaches the SAME
 * patching effect the DOM path uses, and - crucially - does NOT mutate on the
 * first run when the value already matches the server text (no flash, node
 * identity preserved). Subsequent runs behave exactly like the DOM path.
 *
 * @internal
 */
function adoptReactiveHole(child: () => unknown, cursor: HydrationCursorType): void
{
    const openAnchor = cursor.takeOpenAnchor();
    const { content, closeAnchor } = cursor.takeUntilCloseAnchor();
    const host = markerHost(closeAnchor, cursor);
    if (!joinTableRange(openAnchor, host))
    {
        throw new HydrationMismatchError('reactive hole: the server markers sit in different table sections', cursor.parent, openAnchor);
    }
    driveHoleRange(cursor.parent, openAnchor, closeAnchor, content, child, true);
}
