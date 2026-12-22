/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * The DOM-free half of server-side rendering: helpers that build HTML strings without ever
 * touching `document`, so they run on a bare server. Element-specific serialization - tag
 * names, void elements, attribute rules - lives in the renderer; what sits here is what the
 * component layer needs too, which is why it lives beneath both.
 *
 * In string mode h() returns an {@link SSRNode} rather than a real element: already-serialized,
 * already-escaped HTML that only {@link ssr} makes, so a serializer can tell finished markup from
 * user text that still needs escaping.
 *
 * With markers on, reactive holes are wrapped in paired comment anchors
 * `<!--[-->...<!--]-->` and control-flow output in `<!--azc:type-->...<!--/azc-->`, so the
 * client hydrator can locate the exact nodes a getter owns. With markers off the output is
 * clean HTML carrying no framework bookkeeping.
 */

import { untrack } from './untrack.ts';
import { resolveThunks } from './resolve-thunks.ts';
import { ssrMarkersActive } from './render-mode.ts';
import { isSlotHandle, slotDriverOf } from './slot-handle.ts';

/** Cycle bound for the child graph; see serializeChild. */
const MAX_CHILD_DEPTH = 512;

/**
 * A serialized node produced in string render mode. `html` is finished and already
 * escaped. Only {@link ssr} makes one, and {@link isSSRNode} recognizes exactly those.
 */
export class SSRNode
{
    // The brand: no literal, copy or JSON value can hold a private field.
    readonly #brand = true;

    public html: string;

    /** Use {@link ssr}. */
    constructor(html: string)
    {
        this.html = html;
    }

    /** Whether `x` was built by this class. */
    public static is(x: unknown): x is SSRNode
    {
        return typeof x === 'object' && x !== null && #brand in x;
    }

    /** Plain data, so the data cache takes the node, or a copy of it, as a key part. */
    public toJSON(): { html: string }
    {
        return { html: this.html };
    }
}

/** Whether `x` is finished markup that {@link ssr} made, not a value that still needs escaping. */
export function isSSRNode(x: unknown): x is SSRNode
{
    return SSRNode.is(x);
}

/**
 * Brands a string as finished markup, exempting it from escaping downstream. This is the
 * only way to make an {@link SSRNode}: an object that merely looks like one, or a copy of
 * one, is escaped.
 *
 * @param html - Must already be serialized AND escaped. Passing unescaped user input here
 *               is an injection.
 */
export function ssr(html: string): SSRNode
{
    return new SSRNode(html);
}

