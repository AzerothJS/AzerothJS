// @vitest-environment node
/**
 * A failure of the TypeScript parse server is not a fault in the text being compiled, so nothing in the compiler that
 * tolerates malformed source may hide it. Every catch clause starts with `rethrowParseServerError(<error>)`, imported
 * from ts-parser.ts, or is listed below with the reason it cannot hide one; so is a `finally` that returns, breaks or
 * continues past its own statements, and a promise rejection handler. A new one fails here until it is classified.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
    isArrowFunction,
    isBindingElement,
    isBreakStatement,
    isCallExpression,
    isCatchClause,
    isClassDeclaration,
    isContinueStatement,
    isDoStatement,
    isExpressionStatement,
    isForInStatement,
    isForOfStatement,
    isForStatement,
    isFunctionDeclaration,
    isFunctionExpression,
    isIdentifier,
    isImportDeclaration,
    isImportSpecifier,
    isMethodDeclaration,
    isNamedImports,
    isParameterDeclaration,
    isPropertyAccessExpression,
    isPropertyAssignment,
    isReturnStatement,
    isStringLiteral,
    isSwitchStatement,
    isTryStatement,
    isVariableDeclaration,
    isWhileStatement,
    ScriptKind,
    type Node,
    type SourceFile
} from 'typescript7/ast';

import { parseSource } from '../src/ts-parser.ts';

const HELPER = 'rethrowParseServerError';

/** `file > owner > first call in the try block`, and why that catch cannot hide a parse-server failure. */
const ALLOWED = new Map<string, string>([
    ['check/containment.ts > realPath > replace', 'resolves a path; never parses'],
    ['check/containment.ts > containedIn > replace', 'resolves the root; never parses'],
    ['check/native-project.ts > virtualRead > virtualContentOf', 'a filesystem callback: keeps a parse-server failure for diagnosticsFor, which throws it'],
    ['check/native-project.ts > createNativeLsBackend > virtualRead', 'starts the type-check server; the callbacks it defines run later'],
    ['check/native-project.ts > close > dispose', 'closes the type-check server'],
    ['check/ts-project.ts > #discoverWorkspace > readDirectory', 'reads a directory listing'],
    ['check/ts-project.ts > project > generateVirtualCode', 'rethrows everything but a CompileError'],
    ['check/tsc.ts > recheck > refreshWorkspace', 'reports every error and keeps watching'],
    ['check/tsc.ts > watchTsc > fsWatch', 'starts a file watcher'],
    ['codegen.ts > projectMarkup > emitMarkupExpr', 'rethrows everything but a CompileError'],
    ['diagnostics.ts > findAbsorbedMarkup > parseMarkup', 'rethrows everything but a CompileError'],
    ['lower.ts > renderClone > parseMarkup', 'rethrows everything but a CompileError'],
    ['markup-parser.ts > parseMarkup > parse', 'rethrows every error'],
    ['native-check.ts > guard > answer', 'a filesystem callback: keeps any error, a parse-server failure included, for the check, which throws it once the request returns'],
    ['native-check.ts > release > dispose', 'a failed release drops the type-check server it was sent to, and the check keeps its answer'],
    ['native-ts.ts > loadNativeTs > require', 'loads a module'],
    ['project.ts > generateVirtualCode > parseModule', 'rethrows everything but a CompileError'],
    ['project.ts > generateVirtualCode > emitCode', 'rethrows everything but a RangeError, which it reports'],
    ['typecheck-ts.ts > readDisk > readFileSync', 'reads a file'],
    ['ts-parser.ts > closeQuietly > close', 'closes a server that already failed'],
    ['ts-parser.ts > startServer > dispose', 'turns a start-up failure into the ParseServerError, or lets a RangeError through'],
    ['ts-parser.ts > serverRequest > send', 'turns a request failure of either server into the ParseServerError, or lets a RangeError through'],
    ['ts-parser.ts > release > dispose', 'a failed release keeps the complete tree and replaces the server'],
    ['vite.ts > compilerVersion > parse', 'reads a manifest'],
    ['vite.ts > collectFiles > readdirSync', 'reads a directory listing'],
    ['vite.ts > transform > check', 'rethrows everything but a CompileError'],
    ['vite.ts > buildEnd > check', 'reports every throw, a parse-server failure included, with the module it was checking, and fails the build unless it is already failing']
]);

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

function sources(dir: string): string[]
{
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? sources(path.join(dir, entry.name)) : /\.[cm]?[jt]sx?$/.test(entry.name) ? [path.join(dir, entry.name)] : []);
}

/** The name of the nearest enclosing named function, method or function-valued variable. */
function owner(node: Node): string
{
    for (let at: Node | undefined = node.parent; at !== undefined; at = at.parent)
    {
        if ((isFunctionDeclaration(at) || isMethodDeclaration(at)) && at.name !== undefined)
        {
            return at.name.getText();
        }
        if ((isArrowFunction(at) || isFunctionExpression(at)) && at.parent !== undefined
            && (isVariableDeclaration(at.parent) || isPropertyAssignment(at.parent)))
        {
            return at.parent.name.getText();
        }
    }
    return '(module)';
}

