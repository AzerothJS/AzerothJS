/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * The code the type check's gate reads each raw TypeScript 7 diagnostic of a projected module under.
 *
 * TypeScript 7 reports a missing member or a readonly value (2739, 2740, 2741, 4104) bare, where TypeScript 6 put the
 * code of the relation that failed over it: 2345 at a call's argument, 1360 at a `satisfies` expression. The gate reads
 * that code, so it is restored here from where the failure lies. A check outside a `satisfies` expression is reported at
 * its keyword or its value too; where the two would be read differently, the module is checked again with the outer
 * check moved elsewhere, so TypeScript itself answers which one failed.
 *
 * @internal Compiler support; not part of the package's public API.
 */

import {
    NodeFlags,
    ScriptKind,
    SyntaxKind,
    isArrowFunction,
    isCallExpression,
    isClassExpression,
    isComputedPropertyName,
    isElementAccessExpression,
    isExpressionStatement,
    isFunctionExpression,
    isNewExpression,
    isNoSubstitutionTemplateLiteral,
    isNumericLiteral,
    isParenthesizedExpression,
    isPropertyAccessExpression,
    isPropertyAssignment,
    isSatisfiesExpression,
    isStringLiteral,
    isTaggedTemplateExpression,
    isTemplateSpan,
    isTypeParameterDeclaration,
    isVariableDeclaration,
    isVariableDeclarationList,
    isYieldExpression,
    type Node,
    type SatisfiesExpression,
    type SourceFile
} from 'typescript7/ast';

import type { NativeCheckResult, RawDiagnostic } from './native-check.ts';

import { nodeStart, parseSource } from './ts-parser.ts';

/** The failures TypeScript 7 reports bare: 2739, 2740 and 2741 for missing members, 4104 for a readonly value. */
const MEMBER_LEVEL: ReadonlySet<number> = new Set([2739, 2740, 2741, 4104]);

/** What TypeScript adds to a failure whose value is a function or a class that was meant to be called. */
const MEANT_TO_CALL: ReadonlySet<number> = new Set([6212, 6213]);

/** A raw diagnostic with the code the gate reads it under. */
export interface Coded
{
    diagnostic: RawDiagnostic;
    code: number;
}

/** The node lists a check has walked, each copied once to an array: TypeScript 7's lists are linked. */
type Lists = Map<readonly Node[], readonly Node[]>;

/**
 * Visits, outermost first, the nodes whose span holds [start, end) until `stop` answers true. A list is in source order,
 * so only its first node that ends at or after the span can hold it.
 */
function descend(file: SourceFile, start: number, end: number, lists: Lists, stop: (node: Node) => boolean): void
{
    // A stack of its own: an operator chain of thousands of terms is that deep.
    const pending: Node[] = [file];
    while (pending.length > 0)
    {
        const node = pending.pop()!;
        if (node.pos > start || node.end < end)
        {
            continue;
        }
        if (stop(node))
        {
            return;
        }
        const children: Node[] = [];
        node.forEachChild((child) =>
        {
            children.push(child);
        }, (list) =>
        {
            const nodes = lists.get(list) ?? [...list];
            lists.set(list, nodes);
            let low = 0;
            let high = nodes.length;
            while (low < high)
            {
                const middle = (low + high) >> 1;
                if (nodes[middle]!.end < end)
                {
                    low = middle + 1;
                }
                else
                {
                    high = middle;
                }
            }
            if (low < nodes.length)
            {
                children.push(nodes[low]!);
            }
        });
        for (let i = children.length - 1; i >= 0; i--)
        {
            pending.push(children[i]!);
        }
    }
}

/** A node with the parentheses around it climbed. */
function outermost(node: Node): Node
{
    let current = node;
    while (current.parent !== undefined && isParenthesizedExpression(current.parent))
    {
        current = current.parent;
    }
    return current;
}