const TEXT_SPECIAL = /[&<>]/;
const ATTR_SPECIAL = /[&"<>]/;

/**
 * Replaces every special character by its entity, copying the runs between them.
 *
 * Most rendered strings have nothing to escape, so one scan that finds nothing returns the string
 * as it is. Replacing one character at a time walked every string three or four times, and was
 * the largest single cost of a server render.
 *
 * @param quotes - Whether `"` is special too, as it is in an attribute value.
 * @internal
 */
function escapeSpecial(value: string, quotes: boolean): string
{
    const first = value.search(quotes ? ATTR_SPECIAL : TEXT_SPECIAL);
    if (first === -1)
    {
        return value;
    }
    let out = '';
    let copied = 0;
    for (let i = first; i < value.length; i++)
    {
        let entity: string;
        switch (value.charCodeAt(i))
        {
            case 38: // &
                entity = '&amp;';
                break;
            case 60: // <
                entity = '&lt;';
                break;
            case 62: // >
                entity = '&gt;';
                break;
            case 34: // "
                if (!quotes)
                {
                    continue;
                }
                entity = '&quot;';
                break;
            default:
                continue;
        }
        out += value.slice(copied, i) + entity;
        copied = i + 1;
    }
    return out + value.slice(copied);
}

/**
 * Escapes `&`, `<` and `>` for HTML text content between tags.
 *
 * Not sufficient for an attribute value, which also needs the quote escaped: use
 * {@link escapeAttr} there.
 */
export function escapeText(value: string): string
{
    return escapeSpecial(value, false);
}

/**
 * Escapes `&`, `"`, `<` and `>` for a DOUBLE-QUOTED attribute value. Single-quoted or
 * unquoted attributes are not covered, and neither is a URL context, where a
 * `javascript:` scheme survives escaping intact.
 */
export function escapeAttr(value: string): string
{
    return escapeSpecial(value, true);
}

/**
 * Serializes a value as INERT JSON for embedding inside a non-executing script element
 * (`type="application/json"` handoffs and seeds, `type="application/ld+json"` data
 * blocks). Escaping every `<` as the six-character sequence backslash-u003c closes the only injection route out of such a
 * tag: a payload containing `</script>` (or `<!--`) cannot terminate the element once no
 * literal `<` survives, and the escape is lossless - JSON never NEEDS a literal `<`.
 *
 * One shared spelling of the rule; the loader handoff, the stream seeds, and the head
 * runtime's JSON-LD all consume it.
 */
export function inertJson(value: unknown): string
{
    return JSON.stringify(value).replace(/</g, '\\u003c');
}

/**
 * Serializes one child value to HTML, mirroring the DOM path's child handling exactly. The
 * two must agree on which nodes exist and in what order, or hydration mismatches, which is
 * why this mapping is defined once and shared.
 *
 * `null`, `undefined` and `false` all serialize to nothing, so `cond && <x/>` emits nothing
 * when false. An SSRNode contributes its markup, an array serializes item by item, a
 * function is a reactive hole, and anything else is escaped text.
 *
 * A hole is read through untrack - there are no subscriptions on the server - and resolved
 * while it is a function, so a getter returning a getter collapses to its concrete value
 * instead of serializing function source. Resolving here rather than recursing is what
 * keeps exactly one anchor pair per hole, matching the single span the hydrator adopts.
 *
 * @param child - Any value h() accepts as a child.
 * @param depth - Recursion depth, bounded to stop a self-referencing child array.
 * @returns The child's HTML.
 * @example
 * serializeChild('a < b');         // 'a &lt; b'
 * serializeChild(ssr('<b>x</b>')); // '<b>x</b>'
 * serializeChild(null);            // ''
 *
 * @see {@link wrapContentsAnchored}
 */
export function serializeChild(child: unknown, depth = 0): string
{
    if (child === null || child === undefined || child === false)
    {
        return '';
    }

    if (isSSRNode(child))
    {
        return child.html;
    }

    // Bounds the child GRAPH the array branch walks: an array containing itself is a cycle
    // nothing else here would stop. Element nesting does not pay for this, since a nested
    // element is an SSRNode returned above. 512 is far past real nesting and far below the stack.
    if (depth >= MAX_CHILD_DEPTH)
    {
        return '';
    }

    if (Array.isArray(child))
    {
        let out = '';
        for (const item of child)
        {
            out += serializeChild(item, depth + 1);
        }
        return out;
    }

    if (typeof child === 'function')
    {
        const value = untrack(() => resolveThunks(child));
        // A route slot handle behind the getter: the slot serializes its own azc:outlet
        // range with NO surrounding hole anchors - the hydrator's peek dispatch depends
        // on the anchor at this position being the slot's, not a hole's.
        if (isSlotHandle(value))
        {
            return slotDriverOf(value).serialize();
        }
        // resolveThunks returns the value STILL AS A FUNCTION when its own depth bound is hit,
        // which means a getter that returns a getter forever. Recursing on that lands straight
        // back in this branch and resolves to a function again, so the bound would guard
        // nothing. There is no value to serialize, and function source must never reach the
        // document.
        const inner = typeof value === 'function' ? '' : serializeChild(value, depth + 1);
        return ssrMarkersActive() ? `<!--[-->${ inner }<!--]-->` : inner;
    }

    // A BARE route slot handle (the compiled <Outlet/> return value in the string h() tree).
    if (isSlotHandle(child))
    {
        return slotDriverOf(child).serialize();
    }

    // Last-resort fallback: primitives stringify correctly, and a plain object landing here is caller error surfaced as visible "[object Object]" rather than a throw mid-render.
    return escapeText(String(child));
}

/**
 * Wraps a control-flow component's inner HTML in comment anchors, producing the start and
 * end markers the client adopts and reuses for later swaps.
 *
 * Comments rather than a wrapper element because the range must be legal in every HTML
 * context: inside `<table>`, `<select>` or `<ul>` the parser would hoist a stray `<span>`
 * out of the table and corrupt the tree, while a comment is valid anywhere.
 *
 * The open anchor carries the kind for debuggability and the close is a bare `/azc`. That
 * sigil is distinct from the reactive-hole anchors, so the two schemes never collide, and
 * the hydrator matches them by balanced depth so nested control flow adopts correctly.
 *
 * With markers off the content is returned verbatim, since there is nothing to hydrate.
 *
 * @param coType - The control-flow kind, such as `'show'` or `'for'`.
 * @param inner - Already-serialized inner HTML.
 * @example
 * wrapContentsAnchored('for', '<li>a</li>').html;
 * // markers on:  '<!--azc:for--><li>a</li><!--/azc-->'
 * // markers off: '<li>a</li>'
 *
 * @see {@link serializeChild}
 */
export function wrapContentsAnchored(coType: string, inner: string): SSRNode
{
    if (!ssrMarkersActive())
    {
        return ssr(inner);
    }

    return ssr(`<!--azc:${ coType }-->${ inner }<!--/azc-->`);
}
