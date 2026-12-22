/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// The shapes the checker reports in.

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
    Warning: 2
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

/** A problem of a project: on a range of a file, or, without either, of the project as a whole. */
export interface Finding extends Omit<Diagnostic, 'range'>
{
    /** The file as its author knows it. */
    file?: string;
    range?: Range;
}

/** What TypeScript says of a file, at its own offsets, the message as tsc prints it: each reason on a line of its own. */
export interface Said
{
    start: number;
    length: number;
    severity: DiagnosticSeverityValue;
    message: string;
    code: number;
    /** The file does not parse there. */
    syntax: boolean;
}
