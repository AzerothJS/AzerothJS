/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * The lint for a condition that picks an attribute's word for off. `translate={ code && 'no' }` is `no` for a `code`
 * that is false as well, because `false` is written as that word (see ATTRIBUTES in azerothjs/semantics).
 *
 * It reports what it can prove. The condition is a boolean by its shape, as in `!code` and `a === b`, or a prop, a state
 * or a derived value that is declared as one. Of another type it may give no word at all: `name && 'no'` writes nothing
 * for no name.
 *
 * @internal
 */

import * as ts from 'typescript/ast';
import { ATTRIBUTES, attributeText } from 'azerothjs/semantics';
import type { MarkupElement, MarkupFragment } from './types.ts';
import type { ComponentDecl } from './ast.ts';
import type { ReactiveAnalysis } from './analyze.ts';
import type { LintWarning } from './lint.ts';
import { analyzeComponent } from './analyze.ts';
import { walkMarkupDeep } from './diagnostics.ts';
import { bareExpression, wholeExpression } from './markup-util.ts';
import { parseModule } from './parser.ts';
import { parseComponentParam, parseDeclarationSlice } from './ts-slice.ts';
import { literalText, nodeText, parseSource, rethrowParseServerError } from './ts-parser.ts';

/** The attributes of HTML that have words. ARIA's were given the word for `false` from the start. */
const WORDS: ReadonlySet<string> = new Set([...ATTRIBUTES].filter(([name, { value }]) => typeof value === 'object' && !name.startsWith('aria-')).map(([name]) => name));

/** One of them with an expression, so that any other markup is not walked. */
const GIVEN = new RegExp(`\\b(?:${ [...WORDS].join('|') })\\s*=\\s*\\{`, 'i');

/** Reports each attribute of `root` whose expression is the word for off, or `false`, whatever its condition is. */
export function lintOffWords(root: MarkupElement | MarkupFragment, source: string, warnings: LintWarning[]): void
{
    if (!GIVEN.test(source.slice(root.start, root.end)))
    {
        return;
    }
    let declared: Declared | null | undefined;
    walkMarkupDeep(source, root, {
        element: (el) =>
        {
            for (const { name, value, start, end } of el.isComponent ? [] : el.attributes)
            {
                const word = name !== null && WORDS.has(name.toLowerCase()) ? attributeText(name, false, el.tag, el.namespace) : null;
                if (word === null || value.kind !== 'expression')
                {
                    continue;
                }
                const better = rewrite(value.code, word, (expr) =>
                {
                    declared = declared === undefined ? declaredAround(source, root.start) : declared;
                    return declared !== null && isDeclaredBoolean(expr, source, start, declared);
                });
                if (better !== null)
                {
                    warnings.push({
                        code: 'azeroth/off-either-way',
                        message: `\`${ name }={ ${ value.code.replace(/\s+/g, ' ') } }\` is "${ word }" whether its condition holds or not: \`false\` is written `
                            + `as that word on this attribute. For no attribute write \`${ name }={ ${ better } }\`.`,
                        start,
                        end
                    });
                }
            }
        }
    });
}

/** What to write for a choice between the word and `false`; null for any other expression, and for a condition not known to give `false`. */
function rewrite(code: string, word: string, isDeclared: (expr: ts.Expression) => boolean): string | null
{
    const expr = wholeExpression(code);
    if (expr === undefined)
    {
        return null;
    }
    const text = (node: ts.Expression): string => nodeText(node).replace(/\s+/g, ' ');
    const isWord = (node: ts.Expression): boolean =>
    {
        const said = bareExpression(node);
        return (ts.isStringLiteral(said) || ts.isNoSubstitutionTemplateLiteral(said)) && literalText(said).toLowerCase() === word;
    };
    if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
    {
        return isWord(expr.right) && mayBeFalse(expr.left, isDeclared) ? `${ text(expr.left) } ? ${ text(expr.right) } : undefined` : null;
    }
    if (ts.isConditionalExpression(expr))
    {
        const [yes, no] = [expr.whenTrue, expr.whenFalse].map(node => (isWord(node) ? text(node) : bareExpression(node).kind === ts.SyntaxKind.FalseKeyword ? 'undefined' : null));
        const chosen = yes !== null && no !== null && (yes === 'undefined') !== (no === 'undefined');
        return chosen ? `${ text(expr.condition) } ? ${ yes } : ${ no }` : null;
    }
    return null;
}

const COMPARISONS: ReadonlySet<ts.SyntaxKind> = new Set([
    ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
    ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken,
    ts.SyntaxKind.InKeyword, ts.SyntaxKind.InstanceOfKeyword
]);

/** Whether `false` is among what an expression can give, for sure. */
function mayBeFalse(node: ts.Expression, isDeclared: (expr: ts.Expression) => boolean): boolean
{
    const of = (part: ts.Expression): boolean => mayBeFalse(part, isDeclared);
    if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node))
    {
        return of(node.expression);
    }
    if (ts.isAsExpression(node) || ts.isTypeAssertion(node))
    {
        return isBooleanType(node.type);
    }
    if (ts.isPrefixUnaryExpression(node))
    {
        return node.operator === ts.SyntaxKind.ExclamationToken;
    }
    if (ts.isConditionalExpression(node))
    {
        return of(node.whenTrue) || of(node.whenFalse);
    }
    if (ts.isCallExpression(node))
    {
        return ts.isIdentifier(node.expression) && node.expression.text === 'Boolean';
    }
    if (ts.isBinaryExpression(node))
    {
        const operator = node.operatorToken.kind;
        const both = operator === ts.SyntaxKind.AmpersandAmpersandToken || operator === ts.SyntaxKind.QuestionQuestionToken;
        return COMPARISONS.has(operator)
            || (both && (of(node.left) || of(node.right)))
            || (operator === ts.SyntaxKind.BarBarToken && of(node.right));
    }
    return node.kind === ts.SyntaxKind.FalseKeyword || isDeclared(node);
}

