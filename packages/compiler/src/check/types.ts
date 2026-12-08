/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// The diagnostic shapes the checker reports in.

/** Zero-based line/character position. */
export interface Position
{
    line: number;
    character: number;
}

/** A half-open `[start, end)` range. */
export interface Range
{
    start: Position;
    end: Position;
}

/** Diagnostic severities. */
export const DiagnosticSeverity =
{
    Error: 1,
    Warning: 2,
    Information: 3,
    Hint: 4
} as const;

/** One of the {@link DiagnosticSeverity} values. */
export type DiagnosticSeverityValue = (typeof DiagnosticSeverity)[keyof typeof DiagnosticSeverity];

/** A problem reported on a range. */
export interface Diagnostic
{
    range: Range;
    severity: DiagnosticSeverityValue;
    message: string;
    code?: string | number | undefined;
}
