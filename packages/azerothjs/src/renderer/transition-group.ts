/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * The keyed-list counterpart of Transition: items ENTER with the six-class family when their
 * key joins the list and LEAVE with it when their key departs -
 * the removal deferred until the leave animation completes. This is the primitive a toast
 * stack, a notification tray, or any animated list needs; hand-rolling it means tracking
 * per-item "leaving" flags and deferred removal around <For>, which every app gets subtly
 * wrong.
 *
 * SAME CLASS CONVENTION AS <Transition> (name: 'toast'): `toast-enter-from/-active/-to`
 * on join, `toast-leave-from/-active/-to` on departure; a `duration` backstop guarantees
 * the machine never wedges without CSS.
 *
 * V1 SCOPE, DELIBERATE: no FLIP move animation (`{name}-move`) - reordering repositions
 * instantly; enter/leave are the animated pair. A key that RE-JOINS while its old element
 * is still leaving gets a FRESH element (the old one finishes its exit alongside).
 * Ordering uses a sequential cursor pass, not <For>'s LIS - group lists are small and
 * animated; minimal-move math buys nothing visible here.
 */

import { withHydrationRoots } from './adopt-roots.ts';
import { createHydrationEffect } from '../reactivity/create-effect.ts';
import { createBranchRoot } from '../reactivity/create-root.ts';
import type { DisposeFn } from '../reactivity/index.ts';
import type { HydrationCursor as HydrationCursorType } from '../reactivity/internal.ts';
import { createSignal, getOwner, onRootDispose, isStringMode, isHydrating, untrack } from '../reactivity/index.ts';
import { serializeChild, wrapContentsAnchored, hydrationNode, placed } from '../reactivity/internal.ts';
import { type CoTarget, type MountNode, createCoMarkers, adoptCoRange } from '../component/index.ts';
import { holds } from '../component/co-range.ts';
import { attempt, releaseNode, reportTeardownErrors } from '../component/destroy-component.ts';
import { hydrateChild, resolveReactive } from './h.ts';
import { LEAVING_ATTR, clearLeaving, ensureLeavingStyle } from './transition.ts';

/** Props for the `<TransitionGroup>` component. */
export interface TransitionGroupProps<T>
{
    /** The items to render: an array, or a getter (thunk/signal) for reactivity. */
    each: readonly T[] | (() => readonly T[]);

    /** Unique, stable key per item - identity across updates, exactly as in `<For>`. */
    key: (item: T, index: number) => string | number;

    /** Per-item render function; each item MUST render exactly one element. */
    children: (item: T, index: () => number) => HTMLElement;

    /**
     * Class-name prefix for the 6-class family. Without it, items swap
     * instantly - at which point `<For>` is the better tool.
     */
    name?: string;

    /** Fallback timeout (ms) for transitionend; default 1000. */
    duration?: number;
}

/** @internal Default transitionend backstop, matching <Transition>. */
const FALLBACK_TIMEOUT_MS = 1000;

/** @internal One live (non-leaving) item. */
interface GroupEntry
{
    el: HTMLElement;
    dispose: DisposeFn;
    setIndex: (index: number) => void;
}

/**
 * @internal A lazily-allocated reactive row index, the same shape <For> uses:
 * the signal (and its graph bookkeeping) only exists once a render function
 * actually reads `index()` - most rows never do.
 */
function createRowIndex(initial: number): { get: () => number; set: (next: number) => void }
{
    let current = initial;
    let getter: (() => number) | null = null;
    let setter: ((next: number) => void) | null = null;
    return {
        get: (): number =>
        {
            if (getter === null)
            {
                [getter, setter] = createSignal(current);
            }
            return getter();
        },
        set: (next: number): void =>
        {
            current = next;
            setter?.(next);
        }
    };
}

/**
 * A keyed list whose items animate in when added and animate out when removed, their removal
 * deferred until the leave finishes, using the same class convention as {@link Transition}.
 *
 * For toast stacks, notification trays and animated results - any list where items join and
 * depart while the rest stays put. A list that never animates wants `<For>`, and a single
 * conditional element wants `<Transition>`.
 *
 * Under SSR the items serialize once and statically, there being no browser to animate
 * against; hydration adopts those rows, and later changes animate.
 *
 * @typeParam T - The item type.
 * @param props - See {@link TransitionGroupProps}.
 * @returns A control-flow handle owning the rows, typed as a node.
 * @see {@link Transition}
 */
