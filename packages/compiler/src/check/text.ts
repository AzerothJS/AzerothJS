/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Offset to line/character conversion. The compiler and TypeScript both work
// in offsets; diagnostics are reported at line/character. A LineIndex precomputes the
// start offset of every line so a conversion is a binary search.

import type { Position, Range } from './types.ts';

/**
 * Precomputed line-start offsets for a source string.
 *
 * @example
 * ```ts
 * const idx = new LineIndex('a\nbc');
 * idx.positionAt(3);            // { line: 1, character: 1 }
 * ```
 */
export class LineIndex
{
    readonly #lineStarts: number[];

    readonly #text: string;

    constructor(text: string)
    {
        this.#text = text;
        this.#lineStarts = [0];
        for (let i = 0; i < text.length; i++)
        {
            if (text[i] === '\n')
            {
                this.#lineStarts.push(i + 1);
            }
        }
    }

    /** Converts a byte offset to a zero-based position. */
    public positionAt(offset: number): Position
    {
        const clamped = Math.max(0, Math.min(offset, this.#text.length));
        let lo = 0;
        let hi = this.#lineStarts.length - 1;
        while (lo < hi)
        {
            const mid = (lo + hi + 1) >> 1;
            if ((this.#lineStarts[mid] ?? 0) <= clamped)
            {
                lo = mid;
            }
            else
            {
                hi = mid - 1;
            }
        }
        return { line: lo, character: clamped - (this.#lineStarts[lo] ?? 0) };
    }

    /** Converts a `[start, end)` offset span to a Range. */
    public rangeAt(start: number, end: number): Range
    {
        return { start: this.positionAt(start), end: this.positionAt(end) };
    }
}
