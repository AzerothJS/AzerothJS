// @vitest-environment node
//
// Static rules over packages/compiler/src for the move to TypeScript 7. Each rule has a planted violation, so a rule that
// finds nothing in src cannot be passing because it finds nothing at all.
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as ts from 'typescript7/ast';
import { parseSource } from '../src/ts-parser.ts';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .map((file) => ({ file: file.split(path.sep).join('/'), text: readFileSync(path.join(SRC, file), 'utf8') }));

// Still on TypeScript 6: the type-check modules until phases 3 and 4, and the native-checker loader until phase 5.
const TYPESCRIPT_6: ReadonlySet<string> = new Set([
    'typecheck-ts.ts',
    'check/checker.ts',
    'check/document-diagnostics.ts',
    'check/native-project.ts',
    'check/ts-project.ts',
    'native-ts.ts'
]);

// The modules that read code slices; TypeScript 7.1 finds node starts and texts differently from TypeScript 6.
const SLICE_READERS: ReadonlySet<string> = new Set([
    'ts-slice.ts', 'analyze.ts', 'walk.ts', 'diagnostics.ts', 'rewrite.ts', 'lower-reactive.ts', 'optimize.ts', 'handler.ts',
    'markup-util.ts', 'prop-aliases.ts', 'prop-default-write.ts', 'operator-declaration-tails.ts', 'resolve.ts', 'codegen.ts',
    'project.ts'
]);

// Every node method and function that reads 7.1's swapped whitespace tables; getFirstToken is allowed (its token is
// right, and its text is taken through nodeText).
const NODE_TEXT_METHODS: ReadonlySet<string> = new Set([
    'getStart', 'getText', 'getWidth', 'getLeadingTriviaWidth', 'getFullText', 'getChildren', 'getChildAt', 'getChildCount', 'getLastToken'
]);
const TRIVIA_FUNCTIONS: ReadonlySet<string> = new Set([
    'couldStartTrivia', 'getTokenPosOfNode', 'isLineBreak', 'isWhiteSpaceLike', 'isWhiteSpaceSingleLine', 'skipTrivia', 'createScanner',
    'getLeadingCommentRanges', 'getTrailingCommentRanges', 'forEachLeadingCommentRange', 'forEachTrailingCommentRange',
    'reduceEachLeadingCommentRange', 'reduceEachTrailingCommentRange', 'getShebang'
]);
const KIND_FIELDS: ReadonlySet<string> = new Set(['kind', 'operator', 'token', 'keywordToken', 'phaseModifier']);
const COMPARISONS: ReadonlySet<ts.SyntaxKind> = new Set([
    ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken,
    ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken,
    ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken
]);
const BIT_OPERATORS: ReadonlySet<ts.SyntaxKind> = new Set([
    ts.SyntaxKind.AmpersandToken, ts.SyntaxKind.BarToken, ts.SyntaxKind.CaretToken, ts.SyntaxKind.AmpersandEqualsToken,
    ts.SyntaxKind.BarEqualsToken, ts.SyntaxKind.CaretEqualsToken
]);

const isTypeScriptModule = (specifier: string): boolean => specifier === 'typescript' || specifier.startsWith('typescript/');

const walk = (text: string, visit: (node: ts.Node, file: ts.SourceFile) => void): void =>
{
    const file = parseSource(text, ts.ScriptKind.TS);
    const each = (node: ts.Node): void =>
    {
        visit(node, file);
        node.forEachChild(each);
    };
    file.forEachChild(each);
};

const unwrap = (node: ts.Node): ts.Node => (ts.isParenthesizedExpression(node) ? unwrap(node.expression) : node);

/** A number written out: a literal, or literals joined by operators. */
const isNumberConstant = (node: ts.Node): boolean =>
{
    const inner = unwrap(node);
    if (ts.isNumericLiteral(inner))
    {
        return true;
    }
    if (ts.isPrefixUnaryExpression(inner))
    {
        return isNumberConstant(inner.operand);
    }
    return ts.isBinaryExpression(inner) && isNumberConstant(inner.left) && isNumberConstant(inner.right);
};

