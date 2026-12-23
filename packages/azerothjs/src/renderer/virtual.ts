/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * Windowed rendering: ten thousand rows cost ten thousand rows, while a viewport shows
 * thirty. The visible window plus overscan is rendered inside a spacer that preserves the
 * scrollbar, and rows are repositioned as the user scrolls.
 *
 * The trap this exists to remove is the re-slice. A hand-rolled virtualizer derives its
 * window from the raw scroll position, which changes every frame, so the window memo
 * invalidates and the list re-slices and reconciles on every scrolled pixel even when the
 * same thirty rows are visible. The fix is an EQUALITY-GUARDED range memo - the same start
 * and end is the same value, so no downstream work happens - and that is precisely the piece
 * hand-rolled versions ship without.
 *
 * Deliberately fixed `itemSize` and an explicit viewport size, with no per-item measurement:
 * a measurement cache is a future surface, and fixed sizing already covers tables, feeds and
 * logs. Positioning is plain CSS - an outer scroller, a spacer carrying the total height, and
 * absolutely positioned rows.
 */

import { createMemo, createSignal, type Getter } from '../reactivity/index.ts';
import { h } from './h.ts';
import { For } from './for.ts';
import type { MountNode } from '../component/index.ts';

/** Options for {@link createVirtualizer}. */
export interface VirtualizerOptions
{
    /** Total item count - a getter so growth/shrink re-windows reactively. */
    count: () => number;

    /** Fixed size of one item along the scroll axis, in pixels. */
    itemSize: number;

    /** The viewport's size along the scroll axis, in pixels - a getter for resizable viewports. */
    viewportSize: () => number;

    /** Extra items rendered on EACH side of the visible window (default 5). */
    overscan?: number;
}

/** The half-open item window [start, end] currently worth rendering. */
export interface VirtualRange
{
    start: number;
    end: number;
}

/** What {@link createVirtualizer} returns - the headless windowing core. */
export interface Virtualizer
{
    /**
     * The window to render - an EQUALITY-GUARDED memo: scrolling within the
     * same window produces the SAME value, so nothing downstream re-runs.
     */
    range: Getter<VirtualRange>;

    /** Total scrollable size (count * itemSize) - the spacer's height. */
    totalSize: Getter<number>;

    /** The absolute offset (px) of one index - position rows with it. */
    offsetOf: (index: number) => number;

    /** Feed the current scroll position (the scroller's onScroll). */
    setScrollOffset: (offset: number) => void;
}

/**
 * The headless windowing core: feed it scroll positions, read an equality-guarded
 * range. Use it directly for bespoke layouts (horizontal lists, grids composed of
 * two virtualizers, custom scroll containers); reach for {@link VirtualList} when
 * a standard vertical list is all you need.
 */
export function createVirtualizer(options: VirtualizerOptions): Virtualizer
{
    const overscan = options.overscan ?? 5;
    const [scrollOffset, setScrollOffset] = createSignal(0);

    const range = createMemo<VirtualRange>(
        () =>
        {
            const count = options.count();
            const size = options.viewportSize();
            const offset = scrollOffset();
            // START-QUANTIZED window: the range depends only on the FIRST visible
            // row index plus a CONSTANT visible count (+1 covers the partial rows
            // at both edges). Scrolling within one row changes nothing - the
            // property that makes sub-row scrolling a reactive non-event. An
            // end-edge formula would re-quantize on single pixels.
            const first = Math.floor(offset / options.itemSize);
            const visible = Math.ceil(size / options.itemSize) + 1;
            return {
                start: Math.max(0, first - overscan),
                end: Math.min(Math.max(0, count - 1), first + visible - 1 + overscan)
            };
        },
        // The whole point: a scroll that lands in the same window is a non-event.
        { equals: (a, b) => a.start === b.start && a.end === b.end }
    );

    return {
        range,
        totalSize: createMemo(() => options.count() * options.itemSize),
        offsetOf: (index) => index * options.itemSize,
        setScrollOffset
    };
}

/** Props for the `<VirtualList>` component. */
export interface VirtualListProps<T>
{
    /** The full item array - a getter for reactivity; only the window renders. */
    each: () => readonly T[];

    /** Unique, stable key per item (identity across updates, as in `<For>`). */
    key: (item: T, index: number) => string | number;

    /** Fixed row height in pixels. */
    itemHeight: number;

    /** Viewport height in pixels (explicit - measurement-free and SSR-safe). */
    height: number;

    /** Extra rows above and below the viewport (default 5). */
    overscan?: number;

    /** Class for the outer scroller element. */
    class?: string;

    /**
     * Per-item render function. Receives reactive getters for the item and its
     * ABSOLUTE index, matching `<For>`'s row contract: a replaced item or a
     * shifted position updates the row in place. The returned element is
     * positioned by the list; give it `height: 100%` or the row height itself.
     */
    children: (item: () => T, index: () => number) => HTMLElement;
}

/**
 * A windowed vertical list: only the visible rows plus overscan are rendered, inside a real
 * scrollbar, and the list reconciles only when the window actually moves - not on every
 * scrolled pixel.
 *
 * Rows must be a fixed `itemHeight`. Genuinely variable-height rows are not supported;
 * measure-and-cache is a future surface. For a short list, `<For>` alone is simpler.
 *
 * @typeParam T - The item type.
 * @param props - See {@link VirtualListProps}.
 * @returns The scroller element.
 * @see {@link createVirtualizer} for the headless core, when you need your own markup.
 */
export function VirtualList<T>(props: VirtualListProps<T>): MountNode
{
    const virtualizer = createVirtualizer({
        count: () => props.each().length,
        itemSize: props.itemHeight,
        viewportSize: () => props.height,
        overscan: props.overscan ?? 5
    });

    // Sliced only when the window moves or the array identity changes, never per scrolled
    // pixel. Rows carry their absolute index, for keying and positioning.
    const windowed = createMemo(() =>
    {
        const { start, end } = virtualizer.range();
        const items = props.each();
        const out: Array<{ item: T; index: number }> = [];
        for (let i = start; i <= end && i < items.length; i++)
        {
            out.push({ item: items[i] as T, index: i });
        }
        return out;
    });

    return h('div',
        {
            class: props.class,
            style: `overflow-y:auto;height:${ props.height }px;position:relative`,
            onScroll: (event: Event) => virtualizer.setScrollOffset((event.currentTarget as HTMLElement).scrollTop)
        },
        h('div', { style: () => `position:relative;height:${ virtualizer.totalSize() }px` },
            For({
                each: windowed,
                key: (row: { item: T; index: number }) => props.key(row.item, row.index),
                children: (row: () => { item: T; index: number }) =>
                    h('div',
                        {
                            // Reactive: a reused row whose absolute index shifted (an insertion
                            // above it) repositions in place instead of keeping the top it was
                            // built with.
                            style: () => `position:absolute;left:0;right:0;height:${ props.itemHeight }px;top:${ virtualizer.offsetOf(row().index) }px`
                        },
                        props.children(() => row().item, () => row().index))
            })));
}
