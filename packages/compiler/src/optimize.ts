/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * IR optimization passes. Every optimization is a PASS over the Render Plan IR - never logic smuggled into codegen (ACP). A
 * pass is `(source, plan) -> plan`; `optimize` runs them in sequence, so future passes (dead-binding
 * elimination, expression simplification, ...) slot in here without touching lowering or codegen.
 *
 * CONSTANT FOLDING (the only pass today): a text hole whose expression is a compile-time literal
 * (`{1 + 2}`, `{"a" + "b"}`) is evaluated at compile time, baked into the template as static text, and
 * its binding dropped - zero runtime work. Folding is restricted to literals and arithmetic/concat
 * over them, so it is always safe (no identifiers, no calls, no side effects).
 *
 * @see {@link optimize} - run the pipeline
 * @internal Compiler optimization stage; not part of the package's public API.
 */

import * as ts from 'typescript/ast';

import type { RenderPlan, TemplateNode, TemplateElement, StaticAttr, Binding } from './ir.ts';

import { CONTENT_PROPERTIES, attributeText, isChildResolvedProperty, isTextValueProperty } from 'azerothjs/semantics';
import { literalText } from './ts-parser.ts';
import { parseExpressionSlice } from './ts-slice.ts';

/**
 * Runs the optimization passes over a render plan.
 *
 * Passes MUST be pure IR-to-IR transforms; new ones are appended here, so the pipeline grows
 * without lowering or codegen changing. Constant folding, the only pass today, handles
 * literal arithmetic and concatenation exclusively - it never evaluates an identifier, a call
 * or anything with a side effect.
 *
 * @param source - The original source, needed to read binding spans.
 * @param plan - The lowered plan.
 * @returns The optimized plan, or the input unchanged when nothing folded.
 * @see {@link foldConstants}
 * @internal
 */
export function optimize(source: string, plan: RenderPlan): RenderPlan
{
    return foldConstants(source, plan);
}

/**
 * Folds compile-time-constant bindings into the static template, dropping them: a text hole becomes
 * static text; a constant attribute becomes the static template attribute the runtime would write
 * for it (`tabindex={0}` -> `tabindex="0"`), or none. Each fold eliminates a runtime
 * `bindHole`/`setProp` call.
 *
 * @param source - The original `.azeroth` source (to read binding spans).
 * @param plan - The render plan to fold over.
 * @returns A plan with constant bindings baked into the template (the same plan if none folded).
 * @example
 * ```ts
 * // <p>{1 + 2}</p>          -> template <p>3</p>, no binding
 * // <a tabindex={5}>...</a>   -> template <a tabindex="5">...</a>, no binding
 * ```
 * @internal
 */
export function foldConstants(source: string, plan: RenderPlan): RenderPlan
{
    const foldedText = new Map<number, string>();
    const foldedAttrs = new Map<number, StaticAttr[]>();
    const dropped = new Set<Binding>();
    // Bindings carry a node id, and what an attribute is written as depends on its element.
    const elements = collectElements(plan.template, new Map<number, TemplateElement>());
    const spread = new Set<number>();

    for (const binding of plan.bindings)
    {
        if (binding.kind === 'text')
        {
            const text = tryEvalConstant(source.slice(binding.expr.span.start, binding.expr.span.end));
            if (text !== null)
            {
                foldedText.set(binding.target, text);
                dropped.add(binding);
            }
        }
        else if (binding.kind === 'spread')
        {
            spread.add(binding.target);
        }
        else if (binding.kind === 'attribute')
        {
            const element = elements.get(binding.target);
            // The template stands before every spread, so a constant written after one stays a
            // binding: the later of the two wins.
            if (element === undefined || spread.has(binding.target))
            {
                continue;
            }
            // A content property (`innerHTML={'<b>x</b>'}`) folds to a template ATTRIBUTE, which is
            // inert in the clone while the h() path writes content - the fold would re-open the very
            // divergence the lowerer routes static content properties around. Leave it a binding.
            //
            // A child-resolved property (`<select value={'de'}>`) is the same trap: the lowerer
            // deliberately keeps it OUT of the template, and folding it back in would undo that and
            // leave no writer, which is exactly the bug for a literal `value="de"`. A textarea's
            // `value` has no attribute form either.
            const { tag } = element;
            if (CONTENT_PROPERTIES.has(binding.name) || isChildResolvedProperty(binding.name, tag) || isTextValueProperty(binding.name, tag))
            {
                continue;
            }
            const value = evalConstant(source.slice(binding.expr.span.start, binding.expr.span.end));
            if (value !== null)
            {
                dropped.add(binding);
                const text = attributeText(binding.name, value, tag, element.namespace);
                if (text !== null)
                {
                    const attrs = foldedAttrs.get(binding.target) ?? [];
                    attrs.push({ name: binding.name, value: value === true && text === '' ? true : text });
                    foldedAttrs.set(binding.target, attrs);
                }
            }
        }
    }

    if (dropped.size === 0)
    {
        return plan;
    }

    return {
        template: foldTemplate(plan.template, foldedText, foldedAttrs),
        bindings: plan.bindings.filter(b => !dropped.has(b))
    };
}

/** Every element node by its id, so a binding can be judged against its element. */
function collectElements(node: TemplateNode, into: Map<number, TemplateElement>): Map<number, TemplateElement>
{
    if (node.kind === 'element')
    {
        into.set(node.id, node);
    }
    if (node.kind === 'element' || node.kind === 'fragment')
    {
        for (const child of node.children)
        {
            collectElements(child, into);
        }
    }
    return into;
}