export function TransitionGroup<T>(props: TransitionGroupProps<T>): MountNode
{
    const renderItem = props.children;

    if (isStringMode())
    {
        const items = untrack(() => resolveReactive(props.each)) as T[];
        let inner = '';
        for (const [index, item] of items.entries())
        {
            inner += serializeChild(renderItem(item, () => index));
        }
        return wrapContentsAnchored('tgroup', inner) as unknown as MountNode;
    }

    if (isHydrating())
    {
        return hydrationNode((cursor: HydrationCursorType): void =>
        {
            const { target, contentCursor } = adoptCoRange(cursor);
            driveGroup(props, target, true, contentCursor);
        }, () => TransitionGroup(props)) as unknown as MountNode;
    }

    const { fragment, target } = createCoMarkers('tgroup');
    driveGroup(props, target, false);
    return fragment;
}

/** @internal The keyed reconcile + per-item animation machine. */
function driveGroup<T>(props: TransitionGroupProps<T>, target: CoTarget, hydrateFirstRun: boolean, hydrationCursor?: HydrationCursorType): void
{
    let firstRun = true;
    let keyMap = new Map<string | number, GroupEntry>();
    const owner = getOwner();

    // Items playing their exit: still in the DOM, no longer in keyMap. The
    // ordering pass steps over them; teardown (incl. their root's dispose)
    // happens when their wait settles - or on root dispose, whichever first.
    const leaving = new Map<HTMLElement, GroupEntry>();

    // Per-leaving-element cancel (listener + timer detach) for root dispose.
    const leaveWaits = new Map<HTMLElement, () => void>();

    function family(direction: 'enter' | 'leave'): { from: string; active: string; to: string } | null
    {
        if (props.name === undefined)
        {
            return null;
        }
        return {
            from: `${ props.name }-${ direction }-from`,
            active: `${ props.name }-${ direction }-active`,
            to: `${ props.name }-${ direction }-to`
        };
    }

    function waitForEnd(el: HTMLElement, callback: () => void): void
    {
        const duration = props.duration ?? FALLBACK_TIMEOUT_MS;
        let done = false;
        function finish(): void
        {
            if (done)
            {
                return;
            }
            done = true;
            el.removeEventListener('transitionend', handler);
            clearTimeout(timer);
            leaveWaits.delete(el);
            callback();
        }
        function handler(event: Event): void
        {
            if (event.target === el)
            {
                finish();
            }
        }
        el.addEventListener('transitionend', handler);
        const timer = setTimeout(finish, duration);
        leaveWaits.set(el, () =>
        {
            done = true;
            el.removeEventListener('transitionend', handler);
            clearTimeout(timer);
            leaveWaits.delete(el);
        });
    }

    function playEnter(el: HTMLElement): void
    {
        const cls = family('enter');
        if (cls === null)
        {
            return;
        }
        el.classList.add(cls.from, cls.active);
        void el.offsetHeight;
        requestAnimationFrame(() =>
        {
            el.classList.remove(cls.from);
            el.classList.add(cls.to);
            waitForEnd(el, () =>
            {
                el.classList.remove(cls.active, cls.to);
            });
        });
    }

    /** Takes a row out, then ends it: its cleanups see an element that is gone from the page, or shown elsewhere. */
    function removeRow(entry: GroupEntry, errors: unknown[]): void
    {
        const here = holds(target, entry.el);
        if (here)
        {
            target.parent().removeChild(entry.el);
        }
        clearLeaving(entry.el, family('leave'));
        if (here)
        {
            releaseNode(entry.el, entry.dispose, errors);
        }
        else
        {
            attempt(entry.dispose, errors);
        }
    }

    function playLeave(entry: GroupEntry, errors: unknown[]): void
    {
        const el = entry.el;
        const cls = family('leave');
        if (cls === null)
        {
            removeRow(entry, errors);
            return;
        }
        leaving.set(el, entry);
        // A leaving ROW is exactly as clickable as a leaving element: it stays in the DOM with its
        // handlers and reactive scope alive for the whole animation, so a delete button in a list
        // can be pressed twice. Same marker and same single overridable rule as `Transition`.
        ensureLeavingStyle();
        el.setAttribute(LEAVING_ATTR, '');
        el.classList.add(cls.from, cls.active);
        void el.offsetHeight;
        requestAnimationFrame(() =>
        {
            el.classList.remove(cls.from);
            el.classList.add(cls.to);
            waitForEnd(el, () =>
            {
                const late: unknown[] = [];
                leaving.delete(el);
                removeRow(entry, late);
                reportTeardownErrors(late);
            });
        });
    }

    function reconcile(items: T[]): void
    {
        // Hydration first run adopts rows in order, exactly as <For> does.
        if (firstRun && hydrateFirstRun)
        {
            firstRun = false;
            const cursor = hydrationCursor as HydrationCursorType;
            const adopted = new Map<string | number, GroupEntry>();
            withHydrationRoots(openRoot =>
            {
                for (const [i, item] of items.entries())
                {
                    const key = props.key(item, i);
                    const index = createRowIndex(i);
                    let el!: HTMLElement;
                    let dispose!: DisposeFn;
                    openRoot((d) =>
                    {
                        dispose = d;
                        const descriptor = props.children(item, index.get);
                        el = cursor.peekElement() as HTMLElement;
                        hydrateChild(descriptor, cursor);
                    });
                    adopted.set(key, { el, dispose, setIndex: index.set });
                }
                cursor.assertExhausted('<TransitionGroup> rows');
            });
            keyMap = adopted;
            return;
        }
        const animateJoins = !firstRun;
        firstRun = false;

        const newMap = new Map<string | number, GroupEntry>();
        const newOrder: HTMLElement[] = new Array<HTMLElement>(items.length);
        const entered: HTMLElement[] = [];

        for (const [i, item] of items.entries())
        {
            const key = props.key(item, i);
            const existing = keyMap.get(key);
            if (existing !== undefined)
            {
                existing.setIndex(i);
                newOrder[i] = existing.el;
                newMap.set(key, existing);
                keyMap.delete(key);
                continue;
            }
            const index = createRowIndex(i);
            let el!: HTMLElement;
            let dispose!: DisposeFn;
            createBranchRoot((d) =>
            {
                dispose = d;
                el = placed(props.children(item, index.get)) as HTMLElement;
            });
            newOrder[i] = el;
            newMap.set(key, { el, dispose, setIndex: index.set });
            entered.push(el);
        }

        // Departed keys play their exit where they stand. Without a name that ends them here, and
        // a cleanup that throws has to wait until the new rows are placed.
        const errors: unknown[] = [];
        for (const entry of keyMap.values())
        {
            playLeave(entry, errors);
        }
        keyMap = newMap;
        if (owner?.disposed)
        {
            // A row disposed the group while it was being updated. Nothing else ends its rows.
            endAll(errors);
        }
        else
        {
            attempt(() => placeRows(newOrder, animateJoins ? entered : []), errors);
        }
        reportTeardownErrors(errors);
    }

    /**
     * Sequential ordering pass: march a cursor through the range, stepping
     * over leaving elements (they hold their place until their exit ends),
     * and insert each live element where the cursor stands. Then the joins play.
     */
    function placeRows(newOrder: HTMLElement[], joins: HTMLElement[]): void
    {
        const parent = target.parent();
        const { start, end } = target;
        let cursor: ChildNode | null = start.nextSibling;
        for (const el of newOrder)
        {
            while (cursor !== null && cursor !== end && leaving.has(cursor as HTMLElement))
            {
                cursor = cursor.nextSibling;
            }
            if (cursor === el)
            {
                cursor = cursor.nextSibling;
                continue;
            }
            parent.insertBefore(el, cursor ?? end);
        }

        for (const el of joins)
        {
            playEnter(el);
        }
    }

    // Once the list is going away, a row's cleanup that writes it builds no row again.
    let closing = false;
    const stop = createHydrationEffect(hydrateFirstRun, () =>
    {
        if (closing)
        {
            return;
        }
        const items = resolveReactive(props.each) as T[];
        untrack(() => reconcile(items));
    });

    function endAll(errors: unknown[]): void
    {
        for (const cancel of [...leaveWaits.values()])
        {
            cancel();
        }
        const gone = [...leaving.values()];
        const rows = [...keyMap.values()];
        leaving.clear();
        keyMap.clear();
        for (const entry of gone)
        {
            removeRow(entry, errors);
        }
        for (const entry of rows)
        {
            releaseNode(entry.el, entry.dispose, errors);
            // A row that rendered no element failed when it was placed. The rows after it still end.
            entry.el?.parentNode?.removeChild(entry.el);
        }
    }

    onRootDispose(() =>
    {
        const errors: unknown[] = [];
        closing = true;
        endAll(errors);
        attempt(stop, errors);
        reportTeardownErrors(errors);
    });
}
