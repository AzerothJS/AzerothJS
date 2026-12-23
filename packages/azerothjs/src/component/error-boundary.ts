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
 */

import type { HydrationCursor as HydrationCursorType } from '../reactivity/internal.ts';
import type { Child } from '../renderer/types.ts';
import type { MountNode } from './types.ts';
import { createSignal, catchError, isStringMode, isHydrating, runInMode, untrack } from '../reactivity/index.ts';
import { createContentEffect } from '../reactivity/create-effect.ts';
import { createBranchRoot } from '../reactivity/create-root.ts';
import { serializeChild, wrapContentsAnchored, hydrationNode, assertAdopting, resolveThunks } from '../reactivity/internal.ts';
import { MAX_THUNK_DEPTH } from '../reactivity/resolve-thunks.ts';
import { materializeChild } from '../renderer/h.ts';
import { createCoMarkers, appendToCo, endCo } from './co-range.ts';
import { reportTeardownErrors } from './destroy-component.ts';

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
        let inner: string;
        try
        {
            inner = serializeChild(props.children());
        }
        catch (err)
        {
            inner = serializeChild(renderFallback(props, err, () => undefined));
        }
        return wrapContentsAnchored('errorboundary', inner) as unknown as MountNode;
    }

    // Hydration: adopt the comment markers and rebuild the boundary's subtree
    // fresh in DOM mode, splicing it in where the server content was. The
    // error-effect machinery lives outside the renderer, so v1 recreates the
    // boundary's children rather than adopting them in place - a localized,
    // one-time rebuild of matching content.
    if (isHydrating())
    {
        return hydrationNode((cursor: HydrationCursorType): void =>
        {
            const start = cursor.takeCoOpen();
            const { content, end } = cursor.takeCoBalanced();
            const parent = cursor.parent;

            // ErrorBoundary's dom-mode return is the anchored fragment it builds below, always a
            // single node - narrower than the MountNode it is declared as, which also admits the
            // ARRAY form of a fragment-rooted USER component. This is the boundary itself, not its
            // children, so the narrowing is a statement about this function.
            const real = runInMode('dom', () => ErrorBoundary(props)) as DocumentFragment;
            assertAdopting(parent, start);
            parent.insertBefore(real, start);
            for (const node of content)
            {
                parent.removeChild(node);
            }
            parent.removeChild(start);
            parent.removeChild(end);
        }, () => ErrorBoundary(props)) as unknown as MountNode;
    }

    // No wrapper element: comment markers bracket the active branch so the
    // boundary works inside <table>/<select>/<ul>. See ./co-range.ts.
    const { fragment, target } = createCoMarkers('errorboundary');

    const [error, setError] = createSignal<ErrorState | null>(null);

    /**
     * Clears the captured error and re-mounts `children()`.
     *
     * Passed to the fallback so user code can present "Try again"
     * affordances. Calling reset when no error is captured is a
     * no-op (the signal already holds null).
     */
    function reset(): void
    {
        setError(null);
    }

    createContentEffect(false, () =>
    {
        const captured = error();
        // Only the captured error selects a branch. Its setup, including any returned
        // thunks, can sample signals without subscribing this swap effect.
        return untrack(() => createBranchRoot((dispose) =>
        {
            function teardownBranch(): void
            {
                const errors: unknown[] = [];
                endCo(target, dispose, errors);
                reportTeardownErrors(errors);
            }

            try
            {
                if (captured === null)
                {
                    catchError(() => appendToCo(target, materializeChild(resolveThunks(props.children()))), err => setError({ value: err }));
                }
                else
                {
                    appendToCo(target, materializeChild(renderFallback(props, captured.value, reset)));
                }
            }
            catch (error)
            {
                // A failed fallback never returns a disposer to the swap effect.
                try
                {
                    teardownBranch();
                }
                catch (cleanupError)
                {
                    throw new AggregateError([error, cleanupError], 'ErrorBoundary construction and cleanup both failed', { cause: cleanupError });
                }
                throw error;
            }
            return teardownBranch;
        }));
    });

    return fragment;
}