/** The callee of the first call in a block, which names what the catch guards. */
function firstCall(block: Node): string
{
    let found = '(none)';
    const visit = (node: Node): boolean =>
    {
        if (isCallExpression(node))
        {
            const callee = node.expression;
            found = isIdentifier(callee) ? callee.text : isPropertyAccessExpression(callee) ? callee.name.getText() : callee.getText();
            return true;
        }
        return node.forEachChild(visit) ?? false;
    };
    visit(block);
    return found;
}

/** A return, or a break or continue that leaves the finally block: either drops the error thrown through it. */
function escapesFrom(block: Node): boolean
{
    const visit = (node: Node, inLoop: boolean, inSwitch: boolean): boolean =>
    {
        if (isReturnStatement(node))
        {
            return true;
        }
        if (isBreakStatement(node))
        {
            return node.label !== undefined || !(inLoop || inSwitch);
        }
        if (isContinueStatement(node))
        {
            return node.label !== undefined || !inLoop;
        }
        if (isFunctionDeclaration(node) || isFunctionExpression(node) || isArrowFunction(node) || isMethodDeclaration(node) || isClassDeclaration(node))
        {
            return false;
        }
        const loop = inLoop || isForStatement(node) || isForInStatement(node) || isForOfStatement(node) || isWhileStatement(node) || isDoStatement(node);
        const branch = inSwitch || isSwitchStatement(node);
        return node.forEachChild((child) => visit(child, loop, branch) || undefined) ?? false;
    };
    return visit(block, false, false);
}

/** Whether the file imports the helper from ts-parser.ts under its own name. */
function importsHelper(file: SourceFile): boolean
{
    return file.statements.some((statement) => isImportDeclaration(statement) && isStringLiteral(statement.moduleSpecifier)
        && /^\.\.?\/(?:\.\.\/)*ts-parser\.ts$/.test(statement.moduleSpecifier.text)
        && statement.importClause?.namedBindings !== undefined && isNamedImports(statement.importClause.namedBindings)
        && statement.importClause.namedBindings.elements.some((element) => isImportSpecifier(element) && element.name.text === HELPER && element.propertyName === undefined));
}

describe('parse-server failures', () =>
{
    it('pass through everything in the compiler that catches, unless a reason is given', () =>
    {
        const unclassified: string[] = [];
        const shadowed: string[] = [];
        const listed = new Set<string>();
        for (const full of sources(SRC))
        {
            const relative = path.relative(SRC, full).split(path.sep).join('/');
            const file = parseSource(readFileSync(full, 'utf8'), /x$/.test(full) ? ScriptKind.TSX : ScriptKind.TS);
            const helperImported = importsHelper(file);
            const seen = new Map<string, number>();
            const classify = (base: string, rethrows: boolean): void =>
            {
                const count = (seen.get(base) ?? 0) + 1;
                seen.set(base, count);
                const key = count > 1 ? `${ base }#${ count }` : base;
                if (ALLOWED.has(key))
                {
                    listed.add(key);
                    expect(rethrows, `${ key } starts with the rethrow; remove it from the list`).toBe(false);
                }
                else if (!rethrows)
                {
                    unclassified.push(key);
                }
            };
            const visit = (node: Node): void =>
            {
                if (isCatchClause(node) && isTryStatement(node.parent))
                {
                    const binding = node.variableDeclaration?.name;
                    const first = node.block.statements[0];
                    const rethrows = helperImported && binding !== undefined && isIdentifier(binding) && first !== undefined
                        && isExpressionStatement(first) && isCallExpression(first.expression) && isIdentifier(first.expression.expression)
                        && first.expression.expression.text === HELPER && first.expression.arguments.length === 1
                        && first.expression.arguments[0]?.getText() === binding.text;
                    classify(`${ relative } > ${ owner(node) } > ${ firstCall(node.parent.tryBlock) }`, rethrows);
                }
                if (isTryStatement(node) && node.finallyBlock !== undefined && escapesFrom(node.finallyBlock))
                {
                    classify(`${ relative } > ${ owner(node) } > finally escapes`, false);
                }
                if (isCallExpression(node) && isPropertyAccessExpression(node.expression)
                    && (node.expression.name.getText() === 'catch' || (node.expression.name.getText() === 'then' && node.arguments.length > 1)))
                {
                    classify(`${ relative } > ${ owner(node) } > .${ node.expression.name.getText() } rejection`, false);
                }
                if (relative !== 'ts-parser.ts' && (isFunctionDeclaration(node) || isVariableDeclaration(node) || isParameterDeclaration(node) || isBindingElement(node))
                    && node.name !== undefined && isIdentifier(node.name) && node.name.text === HELPER)
                {
                    shadowed.push(`${ relative } declares its own ${ HELPER }`);
                }
                node.forEachChild(visit);
            };
            file.forEachChild(visit);
        }
        expect(shadowed).toEqual([]);
        expect(unclassified).toEqual([]);
        expect([...ALLOWED.keys()].filter((key) => !listed.has(key))).toEqual([]);
    });
});