/** Whether a type annotation has `false` among its values, for sure. */
function isBooleanType(type: ts.TypeNode): boolean
{
    if (ts.isParenthesizedTypeNode(type))
    {
        return isBooleanType(type.type);
    }
    return type.kind === ts.SyntaxKind.BooleanKeyword
        || (ts.isUnionTypeNode(type) && type.types.some(isBooleanType))
        || (ts.isLiteralTypeNode(type) && type.literal.kind === ts.SyntaxKind.FalseKeyword);
}

/** The names and the props that the component around some markup declares as booleans. */
interface Declared
{
    analysis: ReactiveAnalysis;
    names: ReadonlySet<string>;
    props: ReadonlySet<string>;
}

/** Whether an expression at `at` reads one of them. A name that stands for something else there is not the component's. */
function isDeclaredBoolean(expr: ts.Expression, source: string, at: number, { analysis, names, props }: Declared): boolean
{
    // The analysis has resolved what each attribute and each hole reads. In a function inside a hole a name can be its own.
    const scope = analysis.scopes.filter(({ span }) => span.start <= at && at < span.end).at(-1);
    if (scope === undefined || /=>|\bfunction\b/.test(source.slice(scope.span.start, at)))
    {
        return false;
    }
    if (ts.isIdentifier(expr))
    {
        return names.has(expr.text) && scope.deps.some(dep => (dep.kind === 'source' ? dep.name : dep.field) === expr.text);
    }
    return ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === analysis.paramName
        && props.has(expr.name.text) && scope.deps.some(dep => dep.kind === 'prop' && dep.field === expr.name.text);
}

/** What the component around `at` declares; null outside a component and in one that does not parse. */
function declaredAround(source: string, at: number): Declared | null
{
    const { items } = parseModule(source);
    const component = items.find((item): item is ComponentDecl => item.kind === 'component' && item.start <= at && at < item.end);
    if (component === undefined)
    {
        return null;
    }
    try
    {
        const analysis = analyzeComponent(source, component);
        const types = items.filter(({ kind }) => kind === 'opaque').map(({ start, end }) => source.slice(start, end)).join('\n');
        const { names, props } = propsOf(source, component, types);
        for (const item of component.body)
        {
            const parsed = item.kind === 'state' || item.kind === 'derived' || item.kind === 'deferred' ? parseDeclarationSlice(source, item) : null;
            // A state that starts as true is a boolean too. Of other declarations only what is seen here counts.
            const { type, initializer } = parsed ?? {};
            if (parsed !== null && (type !== undefined ? isBooleanType(type)
                : initializer !== undefined && (initializer.kind === ts.SyntaxKind.TrueKeyword || mayBeFalse(initializer, () => false))))
            {
                names.add(parsed.name);
            }
        }
        return { analysis, names, props };
    }
    catch (error)
    {
        rethrowParseServerError(error);
        return null;
    }
}

/** The boolean props of a component, by the field of its props object and by the name its pattern gives them. */
function propsOf(source: string, component: ComponentDecl, types: string): { names: Set<string>; props: Set<string> }
{
    const names = new Set<string>();
    const props = new Set<string>();
    if (component.propsParam === null)
    {
        return { names, props };
    }
    const { typeSpan, patternSpan } = parseComponentParam(source.slice(component.propsParam.start, component.propsParam.end), component.propsParam.start);
    if (typeSpan !== null)
    {
        const alias = parseSource(`type __P = ${ source.slice(typeSpan.start, typeSpan.end) };`, ts.ScriptKind.TS).statements[0];
        const members = alias !== undefined && ts.isTypeAliasDeclaration(alias) ? membersOf(alias.type, types) : [];
        for (const member of members)
        {
            if (ts.isPropertySignatureDeclaration(member) && ts.isIdentifier(member.name) && member.type !== undefined && isBooleanType(member.type))
            {
                props.add(member.name.text);
            }
        }
    }
    if (patternSpan !== null)
    {
        const statement = parseSource(`const ${ source.slice(patternSpan.start, patternSpan.end) } = 0;`, ts.ScriptKind.TS).statements[0];
        const pattern = statement !== undefined && ts.isVariableStatement(statement) ? statement.declarationList.declarations[0]?.name : undefined;
        for (const element of pattern !== undefined && ts.isObjectBindingPattern(pattern) ? pattern.elements : [])
        {
            const local = element.name;
            const field = element.propertyName ?? local;
            const starts = element.initializer?.kind;
            if (local !== undefined && ts.isIdentifier(local) && field !== undefined && ts.isIdentifier(field)
                && (typeSpan === null ? starts === ts.SyntaxKind.FalseKeyword || starts === ts.SyntaxKind.TrueKeyword : props.has(field.text)))
            {
                names.add(local.text);
            }
        }
    }
    return { names, props };
}

/** The members of a type written in place, or of one that the module declares under a name. */
function membersOf(type: ts.TypeNode, types: string): readonly ts.TypeElement[]
{
    if (ts.isTypeLiteralNode(type))
    {
        return type.members;
    }
    if (!ts.isTypeReferenceNode(type) || !ts.isIdentifier(type.typeName))
    {
        return [];
    }
    const name = type.typeName.text;
    for (const statement of parseSource(types, ts.ScriptKind.TS).statements)
    {
        if (ts.isInterfaceDeclaration(statement) && statement.name.text === name)
        {
            return statement.members;
        }
        if (ts.isTypeAliasDeclaration(statement) && statement.name.text === name && ts.isTypeLiteralNode(statement.type))
        {
            return statement.type.members;
        }
    }
    return [];
}
