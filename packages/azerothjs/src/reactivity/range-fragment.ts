/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * Lets a control-flow range be placed more than once, like an element.
 *
 * A control-flow component hands its range back in a fragment, which is empty once it was placed.
 * The fragment goes on standing for the range: placing it again moves the range, from wherever it
 * is. A range that leaves the page while the scope that made it goes on stays in one piece, so its
 * effects go on there and it comes back up to date.
 */

import { getOwner, isRetired, type Owner } from './create-root.ts';

/** On the comment that opens a range: the comment that closes it. */
const END = Symbol('azeroth_range_end');

/** Beside it: the scope that made the range. */
const SCOPE = Symbol('azeroth_range_scope');

/** On a fragment: the comment that opens the range it stands for. */
const START = Symbol('azeroth_range_start');

interface Marks { [END]?: ChildNode; [SCOPE]?: Owner | null; [START]?: ChildNode }

/** Makes `start` and `end` the bounds of one range. */
export function markRange(start: ChildNode, end: ChildNode): void
{
    (start as Marks)[END] = end;
    (start as Marks)[SCOPE] = getOwner();
}

/** A fragment that stands for the range `start` opens, or for nothing. */
export function rangeFragment(start: ChildNode | null): DocumentFragment
{
    const fragment = document.createDocumentFragment();
    if (start !== null)
    {
        (fragment as Marks)[START] = start;
    }
    return fragment;
}

/** `fragment` with its range in it, ready to be placed. A range that other code took apart stays away. */
export function filled(fragment: DocumentFragment): DocumentFragment
{
    const start = (fragment as Marks)[START];
    const end = (start as Marks | undefined)?.[END];
    const parent = start?.parentNode;
    if (start && end && parent && parent !== fragment && parent === end.parentNode)
    {
        let node: ChildNode | null = start;
        while (node !== null)
        {
            const next: ChildNode | null = node === end ? null : node.nextSibling;
            fragment.appendChild(node);
            node = next;
        }
    }
    return fragment;
}

/** Whether the range `fragment` stands for is all there is from `first` up to `close`. */
export function holdsRange(fragment: DocumentFragment, first: ChildNode, close: ChildNode): boolean
{
    return (fragment as Marks)[START] === first && (first as Marks)[END]?.nextSibling === close;
}

/**
 * Takes one of several nodes off `parent`. A range that can come back goes into a fragment, which each
 * call answers for the next until the range ends; the first call gets null.
 */
export function takeOff(node: ChildNode, parent: Node, into: DocumentFragment | null): DocumentFragment | null
{
    if (into === null && ((node as Marks)[END] === undefined || isRetired((node as Marks)[SCOPE] ?? null)))
    {
        parent.removeChild(node);
        return null;
    }
    const fragment = into ?? rangeFragment(node);
    fragment.appendChild(node);
    return ((fragment as Marks)[START] as Marks)[END] === node ? null : fragment;
}
