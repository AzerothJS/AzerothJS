/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * The dispose function for each container's mounted tree, so a later render or hydrate on the
 * same container tears the previous mount down first.
 *
 * Shared between the two: either can dispose the other's mount, which is what a
 * hydration-mismatch fallback does when it re-renders. Keyed weakly, so a discarded container
 * does not retain its disposer.
 *
 * The registered disposer names the one mount that owns the container. Building or adopting a
 * tree runs application code, which can mount something else in the same container; the older
 * mount then leaves the container alone.
 */

import type { DisposeFn } from '../reactivity/index.ts';
import { attempt } from '../component/destroy-component.ts';

/**
 * Maps each container element to the dispose function for its current mount.
 *
 * @internal
 */
export const containerDisposers: WeakMap<HTMLElement, DisposeFn> = new WeakMap();

/** Containers a mount is leaving. True while what its cleanups mount there is refused. */
const leaving = new WeakMap<HTMLElement, boolean>();

/** Ends the mount that owns `container`. Its failure is kept: the container still has to be filled. */
function endMount(container: HTMLElement, errors: unknown[]): void
{
    const dispose = containerDisposers.get(container);
    if (dispose !== undefined)
    {
        containerDisposers.delete(container);
        attempt(dispose, errors);
    }
}

/**
 * Frees `container` for the mount its caller makes next. A cleanup can mount something there on the
 * way out, and that ends too. What leaves with that one can not: a container that puts a placeholder
 * back whenever something leaves would never come free.
 *
 * @returns False when the caller is such a cleanup, and must leave the container alone.
 * @internal
 */
export function vacate(container: HTMLElement, errors: unknown[]): boolean
{
    const outer = leaving.get(container);
    if (outer === true)
    {
        return false;
    }
    leaving.set(container, outer === false);
    endMount(container, errors);
    leaving.set(container, true);
    endMount(container, errors);
    if (outer === undefined)
    {
        leaving.delete(container);
    }
    else
    {
        leaving.set(container, outer);
    }
    return true;
}