const fieldOf = (node: ts.Node): string | undefined =>
{
    const inner = unwrap(node);
    return ts.isPropertyAccessExpression(inner) && ts.isIdentifier(inner.name) ? inner.name.text : undefined;
};

/** S1: string literals naming TypeScript 6 (import and export specifiers, import(), require(), a list of specifiers). */
const typescriptModules = (text: string): string[] =>
{
    const found: string[] = [];
    walk(text, (node) =>
    {
        if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && isTypeScriptModule(node.text))
        {
            found.push(node.text);
        }
    });
    return found;
};

/** S3: a kind, operator or token compared with a number, or flags tested against one. */
const numberedKinds = (text: string): string[] =>
{
    const found: string[] = [];
    walk(text, (node, file) =>
    {
        if (ts.isBinaryExpression(node))
        {
            const operator = node.operatorToken.kind;
            const fields = [fieldOf(node.left), fieldOf(node.right)];
            const numbered = isNumberConstant(node.left) || isNumberConstant(node.right);
            if (numbered && COMPARISONS.has(operator) && fields.some((field) => field !== undefined && KIND_FIELDS.has(field)))
            {
                found.push(text.slice(node.getStart(file), node.end));
            }
            if (numbered && BIT_OPERATORS.has(operator) && fields.includes('flags'))
            {
                found.push(text.slice(node.getStart(file), node.end));
            }
        }
        if (ts.isSwitchStatement(node) && KIND_FIELDS.has(fieldOf(node.expression) ?? ''))
        {
            for (const clause of node.caseBlock.clauses)
            {
                if (ts.isCaseClause(clause) && isNumberConstant(clause.expression))
                {
                    found.push(`case ${ text.slice(clause.expression.getStart(file), clause.expression.end) }`);
                }
            }
        }
    });
    return found;
};

/** S2: a read of TypeScript 6's internal parse diagnostics. */
const readsParseDiagnostics = (text: string): boolean => text.includes('parseDiagnostics');

/** S5: a parse of a slice as anything but TypeScript, or a read of JSDoc, which nodeStart's rules leave out. */
const outsideTypeScript = (text: string): string[] =>
{
    const found: string[] = [];
    walk(text, (node, file) =>
    {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'parseSource')
        {
            const kind = node.arguments[1];
            if (kind === undefined || !ts.isPropertyAccessExpression(kind) || !ts.isIdentifier(kind.name) || kind.name.text !== 'TS')
            {
                found.push(text.slice(node.getStart(file), node.end));
            }
        }
        if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name) && node.name.text === 'jsDoc')
        {
            found.push('.jsDoc');
        }
        if (ts.isIdentifier(node) && /^get(All)?JSDoc/.test(node.text))
        {
            found.push(node.text);
        }
    });
    return found;
};

/** S4: node start and text methods other than getFirstToken, and TypeScript's own trivia functions. */
const nativeTrivia = (text: string): string[] =>
{
    const found: string[] = [];
    const namespaces = new Set<string>();
    walk(text, (node) =>
    {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && /^typescript7?(\/|$)/.test(node.moduleSpecifier.text))
        {
            const bindings = node.importClause?.namedBindings;
            if (bindings !== undefined && ts.isNamespaceImport(bindings))
            {
                namespaces.add(bindings.name.text);
            }
            if (bindings !== undefined && ts.isNamedImports(bindings))
            {
                for (const element of bindings.elements)
                {
                    const name = (element.propertyName ?? element.name).text;
                    if (TRIVIA_FUNCTIONS.has(name))
                    {
                        found.push(`import ${ name }`);
                    }
                }
            }
        }
    });
    walk(text, (node) =>
    {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.name)
            && NODE_TEXT_METHODS.has(node.expression.name.text))
        {
            found.push(`.${ node.expression.name.text }(`);
        }
        if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && namespaces.has(node.expression.text)
            && ts.isIdentifier(node.name) && TRIVIA_FUNCTIONS.has(node.name.text))
        {
            found.push(`${ node.expression.text }.${ node.name.text }`);
        }
    });
    return found;
};

