// @vitest-environment node
//
// Static rules over packages/compiler/src for the move to TypeScript 7. Each rule has a planted violation, so a rule that
// finds nothing in src cannot be passing because it finds nothing at all. The rules read the source text: a load they
// cannot see, such as a module name or a loader passed through a function, is left to typecheck-load-graph.spec.ts,
// which records what the process loads.
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as ts from 'typescript7/ast';
import { nodeStart, parseSource } from '../src/ts-parser.ts';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .map((file) => ({ file: file.split(path.sep).join('/'), text: readFileSync(path.join(SRC, file), 'utf8') }));

// Still on TypeScript 6: azeroth-tsc's modules until phase 4, and the native-checker loader until phase 5.
const TYPESCRIPT_6: ReadonlySet<string> = new Set([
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
    'project.ts', 'typecheck-relations.ts'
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

/** S6: the modules a runtime import of `entry` loads, following relative imports and exports that are not type-only. */
const loadedFrom = (entry: string, textOf: (file: string) => string | undefined): string[] =>
{
    const loaded = new Set<string>();
    const pending = [entry];
    for (let file = pending.pop(); file !== undefined; file = pending.pop())
    {
        const text = textOf(file);
        if (loaded.has(file) || text === undefined)
        {
            continue;
        }
        loaded.add(file);
        for (const statement of parseSource(text, ts.ScriptKind.TS).statements)
        {
            const specifier = (ts.isImportDeclaration(statement) && statement.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword)
                || (ts.isExportDeclaration(statement) && !statement.isTypeOnly)
                ? statement.moduleSpecifier
                : undefined;
            if (specifier !== undefined && ts.isStringLiteral(specifier) && specifier.text.startsWith('.'))
            {
                pending.push(path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier.text)));
            }
        }
        for (const specifier of dynamicLoads(text).literal.filter((name) => name.startsWith('.')))
        {
            pending.push(path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier)));
        }
    }
    return [...loaded];
};

/**
 * S6 and S8: what a module loads at run time by `import()` or a `require`, called itself, through its `call` or `apply`, or
 * by `Reflect.apply`: literal names, and how many are computed. A require is `require` or what a `createRequire` call
 * returns, however `createRequire` is reached, and every name or property either is kept under, by a declaration, an
 * assignment, an import or an object literal.
 */
function dynamicLoads(text: string): { literal: string[]; computed: number }
{
    const file = parseSource(text, ts.ScriptKind.TS);
    const makers = new Set(['createRequire']);
    const requires = new Set(['require']);
    const named = (node: ts.Node): string | undefined =>
    {
        const inner = unwrap(node);
        return ts.isIdentifier(inner) ? inner.text : ts.isPropertyAccessExpression(inner) ? inner.name.text : undefined;
    };
    const isRequire = (node: ts.Node): boolean =>
    {
        const inner = unwrap(node);
        return ts.isCallExpression(inner) ? makers.has(named(inner.expression) ?? '') : requires.has(named(inner) ?? '');
    };
    const keep = (target: ts.Node, value: ts.Node): void =>
    {
        const name = named(target);
        if (name !== undefined && isRequire(value))
        {
            requires.add(name);
        }
        if (name !== undefined && !ts.isCallExpression(unwrap(value)) && makers.has(named(value) ?? ''))
        {
            makers.add(name);
        }
    };
    // Until no name is added: a name can be kept before what it holds is known to be a require.
    for (let size = 0; size !== makers.size + requires.size;)
    {
        size = makers.size + requires.size;
        walk(text, (node) =>
        {
            // A hole in an array pattern is a binding element with no name.
            if ((ts.isImportSpecifier(node) || ts.isBindingElement(node)) && node.name !== undefined && ts.isIdentifier(node.name) && named(node.propertyName ?? node.name) === 'createRequire')
            {
                makers.add(node.name.text);
            }
            if (ts.isVariableDeclaration(node) && node.initializer !== undefined)
            {
                keep(node.name, node.initializer);
            }
            if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken)
            {
                keep(node.left, node.right);
            }
            if (ts.isPropertyAssignment(node))
            {
                keep(node.name, node.initializer);
            }
        });
    }
    // The name an argument list passes first: the first element of a literal array, else the whole computed value.
    const firstOf = (list: ts.Node | undefined): ts.Node | undefined => (list !== undefined && ts.isArrayLiteralExpression(unwrap(list)) ? (unwrap(list) as ts.ArrayLiteralExpression).elements[0] : list);
    // The name a call loads, or null when it loads nothing.
    const loads = (call: ts.CallExpression): ts.Node | undefined | null =>
    {
        const callee = unwrap(call.expression);
        if (call.expression.kind === ts.SyntaxKind.ImportKeyword || isRequire(call.expression))
        {
            return call.arguments[0];
        }
        if (ts.isPropertyAccessExpression(callee) && isRequire(callee.expression))
        {
            return callee.name.text === 'call' ? call.arguments[1] : callee.name.text === 'apply' ? firstOf(call.arguments[1]) : null;
        }
        const reflected = ts.isPropertyAccessExpression(callee) && callee.name.text === 'apply' && named(callee.expression) === 'Reflect';
        return reflected && call.arguments[0] !== undefined && isRequire(call.arguments[0]) ? firstOf(call.arguments[2]) : null;
    };
    const found = { literal: [] as string[], computed: 0 };
    const visit = (node: ts.Node): void =>
    {
        const name = ts.isCallExpression(node) ? loads(node) : null;
        if (name !== null && name !== undefined)
        {
            if (ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name))
            {
                found.literal.push(name.text);
            }
            else
            {
                found.computed++;
            }
        }
        node.forEachChild(visit);
    };
    file.forEachChild(visit);
    return found;
}

