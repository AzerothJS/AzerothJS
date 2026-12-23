/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

import { untrack } from '../reactivity/index.ts';
import { resolveThunks } from '../reactivity/internal.ts';

/**
 * The one element a place for exactly one takes, as a Portal, a Transition and an island do. A provider
 * around a choice hands back a list with the choice as a hole, which is read once here.
 *
 * @internal
 */
export function soleNode(value: unknown): unknown
{
    return untrack(() =>
    {
        let node = resolveThunks(value);
        while (Array.isArray(node) && node.length === 1)
        {
            node = resolveThunks(node[0]);
        }
        return node;
    });
}
