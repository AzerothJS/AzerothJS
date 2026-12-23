/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * The small shared EMITTER helpers (codegen and the type projection consult them). Language
 * FACTS - the event namespace, content properties, factory props, builtins - live in
 * `azerothjs/semantics`, the one owner every backend imports; this module keeps only the
 * emission mechanics:
 *   - wrapDynamic   - the reactivity-shape heuristic (wrap a computed expression in a getter; leave a
 *                     bare getter / fn-literal / collection verbatim);
 *   - isFunctionLiteral / isBareReference / isLiteralValue - the expression-shape predicates the
 *                     reactive-wrapping heuristic is built from (shared by codegen and the IR lowerer);
 *   - isUncomputed  - the same question as the type projection asks it, whatever comments stand beside the
 *                     expression;
 *   - loneFunctionChild - the child the IR lowerer passes through as a tag's children function
 *                     (shared with the diagnostics so the refusal matches the lowering);
 *   - withoutSpacing - the children of a one-element builtin once the same-line spacing beside its
 *                     child is dropped (shared with the diagnostics the same way);
 *   - quoteString   - string-literal quoting;
 *   - objectKey     - object-key quoting;
 *   - alreadyImports - whether a module already names-imports a symbol (used by both emitters before they
 *                     inject runtime imports);
 *   - walkComponentTags - walk a markup tree's component tags.
 *
 * All of these are compiler-internal EXCEPT {@link walkComponentTags}, which is re-exported from the
 * package index.
 */

import * as ts from 'typescript/ast';
import { isBindingAttr, type MarkupContext } from 'azerothjs/semantics';
import { blankMarkupRegions } from './markup-parser.ts';
import { identifierEnd } from './code-walker.ts';
import { attributeParsingContext, isWhitespace, skipTrivia, withoutInvisible } from './scanner.ts';
import { parseExpressionSlice } from './ts-slice.ts';
import type {
    MarkupAttribute,
    MarkupChild,
    MarkupElement,
    MarkupExpression,
    MarkupFragment
} from './types.ts';

/** Ordinary component props and spreads may supply renderable children, including a fallback. */
export function attributeMarkupContext(node: MarkupElement, attr: MarkupAttribute): MarkupContext | undefined
{
    return attributeParsingContext(node.isComponent, attr.name, node.context ?? node.namespace);
}


/** The accessor name a builtin's let or index attribute declares for its children. */
export function markupBindingName(tag: string, attr: MarkupAttribute): string | undefined
{
    if (attr.spread || attr.name === null || attr.value.kind !== 'expression' || !isBindingAttr(tag, attr.name))
    {
        return undefined;
    }
    const name = withoutInvisible(attr.value.code).trim();
    return /^[A-Za-z_$][\w$]*$/.test(name) ? name : undefined;
}

/** An expression without the parentheses and casts around it. */
export function bareExpression(expr: ts.Expression): ts.Expression
{
    while (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)
        || ts.isNonNullExpression(expr) || ts.isTypeAssertion(expr))
    {
        expr = expr.expression;
    }
    return expr;
}

/** The whole of an expression without the parentheses and casts around it; undefined where it is not one expression. */
export function wholeExpression(text: string): ts.Expression | undefined
{
    const input = text.includes('<') ? blankMarkupRegions(text, 0, text.length) : text;
    const { sourceFile } = parseExpressionSlice(input, 0);
    const statement = sourceFile.statements[0];
    if (sourceFile.statements.length !== 1 || statement === undefined || !ts.isExpressionStatement(statement)
        || !ts.isParenthesizedExpression(statement.expression))
    {
        return undefined;
    }
    return bareExpression(statement.expression.expression);
}

/** Whether a value is a member of an object, such as `book?.write` or `book[key]`: a method, called as such, keeps its object. */
export function isMemberAccess(code: string): boolean
{
    const expr = wholeExpression(code);
    return expr !== undefined && (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr));
}

/**
 * Classify the whole expression. Looking only at its opening token makes a join,
 * index or immediately invoked function look like a value to pass through.
 */