/** Replaces folded holes with static text and adds folded static attributes. */
function foldTemplate(node: TemplateNode, foldedText: Map<number, string>, foldedAttrs: Map<number, StaticAttr[]>): TemplateNode
{
    if (node.kind === 'hole' && foldedText.has(node.id))
    {
        return { kind: 'text', id: node.id, value: foldedText.get(node.id) as string };
    }
    if (node.kind === 'element')
    {
        const extra = foldedAttrs.get(node.id);
        return {
            ...node,
            attrs: extra ? [...node.attrs, ...extra] : node.attrs,
            children: joinText(node.children.map(child => foldTemplate(child, foldedText, foldedAttrs)))
        };
    }
    if (node.kind === 'fragment')
    {
        return { ...node, children: joinText(node.children.map(child => foldTemplate(child, foldedText, foldedAttrs))) };
    }
    return node;
}

/**
 * Makes a folded hole part of the text beside it, and nothing of an empty one. The browser reads the
 * template that way, and what is bound after it is found by counting nodes.
 */
function joinText(children: TemplateNode[]): TemplateNode[]
{
    const joined: TemplateNode[] = [];
    for (const child of children)
    {
        const last = joined.at(-1);
        if (child.kind === 'text' && last?.kind === 'text')
        {
            joined[joined.length - 1] = { ...last, value: last.value + child.value };
        }
        else if (child.kind !== 'text' || child.value !== '')
        {
            joined.push(child);
        }
    }
    return joined;
}

/**
 * Evaluates an expression at compile time when it is a literal constant (string
 * / number / boolean and arithmetic/concat over them); returns its text, or
 * null when it isn't a safe constant.
 *
 * @example
 * ```ts
 * tryEvalConstant('1 + 2');      // '3'
 * tryEvalConstant('"a" + "b"');  // 'ab'
 * tryEvalConstant('count()');    // null
 * ```
 */
export function tryEvalConstant(code: string): string | null
{
    const value = evalConstant(code);
    // Booleans render specially in text (false -> nothing), so only fold
    // string/number constants into text content.
    return typeof value === 'string' || typeof value === 'number' ? String(value) : null;
}

/**
 * The constant value of an expression (string / number / boolean and
 * arithmetic/concat over them), or null when it is not a safe constant.
 */
export function evalConstant(code: string): string | number | boolean | null
{
    const sourceFile = parseExpressionSlice(code, 0).sourceFile;
    // Only a SINGLE expression that spans the WHOLE slice can be folded. A slice with more than
    // one statement (`1; sideEffect()`) or trailing tokens after the expression would otherwise
    // fold just the prefix and silently drop the rest - changing behaviour, not just optimizing.
    if (sourceFile.statements.length !== 1)
    {
        return null;
    }
    const statement = sourceFile.statements[0];
    if (statement === undefined || !ts.isExpressionStatement(statement))
    {
        return null;
    }
    if (code.slice(statement.expression.end).trim() !== '')
    {
        return null;
    }
    let expr: ts.Expression = statement.expression;
    if (ts.isParenthesizedExpression(expr))
    {
        expr = expr.expression;
    }
    const result = evalConst(expr);
    return result === null ? null : result.value;
}

/** The constant value of an expression, or null when it isn't constant. */
function evalConst(node: ts.Expression): { value: string | number | boolean } | null
{
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    {
        return { value: literalText(node) };
    }
    if (ts.isNumericLiteral(node))
    {
        return { value: Number(literalText(node)) };
    }
    if (node.kind === ts.SyntaxKind.TrueKeyword)
    {
        return { value: true };
    }
    if (node.kind === ts.SyntaxKind.FalseKeyword)
    {
        return { value: false };
    }
    if (ts.isParenthesizedExpression(node))
    {
        return evalConst(node.expression);
    }
    if (ts.isPrefixUnaryExpression(node))
    {
        const operand = evalConst(node.operand);
        if (operand === null || typeof operand.value !== 'number')
        {
            return null;
        }
        if (node.operator === ts.SyntaxKind.MinusToken)
        {
            return { value: -operand.value };
        }
        if (node.operator === ts.SyntaxKind.PlusToken)
        {
            return { value: operand.value };
        }
        return null;
    }
    if (ts.isBinaryExpression(node))
    {
        const left = evalConst(node.left);
        const right = evalConst(node.right);
        if (left === null || right === null)
        {
            return null;
        }
        return evalBinary(node.operatorToken.kind, left.value, right.value);
    }
    return null;
}

/** Folds a binary operation over two constants. */
function evalBinary(op: ts.SyntaxKind, left: string | number | boolean, right: string | number | boolean): { value: string | number | boolean } | null
{
    if (op === ts.SyntaxKind.PlusToken)
    {
        if (typeof left === 'string' || typeof right === 'string')
        {
            return { value: String(left) + String(right) };
        }
        if (typeof left === 'number' && typeof right === 'number')
        {
            return { value: left + right };
        }
        return null;
    }
    if (typeof left !== 'number' || typeof right !== 'number')
    {
        return null;
    }
    switch (op)
    {
        case ts.SyntaxKind.MinusToken: return { value: left - right };
        case ts.SyntaxKind.AsteriskToken: return { value: left * right };
        case ts.SyntaxKind.SlashToken: return right === 0 ? null : { value: left / right };
        case ts.SyntaxKind.PercentToken: return right === 0 ? null : { value: left % right };
        default: return null;
    }
}
