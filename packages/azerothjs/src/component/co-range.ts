/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * The shared "control-flow range" (co-range): the placement abstraction every control-flow
 * component (Show, Switch, Dynamic, For, ErrorBoundary) uses for its DOM output, on both the
 * client render and hydration paths.
 *
 * WHY COMMENTS, NOT A WRAPPER: rendering dynamic content inside a wrapper element
 * (`<span style="display:contents">`) keeps it out of LAYOUT but NOT out of the DOM tree, so the
 * wrapper breaks `<table>`/`<tbody>`, `<select>`, and `<ul>` (which allow only specific child
 * tags) and defeats structural selectors like `tbody > tr`. Instead, the content is bracketed
 * by two comment markers and returned as a DocumentFragment: appending the fragment moves the
 * markers (and the content between them) directly into the real parent, so the content becomes
 * the parent's OWN children. Comments are valid in every context.
 *
 * WHY HERE: it lives in azerothjs (not the renderer) because it needs
 * destroyComponent, and BOTH the renderer's control-flow components and this package's
 * ErrorBoundary use it - and renderer depends on component, not the reverse. These functions
 * are the framework's control-flow contract, not app-facing API.
 */

import { HydrationCursor, HydrationMismatchError, resolveThunks } from '../reactivity/internal.ts';
import { markRange, rangeFragment, takeOff } from '../reactivity/range-fragment.ts';
import { attempt, drainDestroyHooks, reportTeardownErrors, snapshotDestroyTargets } from './destroy-component.ts';
import { getOwner, isRetired } from '../reactivity/create-root.ts';
import type { DisposeFn } from '../reactivity/types.ts';
import { isSlotHandle, slotDriverOf } from '../reactivity/slot-handle.ts';

/**
 * Where a control-flow component's content lives: a marker-bounded range inside an arbitrary
 * parent. The same shape serves the fresh client render (markers created in a fragment) and
 * hydration (markers adopted from the server-rendered comment anchors).
 */
export interface CoTarget
{
    /** The live parent the content is a child of - a GETTER, because on the client path the parent changes the instant the returned fragment is appended (detached fragment -> real container). */
    parent: () => Node;

    /** The node immediately before the first content node (the start marker). */
    start: ChildNode;

    /** The node immediately after the last content node (the end marker), used as the insertion anchor. */
    end: ChildNode;
}

/**
 * Builds a {@link CoTarget} backed by two comment markers: the content lives between them in
 * whatever parent the markers currently sit in.
 *
 * @param start - The start-marker comment.
 * @param end - The end-marker comment.
 * @returns A target whose `parent()` reads the markers' current parent live.
 */
function coMarkerTarget(start: ChildNode, end: ChildNode): CoTarget
{
    return { parent: (): Node => end.parentNode as Node, start, end };
}

/**
 * Adopts a control-flow component's server-rendered marker range from a hydration cursor:
 * claims the open/close comment anchors (reused as the live markers for later swaps) and returns
 * a target plus a cursor over the content between them for the component's hydration first run.
 *
 * @param cursor - The hydration cursor positioned at the component's open anchor.
 * @returns The adopted {@link CoTarget} and a content cursor over the in-range nodes.
 */
export function adoptCoRange(cursor: HydrationCursor, expected?: string): { target: CoTarget; contentCursor: HydrationCursor }
{
    const start = cursor.takeCoOpen();
    // Optional expected-label check, used by the route slot's adoption site only: takeCoOpen
    // accepts ANY `azc:*` anchor, so without this a version-skewed page (pre-slot markup) would
    // fail one level deeper with a misleading message. The label makes the failure a
    // single-point, skew-specific mismatch. Existing callers pass nothing and are unchanged.
    if (expected !== undefined && start.data !== `azc:${ expected }`)
    {
        throw new HydrationMismatchError(
            `expected an 'azc:${ expected }' range (possible server/runtime version skew)`, cursor.parent, start);
    }
    const { content, end } = cursor.takeCoBalanced();
    markRange(start, end);

    return {
        target: coMarkerTarget(start, end),
        // Content nodes are siblings of the markers in cursor.parent, so the content cursor
        // shares that parent for live DOM ops (e.g. patching a reactive hole) while walking
        // only the in-range nodes.
        contentCursor: new HydrationCursor(cursor.parent, content)
    };
}

/**
 * Creates the comment-marker pair and the fragment that carries them for a fresh client render.
 * The driver renders content between the markers; the returned fragment is what the component
 * hands back to its parent.
 *
 * @param coType - The control-flow kind ('show', 'switch', ...); used only as the marker comment text (aids DOM debugging).
 * @returns The carrier fragment and the {@link CoTarget} for its marker range.
 */