describe('the TypeScript 7 boundary in packages/compiler/src', () =>
{
    it('reads every module it means to', () =>
    {
        const files = new Set(sources.map(({ file }) => file));
        for (const file of [...TYPESCRIPT_6, ...SLICE_READERS])
        {
            expect(files.has(file), file).toBe(true);
        }
    });

    it('S1: names TypeScript 6 only in the modules phases 3 to 5 move', () =>
    {
        const naming = sources.filter(({ text }) => typescriptModules(text).length > 0).map(({ file }) => file);
        expect(naming.filter((file) => !TYPESCRIPT_6.has(file))).toEqual([]);
        expect(typescriptModules("import a from 'typescript'; const b = require('typescript/lib/x'); const c = ['typescript7', 'typescriptx'];"))
            .toEqual(['typescript', 'typescript/lib/x']);
    });

    it('S2: never reads parseDiagnostics, which no TypeScript 7 tree has', () =>
    {
        expect(sources.filter(({ text }) => readsParseDiagnostics(text)).map(({ file }) => file)).toEqual([]);
        expect(readsParseDiagnostics('const n = (file as any).parseDiagnostics.length;')).toBe(true);
    });

    it('S3: compares kinds, operators and tokens with named members only, and tests flags with named members only', () =>
    {
        const numbered = sources.flatMap(({ file, text }) => numberedKinds(text).map((found) => `${ file }: ${ found }`));
        expect(numbered).toEqual([]);
        expect(numberedKinds('if (n.kind === 80 || 1 << 3 > n.operator || (n.flags & (1 << 15)) !== 0) {} switch (t.token) { case 1: case ts.SyntaxKind.Bar: }'))
            .toEqual(['n.kind === 80', '1 << 3 > n.operator', 'n.flags & (1 << 15)', 'case 1']);
        expect(numberedKinds('if (n.kind === ts.SyntaxKind.Identifier && (n.flags & ts.NodeFlags.Let) !== 0 && n.end === 3) {}')).toEqual([]);
    });

    it('S4: finds node starts and texts in the slice readers only through nodeStart and nodeText', () =>
    {
        const native = sources.filter(({ file }) => SLICE_READERS.has(file))
            .flatMap(({ file, text }) => nativeTrivia(text).map((found) => `${ file }: ${ found }`));
        expect(native).toEqual([]);
        expect(nativeTrivia("import * as ts from 'typescript7/ast'; import { skipTrivia as skip } from 'typescript7/ast'; import { skipTrivia } from './parser.ts'; "
            + 'n.getStart(f); n.getText(); n.getFirstToken(f); ts.isWhiteSpaceLike(c); skipTrivia(t, 0);'))
            .toEqual(['import skipTrivia', '.getStart(', '.getText(', 'ts.isWhiteSpaceLike']);
        expect(nativeTrivia("import * as ts from 'typescript7/ast'; n.getChildren(); ts.getTrailingCommentRanges(t, 0); ts.createScanner(99, false);"))
            .toEqual(['.getChildren(', 'ts.getTrailingCommentRanges', 'ts.createScanner']);
    });

    it('S5: parses the slice readers\' code only as TypeScript and never reads JSDoc', () =>
    {
        const outside = sources.filter(({ file }) => SLICE_READERS.has(file))
            .flatMap(({ file, text }) => outsideTypeScript(text).map((found) => `${ file }: ${ found }`));
        expect(outside).toEqual([]);
        expect(outsideTypeScript('parseSource(t, ScriptKind.TSX); parseSource(t, kind); parseSource(t, ts.ScriptKind.TS); n.jsDoc; ts.getJSDocTags(n); ts.getAllJSDocTags(n, f);'))
            .toEqual(['parseSource(t, ScriptKind.TSX)', 'parseSource(t, kind)', '.jsDoc', 'getJSDocTags', 'getAllJSDocTags']);
    });
});
