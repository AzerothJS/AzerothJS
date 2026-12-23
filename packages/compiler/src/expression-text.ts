/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * What the braces of a hole, an attribute and a spread hold: the text of one expression.
 *
 * The compiler writes that text into code of its own, between parentheses, as an argument or as the value of a key. Text
 * that closes a bracket it did not open, or goes on after its expression, would become part of that code. TypeScript says
 * whether a text is one expression (readExpressions in analyze.ts), and here what keeps it from being one.
 *
 * @internal Compiler support; not part of the package's public API.
 */

import * as ts from 'typescript/ast';

import type { MarkupContext, Span } from './types.ts';

import { identifierEnd } from './code-walker.ts';
import { CompileError } from './markup-parser.ts';
import { asStatements } from './lower-reactive.ts';
import { maskMarkupOperands, tryParseConstruct } from './parser.ts';
import { isCodeWhitespace, skipTrivia } from './scanner.ts';
import { parseErrors, rethrowParseServerError } from './ts-parser.ts';
import { parseExpressionSlice, parseStatementsSlice, parseValueEnd } from './ts-slice.ts';

/** The part of a text that keeps it from being one expression, counted from its start. */
export interface Misreading extends Span
{
    /** Nothing but space and comments, text left over after the expression, or a syntax error in it. */
    kind: 'nothing' | 'rest' | 'syntax';
    /** What TypeScript says of a syntax error. */
    text?: string;
    /** The options, the parameters or the dependency of a keyword statement that the syntax error is in. */
    part?: Span;
    /** Whether the text left over starts with a statement. */
    statement?: boolean;
}

/**
 * What keeps a text from being one expression; null where TypeScript finds nothing, or where its markup does not parse, which
 * is told by itself. `held` says that a function around the text may give `await` and `yield` their meaning, and `context` in
 * which markup it stands.
 */
export function misreading(text: string, held: boolean, context?: MarkupContext): Misreading | null
{
    try
    {
        return readText(text, held, context);
    }
    catch (error)
    {
        rethrowParseServerError(error);
        if (error instanceof CompileError)
        {
            return null;
        }
        throw error;
    }
}

function readText(text: string, held: boolean, context: MarkupContext | undefined): Misreading | null
{
    // A number, unlike parentheses, takes no second operand for its arguments. It must not join the word before it.
    const masked = maskMarkupOperands(text, true, context, (_code, start, end) => ' 0'.padEnd(end - start));
    const first = skipTrivia(text, 0);
    if (first === text.length)
    {
        return { kind: 'nothing', start: 0, end: text.length };
    }
    let length = text.length;
    while (isCodeWhitespace(text[length - 1]))
    {
        length--;
    }
    // The number stands one character after the start of its markup.
    const markupStart = (at: number): number => (text[at - 1] === '<' && masked[at - 1] === ' ' ? at - 1 : at);
    const { text: code, others } = asStatements(masked);
    const rest = skipTrivia(code, Math.max(0, parseValueEnd(code, held).end));
    if (rest < length)
    {
        // TypeScript reads `let`, `type` or `state` as a name, after which the rest of the statement is left over.
        const all = startsStatement(masked, first);
        return { kind: 'rest', start: markupStart(all ? first : rest), end: length, statement: all || startsStatement(masked, rest) };
    }
    const found = [{ start: 0, end: length, text: code }, ...others].flatMap(({ start: from, end: to, text: part }, i): Misreading[] =>
    {
        const { sourceFile, mapPos } = parseExpressionSlice(part, from, held);
        const [error] = parseErrors(sourceFile);
        if (error === undefined)
        {
            return [];
        }
        // An error at the end of a part is shown at its last character.
        const start = Math.min(markupStart(mapPos(error.start)), to - 1);
        const end = Math.max(start + 1, Math.min(mapPos(error.end), to));
        return [{ kind: 'syntax', start, end, text: error.text, ...(i > 0 && { part: { start: from, end: to } }) }];
    });
    // Options with a bracket left open take in what follows them, so the statements around them may end too early.
    return found.sort((a, b) => a.start - b.start)[0] ?? null;
}

/** Whether the word at `at` starts a statement that is no expression: one of the framework, or what TypeScript takes for one. */
function startsStatement(code: string, at: number): boolean
{
    if (identifierEnd(code, at) === at)
    {
        return false;
    }
    if (tryParseConstruct(code, at, code.length) !== null)
    {
        return true;
    }
    const [statement] = parseStatementsSlice(code.slice(at), 0).sourceFile.statements;
    if (statement !== undefined && (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)))
    {
        // One without a name is an expression.
        return (statement.name?.text ?? '') !== '';
    }
    return statement !== undefined && !ts.isExpressionStatement(statement) && !ts.isLabeledStatement(statement);
}
