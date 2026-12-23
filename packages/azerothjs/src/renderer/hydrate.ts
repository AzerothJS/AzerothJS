/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * Brings server-rendered markup to life without recreating it. The component runs in
 * 'hydrate' mode, so h() and the control-flow components return adoption descriptors instead
 * of DOM; the descriptor tree is then walked against the existing nodes, attaching listeners
 * and effects in place.
 *
 * When the server and client trees diverge it falls back to a full client render, so the app
 * always boots. Calling render() on an SSR container instead would clear the markup and
 * rebuild it, costing a flash and the page's focus, scroll and input state.
 */

import { createRoot, onRootDispose, type DisposeFn } from '../reactivity/index.ts';
import { DEV } from '../reactivity/dev.ts';
import { HydrationCursor, HydrationMismatchError, warnUnclaimedSeeds, beginHydrationPass, runInPass, settleHydrationPass, closeHydrationPass } from '../reactivity/internal.ts';
import type { MountNode } from '../component/index.ts';
import { attempt, reportTeardownErrors } from '../component/destroy-component.ts';
import { containerDisposers, vacate } from './container-disposers.ts';
import { render } from './render.ts';
import { hydrateChild } from './h.ts';

/**
 * Adopts served nodes as the mount that owns `host`. `walk` claims them, and `recover` replaces them
 * when the two trees differ. It is also the pass's completion barrier: adoption is not always
 * finished when this returns, since a route waiting on a lazy chunk adopts from a later effect run,
 * and a mismatch there reaches `recover` the same way.
 *
 * A component can mount something else on `host` while it is being adopted. The nodes are that
 * mount's then: the walk claims no more, and there is nothing to recover.
 *
 * @internal Shared by {@link hydrate} and the islands. What the component throws joins `errors`.
 */
export function adoptMount(host: HTMLElement, walk: () => void, recover: (error: HydrationMismatchError) => void, errors: unknown[]): void
{
    let own: DisposeFn | undefined;
    const pass = beginHydrationPass((error) =>
    {
        if (!(error instanceof HydrationMismatchError))
        {
            // A seed can be left because its component was never reached.
            delete pass.onComplete;
            throw error;
        }
        if (containerDisposers.get(host) === own)
        {
            recover(error);
        }
    });
    if (DEV)
    {
        pass.onComplete = () => warnUnclaimedSeeds(host);
    }

    attempt(() => runInPass(pass, () => createRoot((dispose) =>
    {
        own = dispose;
        containerDisposers.set(host, dispose);
        // Whatever ends this root owns the nodes from then on, and a closed pass claims no more.
        onRootDispose(() => closeHydrationPass(pass));
        walk();
    })), errors);
    settleHydrationPass(pass);
}

/**
 * Adopts the server-rendered DOM in `container`, attaching listeners and effects to the
 * existing nodes rather than clearing and rebuilding them.
 *
 * The client tree must match the server's structurally. A mismatch warns in every build,
 * disposes the partial mount and falls back to a clean {@link render}. Replacing the DOM
 * costs the page's focus and unsaved input, so keep SSR and client rendering the same tree for
 * the same inputs. That fallback also covers a root component that produces no hydratable
 * node, and it fires for a deferred mismatch, such as a route still waiting on a lazy chunk,
 * exactly as it does for a synchronous one. Within an `<ErrorBoundary>` only its content is
 * built again.
 *
 * A previous mount on the same container, from either render or hydrate, is disposed first. A
 * component that mounts something else in the container while it is being adopted gives the
 * container up: nothing more is adopted, and there is no fallback.
 *
 * @param component - The same thunk {@link render} takes. In hydrate mode it returns a
 *                    descriptor tree rather than DOM.
 * @param container - The element holding the server-rendered markup.
 * @example
 * hydrate(() => App({}), document.getElementById('app')!);
 *
 * @see {@link render} for a purely client-rendered app.
 */
export function hydrate(component: () => MountNode, container: HTMLElement): void
{
    const errors: unknown[] = [];
    if (!vacate(container, errors))
    {
        return;
    }
    adoptMount(container, () =>
    {
        // Through the renderer's one child-adopt routine, as the mount side goes through
        // appendChild. A fragment root is an ARRAY, which is not itself a hydration node,
        // so testing the root's shape rejected every fragment-rooted page and fell back to
        // a full client render. Dropping that test does not weaken the mismatch net:
        // assertExhausted below validates the whole consumed range, not just the root.
        const cursor = new HydrationCursor(container);
        hydrateChild(component(), cursor);
        cursor.assertExhausted('root container');
    }, (error) =>
    {
        console.warn(`${ error.message } - falling back to full client render.`);
        render(component, container);
    }, errors);
    reportTeardownErrors(errors);
}
