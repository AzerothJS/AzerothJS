/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * What the TypeScript 7 equivalence harness compares of a parsed tree, shared by ts-parse-equivalence.spec.ts and
 * record.mjs (which also passes TypeScript 6 trees): per node in forEachChild order its kind, pos, end and start
 * plus the fields the compiler reads that are not child nodes, then the first token of each statement.
 */
import { createHash } from 'node:crypto';

import type { Node, NodeFlags, SourceFile } from 'typescript7/ast';

const TEXT_KINDS = new Set(['Identifier', 'PrivateIdentifier', 'StringLiteral', 'NumericLiteral', 'BigIntLiteral', 'NoSubstitutionTemplateLiteral',
    'RegularExpressionLiteral', 'TemplateHead', 'TemplateMiddle', 'TemplateTail', 'JsxText']);
const TYPE_ONLY_KINDS = new Set(['ExportDeclaration', 'ExportSpecifier', 'ImportSpecifier', 'ImportEqualsDeclaration']);
const FLAGS = ['Let', 'Const', 'Using', 'AwaitUsing'] as const;

/** A kind's own name in TypeScript 7 vocabulary, not a First or Last range alias. */
export function kindNamer(kinds: object): (kind: number) => string
{
    const names = new Map<number, string>();
    for (const [name, value] of Object.entries(kinds))
    {
        if (typeof value === 'number' && (!names.has(value) || /^(First|Last)/.test(names.get(value) ?? '')))
        {
            names.set(value, name);
        }
    }
    return (kind) =>
    {
        const name = names.get(kind) ?? String(kind);
        return name === 'EndOfFileToken' ? 'EndOfFile' : name;
    };
}

/** The serialization of a parsed file. */
export function serializeTree(file: SourceFile, kindName: (kind: number) => string, nodeFlags: typeof NodeFlags): string
{
    const lines: string[] = [];
    const visit = (node: Node): void =>
    {
        const kind = kindName(node.kind);
        const fields = node as unknown as { text: string; operator: number; token: number; isTypeOnly: boolean; phaseModifier?: number };
        let line = `${ kind } ${ node.pos } ${ node.end } ${ node.getStart(file) }`;
        if (TEXT_KINDS.has(kind))
        {
            line += ` text=${ JSON.stringify(fields.text) }`;
        }
        if (kind === 'PrefixUnaryExpression' || kind === 'PostfixUnaryExpression')
        {
            line += ` operator=${ kindName(fields.operator) }`;
        }
        if (kind === 'HeritageClause')
        {
            line += ` token=${ kindName(fields.token) }`;
        }
        if (TYPE_ONLY_KINDS.has(kind))
        {
            line += ` typeOnly=${ fields.isTypeOnly }`;
        }
        if (kind === 'ImportClause')
        {
            line += ` phase=${ fields.phaseModifier === undefined ? 'none' : kindName(fields.phaseModifier) }`;
        }
        const flags = FLAGS.filter((flag) => (node.flags & nodeFlags[flag]) === nodeFlags[flag]);
        if (flags.length > 0)
        {
            line += ` flags=${ flags.join(',') }`;
        }
        lines.push(line);
        node.forEachChild(visit);
    };
    file.forEachChild(visit);
    for (const statement of file.statements)
    {
        const token = statement.getFirstToken(file);
        lines.push(`first ${ token === undefined ? 'none' : `${ kindName(token.kind) } ${ token.getStart(file) }` }`);
    }
    return lines.join('\n');
}

/** The 16-hex digest the fixtures store. */
export function treeHash(serialized: string): string
{
    return createHash('sha256').update(serialized).digest('hex').slice(0, 16);
}