/** The outermost of the `satisfies` expressions a node is, or is the value of, one in another; null where there is none. */
function satisfiesOver(node: Node): SatisfiesExpression | null
{
    let found = isSatisfiesExpression(node) ? node : null;
    for (let holder = outermost(node).parent; holder !== undefined && isSatisfiesExpression(holder); holder = outermost(holder).parent)
    {
        found = holder;
    }
    return found;
}

/**
 * The relation a node stands in, as the type check classifies a failure there: 2345 for a call's argument (a tagged
 * template's template literal included, an `import()` call's options left out), 2344 for a type argument or a type
 * parameter's default, 2684 for an access's object, where only a call on it fails, 2850 for the initializer of a
 * `using` declaration, where its declared type fails only for a value that was meant to be called, 2418 for a computed
 * property name that is not a literal; null anywhere else.
 */
function relationOf(node: Node, diagnostic: RawDiagnostic): number | null
{
    const argument = outermost(node);
    const holder = argument.parent;
    // The options of an `import()` are related without an argument's code.
    const call = holder !== undefined && (isNewExpression(holder) || (isCallExpression(holder) && holder.expression.kind !== SyntaxKind.ImportKeyword));
    if (call && holder.arguments?.some((each) => each === argument) === true)
    {
        return 2345;
    }
    if (holder !== undefined && isTemplateSpan(holder) && holder.expression === argument && isTaggedTemplateExpression(holder.parent.parent))
    {
        return 2345;
    }
    const parent = node.parent;
    if (parent === undefined)
    {
        return null;
    }
    if (isTaggedTemplateExpression(parent) && parent.template === node)
    {
        return 2345;
    }
    if (('typeArguments' in parent && (parent.typeArguments as readonly Node[] | undefined)?.some((each) => each === node) === true)
        || (isTypeParameterDeclaration(parent) && parent.defaultType === node))
    {
        return 2344;
    }
    if (isVariableDeclaration(parent) && parent.initializer === node && parent.parent !== undefined && isVariableDeclarationList(parent.parent)
        && (parent.parent.flags & NodeFlags.BlockScoped) === NodeFlags.Using)
    {
        return diagnostic.related.some((code) => MEANT_TO_CALL.has(code)) ? null : 2850;
    }
    if (isComputedPropertyName(node) && isPropertyAssignment(parent) && parent.name === node
        && !isStringLiteral(node.expression) && !isNumericLiteral(node.expression) && !isNoSubstitutionTemplateLiteral(node.expression))
    {
        return 2418;
    }
    return (isPropertyAccessExpression(parent) || isElementAccessExpression(parent)) && parent.expression === node ? 2684 : null;
}

/**
 * Whether TypeScript reports a failure of a node over [start, end): a named class or function expression at its name, an
 * unnamed one at its first token, a `yield` at its keyword, a block-bodied arrow over its first line, any other whole.
 */
function reportedOver(node: Node, file: SourceFile, start: number, end: number): boolean
{
    const partly = isClassExpression(node) || isFunctionExpression(node);
    const place = partly && node.name !== undefined ? node.name : node;
    return nodeStart(place, file) === start && (place.end === end || (place === node && (partly || isArrowFunction(node) || isYieldExpression(node))));
}

/**
 * The relation a member-level failure of the projected module belongs to, or null where the failure's code is the
 * relation's own. At a `satisfies` keyword and at the value it follows it answers the outermost `satisfies` expression:
 * its own check, one inside it and one outside it all report there.
 */
function relationAt(file: SourceFile, diagnostic: RawDiagnostic, lists: Lists): number | SatisfiesExpression | null
{
    const start = diagnostic.start;
    const end = start + diagnostic.length;
    let relation: number | SatisfiesExpression | null = null;
    descend(file, start, end, lists, (node) =>
    {
        if (isSatisfiesExpression(node) && node.expression.end <= start && end <= nodeStart(node.type, file))
        {
            relation = satisfiesOver(node);
        }
        else if (reportedOver(node, file, start, end))
        {
            relation = satisfiesOver(node) ?? relationOf(node, diagnostic);
        }
        return relation !== null;
    });
    return relation;
}

