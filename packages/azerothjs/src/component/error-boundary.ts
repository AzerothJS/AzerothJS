/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * Wraps a child factory and swaps to a fallback when the child throws - sugar
 * over catchError from azerothjs, catching BOTH synchronous setup errors and errors
 * thrown later by effects/memos created inside the child subtree.
 *
 * CONTRACT: children() runs inside catchError; anything that throws (directly or from a
 * descendant effect/memo on a re-run) swaps the displayed content to fallback(error, reset).
 * reset() clears the captured error and re-attempts children. The other side always shows: a
 * cleanup that throws as a branch goes is reported after the swap. The fallback is NOT wrapped in
 * catchError - if it throws, the error propagates OUTSIDE the boundary (to a parent boundary or
 * the page), avoiding loops where a broken fallback keeps re-triggering the boundary.
 *
 * The swap is the same co-range pattern as Show/Switch/Dynamic/Routes: a comment-marker range,
 * one branch alive at a time, each branch owned by its own createRoot so effects and destroy
 * hooks fire in order. The captured error is stored as `{ value } | null` (not `unknown | null`)
 * so a thrown null/undefined is distinguishable from "no error", at zero runtime cost.
 *
 * On a page the server wrote, the children are taken over in place. When that goes wrong, whether the page
 * differs or something throws, they are built in the browser once. What throws there shows the fallback.
 */

import type { HydrationCursor as HydrationCursorType } from '../reactivity/internal.ts';
import type { Child } from '../renderer/types.ts';
import type { MountNode } from './types.ts';
import type { DisposeFn } from '../reactivity/index.ts';
import { createEffect, createSignal, catchError, getOwner, isStringMode, isHydrating, runWithOwner, untrack } from '../reactivity/index.ts';
import { createContentEffect } from '../reactivity/create-effect.ts';
import { undoApart } from '../reactivity/catch-error.ts';
import { assertAdopting, serializeChild, wrapContentsAnchored, hydrationNode, resolveThunks } from '../reactivity/internal.ts';
import { beginHydrationPass, deferHydration, runInPass, settleHydrationPass } from '../reactivity/internal.ts';
import { MAX_THUNK_DEPTH } from '../reactivity/resolve-thunks.ts';
import { createBranchMount, readOnce } from '../renderer/branch-selection.ts';
import { type CoTarget, adoptCoRange, clearCo, createCoMarkers } from './co-range.ts';

/** The range of a boundary whose children failed on the server. */
const FAILED = 'errorboundary:failed';

/**
 * Props for the `<ErrorBoundary>` component.
 */
export interface ErrorBoundaryProps
{
    /**
     * Renders the error UI. Receives the caught error and a
     * `reset` callback that, when invoked, clears the captured
     * error and re-renders children. Use `reset` to wire up
     * "Try again" buttons.
     */
    fallback: (error: unknown, reset: () => void) => Child;

    /**
     * The protected subtree. Re-evaluated every time the boundary
     * resets. Anything thrown synchronously here, or by any
     * effect/memo created here on a later run, is caught.
     */
    children: () => MountNode;
}

/**
 * What the fallback shows. Compiled markup answers a fallback given by name with a list that holds it, as
 * a hole when it is chosen. So a function that is all there is takes the error and `reset`, and one
 * beside other content is left to whoever shows it.
 */
function renderFallback(props: ErrorBoundaryProps, error: unknown, reset: () => void): unknown
{
    const resolve = (made: unknown): unknown =>
    {
        let value = made;
        for (let depth = 0; typeof value === 'function' && depth < MAX_THUNK_DEPTH; depth++)
        {
            const call = value as ErrorBoundaryProps['fallback'];
            // What takes the error is the fallback and is built once. In a hole, any other is a getter to follow.
            value = call.length > 0 ? untrack(() => call(error, reset)) : call(error, reset);
        }
        const sole = soleFunction(value);
        return sole === undefined ? value : [(): unknown => resolve(sole)];
    };
    return resolve(props.fallback);
}

/** The function that is all a list shows, if there is one. */
function soleFunction(made: unknown): unknown
{
    if (!Array.isArray(made))
    {
        return undefined;
    }
    const shown = made.filter((item: unknown) => item !== null && item !== undefined && item !== false && item !== '');
    return shown.length !== 1 ? undefined : typeof shown[0] === 'function' ? shown[0] : soleFunction(shown[0]);
}

/**
 * Internal wrapper that lets us distinguish "no error" (`null`)
 * from "an error happened to be `null` or `undefined`" (`{ value:
 * null }` / `{ value: undefined }`).
 *
 * @internal
 */
interface ErrorState
{
    value: unknown;
    /** Whether it came up while the served children were taken over, so they are built before the fallback is. */
    adopting: boolean;
}