// S7: names of the TypeScript 7.0 path, and the modules that keep it until phases 4 and 5.
const SEVEN_ZERO = /\btsc7\b|AZEROTH_NATIVE_TS|native-ts\b/;
const SEVEN_ZERO_PATH: ReadonlySet<string> = new Set(['native-ts.ts', 'check/native-project.ts']);

/**
 * S9: the members of the check server's filesystem callbacks that neither are a sentinel nor answer through the module's
 * own `function guard`. An `fs:` that holds no object literal, or names one that is not a const or is assigned again,
 * is reported by its text.
 */
function unguarded(text: string): { checked: number; unguarded: string[] }
{
    const file = parseSource(text, ts.ScriptKind.TS);
    const ownGuard = file.statements.some((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === 'guard');
    const constants = new Map<string, ts.Node>();
    const assigned = new Set<string>();
    walk(text, (node) =>
    {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined && (node.parent.flags & ts.NodeFlags.Const) !== 0)
        {
            constants.set(node.name.text, node.initializer);
        }
        if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left))
        {
            assigned.add(node.left.text);
        }
    });
    const found = { checked: 0, unguarded: [] as string[] };
    walk(text, (node) =>
    {
        if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'fs')
        {
            const value = unwrap(node.initializer);
            const held = ts.isIdentifier(value) && !assigned.has(value.text) ? constants.get(value.text) : value;
            if (held === undefined || !ts.isObjectLiteralExpression(held))
            {
                found.unguarded.push(text.slice(nodeStart(value, file), value.end));
                return;
            }
            for (const member of held.properties)
            {
                found.checked++;
                const callback = ts.isPropertyAssignment(member) ? member.initializer : undefined;
                const sentinel = callback !== undefined && ts.isPropertyAccessExpression(callback) && ts.isIdentifier(callback.expression) && callback.expression.text === 'serverFS';
                const guarded = ownGuard && callback !== undefined && ts.isArrowFunction(callback) && ts.isCallExpression(callback.body) && ts.isIdentifier(callback.body.expression) && callback.body.expression.text === 'guard';
                if (!sentinel && !guarded)
                {
                    found.unguarded.push(ts.isPropertyAssignment(member) && ts.isIdentifier(member.name) ? member.name.text : '?');
                }
            }
        }
    });
    return found;
}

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

    it('S1: names TypeScript 6 only in the modules phases 4 and 5 move', () =>
    {
        const naming = sources.filter(({ text }) => typescriptModules(text).length > 0).map(({ file }) => file);
        expect(naming.filter((file) => !TYPESCRIPT_6.has(file))).toEqual([]);
        // An entry that names TypeScript 6 no longer is a phase already done; the list says so.
        expect([...TYPESCRIPT_6].filter((file) => !naming.includes(file))).toEqual([]);
        expect(typescriptModules("import a from 'typescript'; const b = require('typescript/lib/x'); const c = ['typescript7', 'typescriptx'];"))
            .toEqual(['typescript', 'typescript/lib/x']);
    });

    it('S6: loads no TypeScript 6 module and not the TypeScript 7.0 loader from the main entry', () =>
    {
        const texts = new Map(sources.map(({ file, text }) => [file, text]));
        const loaded = loadedFrom('index.ts', (file) => texts.get(file));
        expect(loaded).toContain('typecheck-ts.ts');
        expect(loaded).toContain('native-check.ts');
        expect(loaded.filter((file) => TYPESCRIPT_6.has(file))).toEqual([]);
        const planted = new Map([
            ['index.ts', "export { check } from './a.ts'; export type { T } from './check/checker.ts';"],
            ['a.ts', "import type { N } from './check/ts-project.ts'; import { loadNativeTs } from './native-ts.ts';"],
            ['native-ts.ts', ''],
            ['check/checker.ts', ''],
            ['check/ts-project.ts', '']
        ]);
        // Type-only imports load nothing; a runtime import of a listed module is found.
        expect(loadedFrom('index.ts', (file) => planted.get(file)).filter((file) => TYPESCRIPT_6.has(file))).toEqual(['native-ts.ts']);
        const late = new Map([['index.ts', "export function later() { return import('./check/checker.ts'); }"], ['check/checker.ts', '']]);
        expect(loadedFrom('index.ts', (file) => late.get(file))).toEqual(['index.ts', 'check/checker.ts']);
    });

    it('S7: names the TypeScript 7.0 path only in the modules phases 4 and 5 move', () =>
    {
        const naming = sources.filter(({ text }) => SEVEN_ZERO.test(text)).map(({ file }) => file);
        expect(naming.filter((file) => !SEVEN_ZERO_PATH.has(file))).toEqual([]);
        expect([...SEVEN_ZERO_PATH].filter((file) => !naming.includes(file))).toEqual([]);
        expect(['tsc7/sync', 'process.env.AZEROTH_NATIVE_TS', "import './native-ts.ts'", 'native-check'].map((text) => SEVEN_ZERO.test(text))).toEqual([true, true, true, false]);
    });

    it('S8: loads a module by a computed name only in the TypeScript 7.0 loader', () =>
    {
        const computing = sources.filter(({ text }) => dynamicLoads(text).computed > 0).map(({ file }) => file);
        expect(computing).toEqual(['native-ts.ts']);
        expect(dynamicLoads("const a = await import('vite'); const b = await import(name); const c = createRequire(u)('x'); const d = require(n);"))
            .toEqual({ literal: ['vite', 'x'], computed: 2 });
        expect(dynamicLoads("const load = createRequire(import.meta.url); const kept = require; load(name); kept('y');")).toEqual({ literal: ['y'], computed: 1 });
        // Each require below loads a computed name.
        for (const planted of [
            "const nodeModule = await import('node:module'); nodeModule.createRequire(import.meta.url)(name);",
            "process.getBuiltinModule('module').createRequire(import.meta.url)(name);",
            "import { createRequire as make } from 'node:module'; make(import.meta.url)(name);",
            "const { createRequire: make } = nodeModule; make(import.meta.url)(name);",
            "const make = nodeModule.createRequire; make(import.meta.url)(name);",
            "const load = createRequire(import.meta.url); const again = load; again(name);",
            "let load; load = createRequire(import.meta.url); load(name);",
            "const box = { load: createRequire(import.meta.url) }; box.load(name);",
            "(createRequire(import.meta.url))(name);",
            "createRequire(import.meta.url).call(null, ['type', 'script'].join(''));",
            'createRequire(import.meta.url).apply(null, [name]);',
            'const load = createRequire(import.meta.url); load.apply(null, args);',
            'Reflect.apply(createRequire(import.meta.url), null, [name]);'
        ])
        {
            expect(dynamicLoads(planted).computed, planted).toBe(1);
        }
        expect(dynamicLoads("require.call(null, 'x'); require.apply(null, ['y']); Reflect.apply(require, null, ['z']); other.call(null, name);"))
            .toEqual({ literal: ['x', 'y', 'z'], computed: 0 });
    });

    it('S9: answers every filesystem callback of the type-check server through guard() or a sentinel', () =>
    {
        const backend = sources.find(({ file }) => file === 'native-check.ts');
        expect(backend).toBeDefined();
        // All eight callbacks the server can ask for.
        expect(unguarded(backend?.text ?? '')).toEqual({ checked: 8, unguarded: [] });
        const own = 'function guard(missing, answer) { return missing; }\n';
        expect(unguarded(`${ own }const slot = { options: { fs: { readFile: (f) => guard(undefined, () => f), realpath: (f) => read(f), stat: serverFS.useOS } } };`))
            .toEqual({ checked: 3, unguarded: ['realpath'] });
        expect(unguarded(`${ own }const callbacks = { readFile: (f) => read(f) };\nconst slot = { options: { fs: callbacks } };`)).toEqual({ checked: 1, unguarded: ['readFile'] });
        // A guard of any other kind, callbacks assigned again or made by a call: none is the module's own guard over a literal.
        expect(unguarded('const guard = (m, a) => a(session);\nconst slot = { options: { fs: { readFile: (f) => guard(undefined, () => f) } } };')).toEqual({ checked: 1, unguarded: ['readFile'] });
        expect(unguarded(`${ own }let callbacks = { readFile: (f) => guard(undefined, () => f) };\ncallbacks = { readFile: read };\nconst slot = { options: { fs: callbacks } };`)).toEqual({ checked: 0, unguarded: ['callbacks'] });
        expect(unguarded(`${ own }const slot = { options: { fs: make() } };`)).toEqual({ checked: 0, unguarded: ['make()'] });
        expect(unguarded(`${ own }const slot = { options: { fs: { readFile: (f) => guard(undefined, () => f) } } };`)).toEqual({ checked: 1, unguarded: [] });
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