function literalKind(code: string): 'callback' | 'thunk' | 'collection' | undefined
{
    const text = code.trim();
    const first = text.slice(skipTrivia(text, 0));
    // Most expressions are simple reads or calls. Avoid parsing those a second time.
    if (!/^[([{<]/.test(first) && !/^(?:async|function)\b/.test(first) && !text.includes('=>'))
    {
        return undefined;
    }
    const expr = wholeExpression(text);
    if (expr === undefined)
    {
        return undefined;
    }
    if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr))
    {
        return expr.parameters.length > 0 ? 'callback' : 'thunk';
    }
    // Grouped collections have always requested a computed binding. Preserve that
    // spelling, including on an expression with an erased TypeScript assertion.
    if ((first.startsWith('[') && ts.isArrayLiteralExpression(expr))
        || (first.startsWith('{') && ts.isObjectLiteralExpression(expr)))
    {
        return 'collection';
    }
    return undefined;
}

/**
 * The span of an expression in `[start, end)` without the space around it. A line break stays where the expression may
 * end in a comment, which would take in whatever is written after it.
 */
export function expressionSpan(source: string, start: number, end: number): { start: number; end: number }
{
    let from = start;
    let to = end;
    while (from < to && isWhitespace(source[from]))
    {
        from++;
    }
    while (to > from && isWhitespace(source[to - 1]))
    {
        to--;
    }
    const lineBreak = source.slice(from, to).includes('//') ? /\r\n|[\r\n\u2028\u2029]/.exec(source.slice(to, end)) : null;
    return { start: from, end: lineBreak === null ? to : to + lineBreak.index + lineBreak[0].length };
}

/** True for a function value, including a render callback containing markup. */
export function isFunctionLiteral(code: string): boolean
{
    if (!code.includes('=>') && !/\bfunction\b/.test(code))
    {
        return false;
    }
    const kind = literalKind(code);
    return kind === 'callback' || kind === 'thunk';
}

/** A callback with parameters receives contextual types from its component. */
export function isRenderCallback(code: string): boolean
{
    return literalKind(code) === 'callback';
}

/** A comment-led hole can be a thunk inside a generated let= branch. */
export function isDirectFunctionChild(code: string): boolean
{
    return /^\s*\/(?:\*|\/)/.test(code) ? isRenderCallback(code) : isFunctionLiteral(code);
}

/** Whole function and bare collection values pass through to the runtime. One after a comment keeps its getter, see {@link isBareReference}. */
export function isLiteralValue(code: string): boolean
{
    const kind = literalKind(code);
    return kind !== undefined && (kind !== 'collection' || /^\s*[[{]/.test(code));
}

/**
 * Whether an expression computes nothing: a name, a dotted path, a function, a list or an object, with or without
 * comments. TypeScript is shown such a value itself, since a getter would hide what cannot be rendered.
 */
export function isUncomputed(code: string): boolean
{
    return barePath(code) !== null || literalKind(code) !== undefined;
}

/**
 * The child a component tag receives as its children function: the only child, when it is a
 * function literal. Whitespace text counts, so a same-line padded function is not lone.
 *
 * @example
 * ```ts
 * loneFunctionChild(parseMarkup('<Show>{ () => <p/> }</Show>', 0).node.children); // the expression
 * loneFunctionChild(parseMarkup('<Show> { () => <p/> } </Show>', 0).node.children); // undefined
 * ```
 */
export function loneFunctionChild(children: MarkupChild[]): MarkupExpression | undefined
{
    const only = children[0];
    return children.length === 1 && only?.kind === 'expression' && isDirectFunctionChild(only.code) ? only : undefined;
}

/**
 * `children` without the same-line spacing the parser marked. A character reference or a
 * non-ASCII space is text and stays.
 *
 * @example
 * ```ts
 * withoutSpacing(parseMarkup('<For> { () => <li/> } </For>', 0).node.children); // [the expression]
 * ```
 */
export function withoutSpacing(children: MarkupChild[]): MarkupChild[]
{
    return children.filter(child => !(child.kind === 'text' && child.spacing === true));
}

/** The name or dotted path an expression is, without the space and the comments in it; null for any other expression. */
export function barePath(code: string): string | null
{
    let path = '';
    for (let i = skipTrivia(code, 0); ; i = skipTrivia(code, i + 1))
    {
        const end = identifierEnd(code, i);
        if (end === i)
        {
            return null;
        }
        path += code.slice(i, end);
        i = skipTrivia(code, end);
        if (code[i] !== '.')
        {
            return i < code.length ? null : path;
        }
        path += '.';
    }
}

/**
 * True when `code` is a single bare identifier or dotted path (e.g. `draft`, `props.x`). A comment may stand beside a
 * name. One beside a path makes a computed value of it, which a getter behind the path keeps live.
 *
 * @example
 * ```ts
 * isBareReference('props.value');  // true
 * isBareReference('draft // own'); // true
 * isBareReference('a + b');        // false
 * ```
 */
export function isBareReference(code: string): boolean
{
    return /^[A-Za-z_$][\w$]*(\s*\.\s*[A-Za-z_$][\w$]*)*$/.test(code.trim()) || /^[\w$]+$/.test(barePath(code) ?? '');
}

/**
 * Decides how a dynamic `{expr}` is emitted. Passed through verbatim when it's
 * already the right shape for the runtime:
 *   - an event handler,
 *   - a function literal (handler / render fn / key fn),
 *   - a bare reference (a signal getter, a component, props.x),
 *   - an array/object literal (e.g. `on={[res]}`, a props bag).
 * Everything else is a computed value, wrapped in a getter so h() (and
 * reactive props like `when`/`each`) stay fine-grained.
 *
 * @example
 * ```ts
 * wrapDynamic('a + b', false);   // '() => (a + b)' (computed -> wrapped)
 * wrapDynamic('count', false);   // 'count' (bare reference -> verbatim)
 * wrapDynamic('save()', true);   // 'save()' (event handler -> verbatim)
 * ```
 */
export function wrapDynamic(code: string, isEventHandler: boolean): string
{
    const { start, end } = expressionSpan(code, 0, code.length);
    const compiled = code.slice(start, end);
    if (
        isEventHandler ||
        isBareReference(compiled) ||
        isLiteralValue(compiled)
    )
    {
        return compiled;
    }
    return `() => (${ compiled })`;
}

/**
 * Escape for every character that cannot appear RAW inside an emitted single-quoted literal. The four
 * line terminators are the load-bearing ones: a raw CR reaches the emitter from `<style>`/`<script>`
 * CDATA, a static attribute value, a folded constant, and `&#13;`, and a CRLF checkout puts one in
 * front of every newline - unescaped, each terminates the literal and the emitted module is a syntax
 * error attributed to the author's markup.
 */
const LITERAL_ESCAPES: Readonly<Record<string, string>> =
{
    '\\': '\\\\',
    '\'': '\\\'',
    '\n': '\\n',
    '\r': '\\r',
    '\u2028': '\\u2028',
    '\u2029': '\\u2029'
};

/**
 * Escapes a literal string for emission inside single quotes.
 *
 * @example
 * ```ts
 * quoteString('a\'b'); // "'a\\'b'" (the inner quote is escaped)
 * ```
 */
export function quoteString(value: string): string
{
    return `'${ value.replace(/[\\'\n\r\u2028\u2029]/g, ch => LITERAL_ESCAPES[ch] ?? ch) }'`;
}

/**
 * Quotes an object key when it isn't a valid bare identifier.
 *
 * @example
 * ```ts
 * objectKey('class');   // 'class' (bare identifier, unquoted)
 * objectKey('data-id'); // "'data-id'" (hyphen -> quoted)
 * ```
 */
export function objectKey(name: string): string
{
    return /^[A-Za-z_$][\w$]*$/.test(name) ? name : `'${ name }'`;
}

/**
 * True when the module source already names-imports `name` (so an emitter must not re-declare it when
 * injecting runtime imports). Shared by the runtime codegen and the type projection.
 *
 * @example
 * ```ts
 * alreadyImports("import { h } from 'x'", 'h'); // true
 * alreadyImports("import { h } from 'x'", 'Show'); // false
 * ```
 */
export function alreadyImports(source: string, name: string): boolean
{
    return new RegExp(`import\\s*\\{[^}]*\\b${ name }\\b[^}]*\\}\\s*from`).test(source);
}

/**
 * Visits the markup element tree (NOT expression holes) and calls `visit` with the tag of every
 * component (capitalised/dotted) element. Use it to discover which components/built-ins a markup tree
 * references - e.g. to drive auto-import. Expression holes are handled by the caller's own recursion.
 *
 * @param node - The markup element or fragment to walk.
 * @param visit - Called once per component tag encountered (in source order).
 * @returns Nothing; results are delivered through `visit`.
 * @example
 * ```ts
 * const { node } = parseMarkup('<Show><p>hi</p></Show>', 0);
 * const tags: string[] = [];
 * walkComponentTags(node, (tag) => tags.push(tag));
 * tags; // ['Show'] (the lowercase <p> host element is skipped)
 * ```
 */
export function walkComponentTags(node: MarkupElement | MarkupFragment, visit: (tag: string) => void): void
{
    if (node.kind === 'element' && node.isComponent)
    {
        visit(node.tag);
    }
    for (const child of node.children)
    {
        if (child.kind === 'element' || child.kind === 'fragment')
        {
            walkComponentTags(child, visit);
        }
    }
}