/**
 * Whether an expression starts a statement. No check stands outside it then, and a parenthesis written before it would
 * join a line above that has no semicolon.
 */
function startsStatement(node: Node): boolean
{
    let current = node;
    while (!isExpressionStatement(current) && current.parent?.pos === node.pos)
    {
        current = current.parent;
    }
    return isExpressionStatement(current);
}

/**
 * Written around a `satisfies` expression, these keep the type it gives and its own checks where they are, while a check
 * outside it is reported at the comma expression or at the added keyword. The text ends in a type, as the expression does,
 * so that a next line starting with a parenthesis or a bracket is not joined to it.
 */
const APART = ['(0, ', ') satisfies unknown '] as const;

/**
 * Whether a failure on one of `asked` is a `satisfies` check's: whether it is still reported there once each expression
 * is {@link APART} from what it is given to. A text with more syntax errors than the module's own `errors` tells
 * nothing, and each failure is taken as one, which fails the check.
 */
function ownFailures(file: SourceFile, projected: string, asked: readonly SatisfiesExpression[], errors: number, asIf: (text: string) => NativeCheckResult): (diagnostic: RawDiagnostic) => boolean
{
    const edits = asked.flatMap((node) => [{ at: nodeStart(node, file), text: APART[0] }, { at: node.end, text: APART[1] }]).sort((a, b) => a.at - b.at);
    const { syntactic, semantic } = asIf(edits.map(({ at, text }, i) => projected.slice(edits[i - 1]?.at ?? 0, at) + text).join('') + projected.slice(edits.at(-1)!.at));
    if (syntactic.length > errors)
    {
        return () => true;
    }
    const key = (start: number, { code, messageText }: RawDiagnostic): string => `${ start } ${ code } ${ messageText }`;
    const found = new Set(semantic.map((diagnostic) => key(diagnostic.start, diagnostic)));
    return (diagnostic) => found.has(key(edits.reduce((start, { at, text }) => (at <= diagnostic.start ? start + text.length : start), diagnostic.start), diagnostic));
}

/**
 * The gate's code for each semantic diagnostic of a check of a projected module, in TypeScript's order. `enforced` holds
 * the codes the gate reports. `asIf` checks the module again under another text.
 */
export function relate({ syntactic, semantic }: NativeCheckResult, projected: string, enforced: ReadonlySet<number>, asIf: (text: string) => NativeCheckResult): Coded[]
{
    // The projected module, parsed once at the first diagnostic that needs it.
    let file: SourceFile | undefined;
    const lists: Lists = new Map();
    const asked: { coded: Coded; node: SatisfiesExpression; outer: number }[] = [];
    const all = semantic.map((diagnostic): Coded =>
    {
        if (!MEMBER_LEVEL.has(diagnostic.code))
        {
            return { diagnostic, code: diagnostic.code };
        }
        file ??= parseSource(projected, ScriptKind.TS);
        const relation = relationAt(file, diagnostic, lists);
        if (relation === null || typeof relation === 'number')
        {
            return { diagnostic, code: relation ?? diagnostic.code };
        }
        const coded: Coded = { diagnostic, code: 1360 };
        const outer = relationOf(relation, diagnostic) ?? diagnostic.code;
        // Where the gate reports the outer check's code too, both are read the same.
        if (!enforced.has(outer) && !startsStatement(relation))
        {
            asked.push({ coded, node: relation, outer });
        }
        return coded;
    });
    if (file !== undefined && asked.length > 0)
    {
        const isOwn = ownFailures(file, projected, [...new Set(asked.map(({ node }) => node))], syntactic.length, asIf);
        for (const { coded, outer } of asked)
        {
            coded.code = isOwn(coded.diagnostic) ? 1360 : outer;
        }
    }
    return all;
}