export function createCoMarkers(coType: string): { fragment: DocumentFragment; target: CoTarget }
{
    const start = document.createComment(coType);
    const end = document.createComment(`/${ coType }`);
    markRange(start, end);
    const fragment = rangeFragment(start);
    fragment.appendChild(start);
    fragment.appendChild(end);

    return { fragment, target: coMarkerTarget(start, end) };
}

/**
 * Unwraps a thunk chain (a function returning a function, e.g. a markup child that compiles to
 * `() => (() => ...)`) down to its non-function result. A control-flow component's `children`/
 * `fallback` prop is typed as returning a resolved {@link MountNode}, but the value that actually
 * reaches it can still be a thunk if the caller passed one through unresolved - `appendToCo`
 * requires an already-resolved Node (see its own doc comment), so any caller whose value might
 * still be callable must resolve it first. The bound guards a pathological getter that returns a
 * function forever; real chains are one or two deep.
 *
 * @param value - A possibly-thunked value.
 * @returns The first non-function value reached.
 */
export function resolveMountNode(value: unknown): Node | null | undefined
{
    return resolveThunks(value) as Node | null | undefined;
}

/**
 * Appends `node` as the last item in the range (before the end anchor). Used by the single-slot
 * components (Show, Switch, Dynamic, ErrorBoundary).
 *
 * CALLER CONTRACT: `node` must already be a resolved Node (or nullish) - this does NOT unwrap a
 * thunk chain. A caller whose value might still be callable (e.g. a control-flow component's
 * `children()`/`fallback()` result) must resolve it first, e.g. via {@link resolveMountNode}.
 *
 * @param target - The co-range to append into.
 * @param node - The node to insert before the end marker.
 */
export function appendToCo(target: CoTarget, node: Node | null | undefined): void
{
    // A branch may render nothing - a nullish thunk return (e.g. an omitted-but-typed
    // fallback, or `fallback={maybeNode}`). Appending nothing is a no-op.
    if (node === null || node === undefined)
    {
        return;
    }

    const parent = target.parent() as Node | null;
    if (parent === null && isRetired(getOwner()))
    {
        // Building the node closed the page this range was on.
        return;
    }

    // A route slot handle (a layout's `children`) reaching a co-range - a pass-through
    // layout, an ErrorBoundary around an Outlet - places its own markers and effect; the
    // handle is not a Node and insertBefore would throw on it.
    if (isSlotHandle(node))
    {
        slotDriverOf(node).place(parent as Node, target.end);
        return;
    }

    (parent as Node).insertBefore(node, target.end);
}

/**
 * Whether `node` still stands in the range. Markup that a component keeps can be shown elsewhere by now.
 *
 * @internal
 */
export function holds(target: CoTarget, node: Node): boolean
{
    const { start, end } = target;
    return node.parentNode !== null && node.parentNode === end.parentNode && node.parentNode === start.parentNode
        && (start.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
        && (end.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_PRECEDING) !== 0;
}

/**
 * Removes every content node currently in the range, running component destroy hooks on each.
 * Removal is front-to-back, one node at a time, so a MutationObserver sees each removal (Portal
 * auto-cleanup relies on this); the markers themselves are never touched.
 *
 * @param target - The co-range to clear (markers preserved).
 * @param dispose - Optional outgoing branch scope. Its failure still allows DOM cleanup to finish.
 */
export function clearCo(target: CoTarget, dispose?: DisposeFn | null): void
{
    // Taken before the scope ends, which may detach descendants or move the end marker.
    const outgoing = contentOf(target);
    const next = target.end.nextSibling;
    const errors: unknown[] = [];
    if (dispose)
    {
        attempt(dispose, errors);
    }
    remove(outgoing, errors);
    if (dispose && target.end.nextSibling === next && target.start.nextSibling !== target.end)
    {
        // What a cleanup added on the way out. With the end marker moved, others' nodes could be in the range.
        remove(contentOf(target), errors);
    }
    reportTeardownErrors(errors);
}

interface Outgoing
{
    node: ChildNode;
    parent: Node;
    hooks: readonly HTMLElement[];
}

/** The nodes in the range. A pair already split across parents cannot identify any. */
function contentOf(target: CoTarget): Outgoing[]
{
    const parent = target.start.parentNode;
    const content: Outgoing[] = [];
    if (parent === null || target.end.parentNode !== parent)
    {
        return content;
    }
    let node = target.start.nextSibling;
    while (node !== null && node !== target.end)
    {
        content.push({ node, parent, hooks: snapshotDestroyTargets(node) });
        node = node.nextSibling;
    }
    return node === target.end ? content : [];
}

function remove(content: readonly Outgoing[], errors: unknown[]): void
{
    let range: DocumentFragment | null = null;
    for (const { node, parent, hooks } of content)
    {
        if (node.parentNode === parent)
        {
            range = takeOff(node, parent, range);
        }
        drainDestroyHooks(hooks, errors);
    }
}