/**
 * Catches errors thrown inside `children` and renders `fallback(error, reset)` in their place.
 *
 * Both the synchronous throw during construction and a throw from an effect or memo created
 * in the subtree are caught, however much later that happens. What is NOT caught: async
 * data-fetch failures, which you observe through `Resource.error()` at the call site, and
 * errors in event handlers or promise rejections.
 *
 * Keep the fallback safe. It is deliberately NOT wrapped in the boundary's own handler, so a
 * fallback that throws escapes to a parent boundary or the page - which is what stops a
 * broken fallback from re-triggering its own boundary forever.
 *
 * A thrown `null` or `undefined` is still caught, because the captured error is stored
 * wrapped rather than as a bare value. `reset()` with nothing captured is a no-op.
 *
 * An error that arrives while the fallback shows, such as the second of two cleanups that fail
 * in one update, builds the fallback again. The last one stays on the page.
 *
 * Nest boundaries freely: the innermost catches first, the outer ones are the safety net.
 *
 * @param props - `fallback` renders the error UI and receives `reset`; `children` is the
 *                protected subtree, re-evaluated on every reset.
 * @returns A handle that swaps between children and fallback.
 * @example
 * ErrorBoundary({
 *     fallback: (error, reset) => h('div', { class: 'error' },
 *         h('p', {}, `Something broke: ${ String(error) }`),
 *         h('button', { onClick: reset }, 'Try again')
 *     ),
 *     children: () => RiskyComponent({})
 * });
 *
 * @see {@link Show} for ordinary conditional rendering.
 */
export function ErrorBoundary(props: ErrorBoundaryProps): MountNode
{
    // Server-side rendering: render children; if they throw synchronously,
    // fall back. A plain try/catch suffices on the server - there are no later
    // effect runs to route through catchError, and reset() is a no-op in
    // static HTML.
    if (isStringMode())
    {
        try
        {
            return wrapContentsAnchored('errorboundary', serializeChild(props.children())) as unknown as MountNode;
        }
        catch (err)
        {
            return wrapContentsAnchored(FAILED, serializeChild(renderFallback(props, err, () => undefined))) as unknown as MountNode;
        }
    }

    // Hydration: adopt the server's children. Where it served the fallback there are none to
    // adopt, so they are built here, on the served range.
    if (isHydrating())
    {
        return hydrationNode((cursor: HydrationCursorType): void =>
        {
            const { target, contentCursor } = adoptCoRange(cursor);
            if ((target.start as Comment).data !== `azc:${ FAILED }`)
            {
                driveBoundary(props, target, contentCursor);
                return;
            }
            clearCo(target);
            driveBoundary(props, target);
        }, () => ErrorBoundary(props)) as unknown as MountNode;
    }

    // No wrapper element: comment markers bracket the active branch so the
    // boundary works inside <table>/<select>/<ul>. See ./co-range.ts.
    const { fragment, target } = createCoMarkers('errorboundary');

    driveBoundary(props, target);

    return fragment;
}

/**
 * Shows the children in the range, or the fallback once something in them has failed. Shared by the
 * client render and hydration, whose first run adopts what the server wrote.
 *
 * @internal
 */
function driveBoundary(props: ErrorBoundaryProps, target: CoTarget, cursor?: HydrationCursorType): void
{
    const branch = createBranchMount(target, cursor, '<ErrorBoundary> content');
    const [failure, setFailure] = createSignal<ErrorState | null>(null);

    const owner = getOwner();
    // Whether the caller waits for the children to be taken over, and whether effects that this has queued
    // are still to run. A part that waits for its code is taken over later.
    let called = cursor !== undefined;
    let queued = false;
    const pass = cursor === undefined ? null : beginHydrationPass((error) =>
    {
        if (called)
        {
            // The fallback failed too, or the page was given to another mount.
            throw error;
        }
        setFailure({ value: error, adopting: true });
    }, deferHydration());

    // Handed to the fallback as its "Try again". With nothing failed it does nothing.
    const reset = (): void =>
    {
        setFailure(null);
    };

    // Only the failure selects a branch. Its setup, including any returned thunks, can sample
    // signals without subscribing the effect below.
    const mountChildren = (): DisposeFn => untrack(() => branch.mount(
        () => (adopting) => (adopting ? readOnce(props.children()) : resolveThunks(props.children())) as Child,
        (place) => catchError(place, (error) =>
        {
            if (called)
            {
                // The page can have been given to another mount, and this range with it.
                assertAdopting(target.parent(), target.start);
            }
            setFailure({ value: error, adopting: queued || (pass?.open === true && isHydrating()) });
        })
    ));

    const drive = (): DisposeFn => createContentEffect(cursor !== undefined, () =>
    {
        const failed = failure();
        if (failed === null)
        {
            const end = mountChildren();
            return (): void =>
            {
                if (untrack(failure)?.adopting === true)
                {
                    // It was never on the page, so what its cleanups say is no failure of the page.
                    undoApart(end, null, undefined, 'effect');
                    return;
                }
                end();
            };
        }
        if (failed.adopting)
        {
            queued = false;
            console.warn('[azeroth hydrate] The content of an <ErrorBoundary> could not be taken over and is built in the browser:', failed.value);
            return mountChildren();
        }
        return untrack(() => branch.mount(() => () => renderFallback(props, failed.value, reset) as Child));
    });

    if (pass === null)
    {
        drive();
        return;
    }
    pass.onAdopted = () =>
    {
        queued = true;
        runWithOwner(owner, () => createEffect(() =>
        {
            queued = false;
        }));
    };
    try
    {
        runInPass(pass, drive);
    }
    finally
    {
        called = false;
        settleHydrationPass(pass);
    }
}
