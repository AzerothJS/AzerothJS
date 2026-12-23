/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * Slice parsing for the semantic pass.
 *
 * The inner JS/TS of a component body is parsed by TypeScript, NOT a hand-written parser. This parses
 * ONE slice at a time (a declaration, an effect block, or a markup hole/attribute expression) rather
 * than projecting the whole body.
 *
 * The TypeScript parser ({@link parseSource}) builds no program and runs no type checker, and it never
 * throws on malformed input, returning a tree with error nodes instead. Each helper also returns
 * `mapPos`, which translates a position inside the parsed slice back to an offset in the original
 * source - a CONSTANT shift, because the slice is parsed verbatim or wrapped in a fixed-length prefix.
 *
 * @see {@link parseExpressionSlice}
 * @see {@link parseDeclarationSlice}
 * @internal Compiler analysis support; not part of the package's public API.
 */

import * as ts from 'typescript/ast';

import { hasParseError, literalText, nodeStart, nodeText, parseErrorPositions, parseSource } from './ts-parser.ts';

import type { StateDecl, DerivedDecl, DeferredDecl, ResourceDecl, StreamDecl, StoreDecl, SelectorDecl, FormDecl } from './ast.ts';
import type { Span } from './types.ts';

import { RUNTIME_FN, type FactoryKind } from './keyword-spec.ts';
import { createCodeWalker, maskMarkupOperands } from './parser.ts';
import { skipTrivia } from './scanner.ts';

/** A parsed slice plus the map from slice positions back to source offsets. */
export interface ParsedSlice
{
    /** The TypeScript AST of the slice (parser-only; may contain error nodes). */
    sourceFile: ts.SourceFile;

    /** Translates a position within the slice to an offset in the original source. */
    mapPos: (posInSlice: number) => number;
}

/** A parsed reactive declaration: the name and the TS nodes for its type/initializer. */
export interface ParsedDeclaration extends ParsedSlice
{
    /** The declared name, as TypeScript parsed it. */
    name: string;

    /** Original offset after the first name (including the form suffix), type or initializer, as raw TypeScript read it. */
    firstEnd: number;

    /** The type annotation node, when present (`state x: T = ...`). */
    type: ts.TypeNode | undefined;

    /** The initializer expression node, when present. */
    initializer: ts.Expression | undefined;

    /**
     * True when the slice parsed without recovery. False means every node here may be an
     * error-recovery artifact - an ABSENT initializer then does not mean "none written",
     * it means TypeScript could not see one.
     */
    clean: boolean;
}

/** Common parse options - latest syntax, parent pointers on (so `getText` works). */
function parse(text: string): ts.SourceFile
{
    return parseSource(text, ts.ScriptKind.TS);
}

/** The constant prefix that makes a value expression a parseable statement. */
const VALUE_PREFIX = 'let __v = ';

/**
 * What stands before a text whose own function is out of sight, and `}` after it: in this one `await` and `yield` are the
 * operators they may be there.
 */
export const IN_FUNCTION = 'async function* __f() {';

/**
 * Where a value expression ends, read by the TypeScript parser from `let __v = <code>;`. `end` is an
 * index into `code` - the end of the FIRST declarator's initializer, which excludes a terminator,
 * trailing trivia and any further declarator, and falls back to the whole text when the parse
 * recovered no initializer at all. `dirty` means the outer expression still needed recovery.
 *
 * @param code - A value expression, with no markup left in it
 * @param inFunction - Whether it is read as in {@link IN_FUNCTION}
 * @returns The initializer's end within `code` and whether the parse recorded a diagnostic
 * @internal
 *
 * @example
 * ```ts
 * parseValueEnd('(1) // note'); // { end: 3, dirty: false }
 * ```
 */
export function parseValueEnd(code: string, inFunction = false): { end: number; dirty: boolean }
{
    const raw = readValueEnd(code, inFunction);
    if (!raw.dirty || !code.includes('{'))
    {
        return raw;
    }

    // A nested framework declaration is not a TS statement. Recovery inside a function
    // can terminate the *outer* initializer halfway through its body. For the boundary
    // alone a balanced block, object or type literal can keep just its two braces.
    const emptied = emptyBraces(code, 1);
    return emptied === code ? raw : readValueEnd(emptied, inFunction);
}

/** What stands before the attributes of an import type, the one pair of braces TypeScript does not read empty. */
const BEFORE_ATTRIBUTES = /\bimport\s*\(\s*(?:'[^'\n]*'|"[^"\n]*")\s*,\s*$/;

/** The text with what each brace pair `level` deep holds as spaces, so every offset holds. */
function emptyBraces(code: string, level: number): string
{
    const walk = createCodeWalker(code, 0, code.length, true, true);
    const parts: string[] = [];
    let depth = 0;
    let open = 0;
    let from = 0;
    for (let i = 0; i < code.length;)
    {
        const token = walk(i);
        if (token.kind === 'open' && token.text === '{')
        {
            depth++;
            if (depth === level)
            {
                open = BEFORE_ATTRIBUTES.test(code.slice(from, i)) ? code.length : token.next;
            }
        }
        else if (token.kind === 'close' && token.text === '}' && depth > 0)
        {
            if (depth === level && i > open)
            {
                parts.push(code.slice(from, open), ' '.repeat(i - open));
                from = i;
            }
            depth--;
        }
        i = token.next;
    }
    return parts.join('') + code.slice(from);
}

function readValueEnd(code: string, inFunction: boolean): { end: number; dirty: boolean }
{
    const before = `${ inFunction ? IN_FUNCTION : '' }${ VALUE_PREFIX }`;
    const sourceFile = parse(`${ before }${ code };${ inFunction ? '}' : '' }`);
    const first = sourceFile.statements[0];
    const statement = first !== undefined && ts.isFunctionDeclaration(first) ? first.body?.statements[0] : first;
    const declaration = statement !== undefined && ts.isVariableStatement(statement)
        ? statement.declarationList.declarations[0]
        : undefined;
    const initializer = declaration?.initializer;
    return {
        end: initializer !== undefined ? initializer.getEnd() - before.length : code.length,
        dirty: hasParseError(sourceFile)
    };
}

/**
 * Parses a `.azeroth` expression slice (a markup hole or attribute value). The
 * code is wrapped in parentheses so a leading `{` is read as an object literal,
 * not a block.
 *
 * @param code - The raw expression source
 * @param codeStart - The offset of `code` in the original source
 * @param inFunction - Whether it is read as in {@link IN_FUNCTION}
 * @returns The parsed slice (`(code)`) plus its slice->source position mapper
 * @internal
 *
 * @example
 * ```ts
 * const { sourceFile, mapPos } = parseExpressionSlice('count + 1', 10);
 * sourceFile.text; // '(count + 1)'
 * mapPos(1);       // 10 - the 'c' of 'count' (slice index 1) maps back to source
 * ```
 */
export function parseExpressionSlice(code: string, codeStart: number, inFunction = false): ParsedSlice
{
    const before = `${ inFunction ? IN_FUNCTION : '' }(`;
    return {
        sourceFile: parse(`${ before }${ code })${ inFunction ? '}' : '' }`),
        // What stands before it shifts the code right in the slice.
        mapPos: (p: number): number => codeStart + p - before.length
    };
}

/** An expression of the source in parentheses of its own in a text for TypeScript: their range there, and where it starts in the source. */
export interface Written extends Span
{
    source: number;
}

/**
 * Where those of the expressions start in the source that TypeScript reads whole: the text parses, and each is all that
 * its parentheses hold. A comma between two expressions makes two of them, as in TSX.
 */
export function wholeExpressions(sourceFile: ts.SourceFile, written: readonly Written[]): number[]
{
    const whole: number[] = [];
    if (hasParseError(sourceFile))
    {
        return whole;
    }
    const byStart = new Map(written.map((each) => [each.start, each]));
    const pending: ts.Node[] = [sourceFile];
    while (pending.length > 0 && whole.length < written.length)
    {
        const node = pending.pop() as ts.Node;
        if (ts.isParenthesizedExpression(node))
        {
            const each = byStart.get(nodeStart(node, sourceFile));
            const list = ts.isBinaryExpression(node.expression) && node.expression.operatorToken.kind === ts.SyntaxKind.CommaToken;
            if (each?.end === node.end && !list)
            {
                whole.push(each.source);
            }
        }
        node.forEachChild((child) =>
        {
            pending.push(child);
        });
    }
    return whole;
}

/**
 * Parses a statement-list slice (an `effect` block's interior).
 *
 * @param code - The raw statements source (block interior)
 * @param codeStart - The offset of `code` in the original source
 * @returns The parsed slice plus its slice->source position mapper
 * @internal
 *
 * @example
 * ```ts
 * const { mapPos } = parseStatementsSlice('log(n);', 5);
 * mapPos(0); // 5 - the slice starts at the source offset
 * ```
 */
export function parseStatementsSlice(code: string, codeStart: number): ParsedSlice
{
    return {
        sourceFile: parse(code),
        mapPos: (p: number): number => codeStart + p
    };
}

/**
 * Parses a reactive declaration (`state`/`derived`) by substituting the keyword
 * with an equal-length JS keyword (`state`->`let  `, `derived`->`const  `) so all
 * inner offsets are preserved, then letting TypeScript split the name, type, and
 * initializer. Returns null if the projection did not parse as a variable
 * statement.
 *
 * @param source - The original `.azeroth` source
 * @param decl - The declaration node (its `start..end` spans `keyword ... ;`)
 * @returns The parsed declaration (name/type/initializer + mappers), or null if it didn't parse as a variable statement
 * @internal
 *
 * @example
 * ```ts
 * // For `derived d = n * 2;` at some offset, TypeScript yields:
 * //   name === 'd', initializer is the `n * 2` expression node
 * ```
 */
export function parseDeclarationSlice(
    source: string,
    decl: StateDecl | DerivedDecl | DeferredDecl | ResourceDecl | StreamDecl | StoreDecl | SelectorDecl | FormDecl
): ParsedDeclaration | null
{
    // The kind IS the keyword text (`state`/`derived`/`deferred`/`resource`/`stream`/`store`/`selector`).
    // Equal-length replacements (`let`/`const` padded to the keyword's length) keep every following offset
    // identical, so the parsed name/type/initializer positions map straight back to the source.
    const keyword = decl.kind;
    // The replacement only exists to recover the name/type/initializer SPANS, so `let` vs `const` is
    // irrelevant - but it MUST be the keyword's length to keep offsets aligned. `const` (5) does not fit
    // `form` (4), so `form` uses `let` (padded to 4) like `state`; every other keyword is >= 5 chars.
    const replacement = (decl.kind === 'state' || decl.kind === 'form' ? 'let' : 'const').padEnd(keyword.length);
    // Slice the value part only - a trailing `with { ... }` options clause is not valid TS here, so it
    // is excluded (valueEnd sits just before `with`, or equals `end` when there is no clause).
    const raw = source.slice(decl.start, decl.valueEnd);
    let text = replacement + raw.slice(keyword.length);

    // An array-form (`form NAME[] = ...`) carries an `[]` between the name and `=` that is not valid in a
    // variable declaration. Blank the two brackets with spaces (offset-preserving) so `NAME[]` parses as
    // `NAME  ` and the initializer's source positions still map straight back.
    let nameEnd = decl.nameEnd;
    if (decl.kind === 'form' && decl.isArray)
    {
        const open = skipTrivia(text, decl.nameEnd - decl.start);
        const close = skipTrivia(text, open + 1);
        text = `${ text.slice(0, open) } ${ text.slice(open + 1, close) } ${ text.slice(close + 1) }`;
        nameEnd = decl.start + close + 1;
    }

    const sourceFile = parse(text);
    const mapPos = (p: number): number => decl.start + p;

    const statement = sourceFile.statements[0];
    if (statement === undefined || !ts.isVariableStatement(statement))
    {
        return null;
    }
    const declaration = statement.declarationList.declarations[0];
    if (declaration === undefined)
    {
        return null;
    }

    return {
        sourceFile,
        mapPos,
        name: nodeText(declaration.name, sourceFile),
        firstEnd: declaration.initializer ? mapPos(declaration.initializer.end)
            : declaration.type ? mapPos(declaration.type.end) : nameEnd,
        type: declaration.type,
        initializer: declaration.initializer,
        clean: !hasParseError(sourceFile)
    };
}

/**
 * Where a declaration's first binding ends in the source: after its value, or after its type or name where it has
 * none. Raw TypeScript can end a value inside markup text or a nested framework declaration, or run through a later
 * comma, so a value it could not read is read again with the markup masked, as the emitter reads it.
 */
export function firstBindingEnd(source: string, decl: Parameters<typeof parseDeclarationSlice>[1], parsed: ParsedDeclaration): number
{
    if (parsed.clean || !parsed.initializer)
    {
        return parsed.firstEnd;
    }
    const start = parsed.mapPos(nodeStart(parsed.initializer, parsed.sourceFile));
    const raw = source.slice(start, decl.valueEnd);
    return raw.includes('<') || raw.includes('{') ? start + parseValueEnd(maskMarkupOperands(raw, true)).end : parsed.firstEnd;
}

/** The authored part of a declaration left over after the first binding or its options. */
export function declarationTail(source: string, decl: Parameters<typeof parseDeclarationSlice>[1], parsed: ParsedDeclaration): Span | null
{
    let start = skipTrivia(source, firstBindingEnd(source, decl, parsed));
    let end = decl.valueEnd;
    if (start >= end && decl.optionsEnd !== null)
    {
        start = skipTrivia(source, decl.optionsEnd);
        end = decl.end;
    }
    if (source[end - 1] === ';')
    {
        end--;
    }
    return start < end ? { start, end: start + source.slice(start, end).trimEnd().length } : null;
}

/**
 * The field-key set of a `form NAME = { ...initial } ...` declaration: the property names of its
 * `initial` object literal. These are the names that read as `NAME.field` (rewritten to
 * `NAME.values().field`) and write via `NAME.field = v` / `bind:value={NAME.field}`. Returns an empty
 * array when the initial is not a plain object literal (the form then has no field sugar - access stays
 * explicit via `NAME.values()`).
 *
 * @internal
 */
export function formFieldKeys(source: string, decl: FormDecl): { keys: string[]; open: boolean }
{
    const parsed = parseDeclarationSlice(source, decl);
    const init = parsed?.initializer;
    // `open` means the key set is NOT exhaustive: the initializer is not a plain object literal
    // (a const, a call), or it spreads another object, or a key is computed. createForm derives
    // the real fields at runtime via Object.keys, so a rule that treats the literal keys as the
    // whole set would reject fields that genuinely exist.
    if (init === undefined || !ts.isObjectLiteralExpression(init))
    {
        return { keys: [], open: true };
    }
    const keys: string[] = [];
    let open = false;
    for (const property of init.properties)
    {
        if (ts.isSpreadAssignment(property))
        {
            open = true;
            continue;
        }
        const name = property.name;
        if (ts.isIdentifier(name))
        {
            keys.push(name.text);
        }
        else if (ts.isStringLiteral(name) || ts.isNumericLiteral(name))
        {
            keys.push(literalText(name));
        }
        else
        {
            open = true;
        }
    }
    return { keys, open };
}

/** Positions relative to the opening brace of a resource or stream's `with` clause. */
interface FactoryOptionSpans
{
    source: Span | null;
    rest: Span[];
}

/** One property of a `with` clause, every span counted from the opening brace. */
interface ClauseOption
{
    span: Span;
    /** The name it gives, however it is written, and where; null for a spread or a computed name. */
    name: ({ text: string } & Span) | null;
    /** The value it gives, for a shorthand the name itself; null for a spread, a method, an accessor or a marked name. */
    value: Span | null;
}

/** Whether a property's name has a mark that TypeScript parses and then refuses: `source?`, `async source`, `source = 1`. */
function isMarked(property: ts.PropertyAssignment | ts.ShorthandPropertyAssignment): boolean
{
    return property.modifiers !== undefined || property.postfixToken !== undefined
        || (ts.isShorthandPropertyAssignment(property) && property.objectAssignmentInitializer !== undefined);
}

/**
 * The properties of a `with` clause and the place of its first syntax error, null where it has none, all counted from
 * the opening brace. A value may hold markup, which TypeScript is not shown, or a framework declaration, for which the
 * braces inside the clause are emptied.
 */
function parseClause(optionsText: string): { options: ClauseOption[]; error: number | null }
{
    const prefix = 'const __o = ';
    const masked = maskMarkupOperands(optionsText, true);
    const whole = parse(`${ prefix }${ masked };`);
    const sourceFile = hasParseError(whole) ? parse(`${ prefix }${ emptyBraces(masked, 2) };`) : whole;
    const stmt = sourceFile.statements[0];
    const init = stmt !== undefined && ts.isVariableStatement(stmt)
        ? stmt.declarationList.declarations[0]?.initializer
        : undefined;
    if (init === undefined || !ts.isObjectLiteralExpression(init))
    {
        return { options: [], error: 0 };
    }
    const span = (node: ts.Node): Span => ({ start: nodeStart(node, sourceFile) - prefix.length, end: node.getEnd() - prefix.length });
    const options = init.properties.map((property): ClauseOption =>
    {
        const name = ts.isSpreadAssignment(property) ? undefined : property.name;
        const text = name === undefined ? null : ts.isIdentifier(name) ? name.text : ts.isStringLiteral(name) ? literalText(name, sourceFile) : null;
        const assigned = ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property);
        return {
            span: span(property),
            name: name === undefined || text === null ? null : { text, ...span(name) },
            value: !assigned || isMarked(property) ? null : span(ts.isPropertyAssignment(property) ? property.initializer : property.name)
        };
    });
    const error = hasParseError(sourceFile) ? (parseErrorPositions(sourceFile)[0] ?? prefix.length) - prefix.length : null;
    // An error at the end of the text is shown at the last character.
    return { options, error: error === null ? null : Math.min(error, optionsText.length - 1) };
}

/**
 * The names a `with` clause gives its options and the place of its first syntax error, null where it has none, all
 * counted from the opening brace. A clause with an error names nothing.
 */
export function optionNames(optionsText: string): { names: ({ text: string } & Span)[]; error: number | null }
{
    const { options, error } = parseClause(optionsText);
    return { names: error === null ? options.flatMap(({ name }) => (name === null ? [] : [name])) : [], error };
}

/** Splits off the source initializer, keeping the original ranges for diagnostics; null for a clause with a syntax error. */
function parseFactoryOptions(optionsText: string): FactoryOptionSpans | null
{
    const clause = parseClause(optionsText);
    if (clause.error !== null)
    {
        return null;
    }
    let source: Span | null = null;
    const rest: Span[] = [];
    for (const { name, value, span } of clause.options)
    {
        if (name?.text === 'source' && value !== null)
        {
            source = value;
        }
        else
        {
            rest.push(span);
        }
    }
    return { source, rest };
}

/**
 * True when a `store` initializer is ALREADY a function (an arrow or function expression), so it is passed
 * to `createStore` as-is; a bare object/value is wrapped in `() => (...)` instead. Shared by codegen and
 * the projection so both make the identical wrap decision.
 *
 * @param init - The parsed initializer node, or undefined when the declaration has none.
 * @returns True when `init` is a function the store factory can take directly.
 * @internal
 */
function isFactoryInitializer(init: ts.Node | undefined): boolean
{
    return init !== undefined && (ts.isArrowFunction(init) || ts.isFunctionExpression(init));
}

/**
 * The structural plan for emitting a factory keyword's `createX(...)` call - the ONE place that decides
 * argument shape, so codegen (runtime JS) and the projection (TS) build the identical call. It returns the
 * with-clause pieces as RAW text; each emitter renders the value itself and applies (codegen) or skips
 * (projection) the reactive rewrite on these pieces:
 *   - resource/stream: `fn([() => (source), ] value [, rest])` - `source` drives refetch, `rest` is the
 *     remaining options (`name`, and for a stream `parse`/`initial`);
 *   - selector: `fn(() => (value) [, opts])` - the value IS the source signal, the whole clause is options;
 *   - store: `fn(value [, opts])` when the value is already a factory function, else `fn(() => (value) [, opts])`;
 *     the clause is the trailing StoreOptions.
 *
 * @param kind - The factory keyword.
 * @param optsText - The `with { ... }` clause text (braces included), or null when absent.
 * @param initializer - The parsed value initializer node (used only for the store factory-vs-value check).
 * @returns The runtime fn name and the argument-shape decisions.
 * @internal
 */
export function factoryPlan(kind: FactoryKind, optsText: string | null, initializer: ts.Node | undefined): {
    fn: string; source: string | null; rest: string | null; opts: string | null; wrapValue: boolean; spans?: FactoryOptionSpans | null;
}
{
    const fn = RUNTIME_FN[kind];
    if (kind === 'resource' || kind === 'stream')
    {
        const spans = optsText !== null ? parseFactoryOptions(optsText) : null;
        let source: string | null = null;
        // Keep a malformed clause whole so the emitter still reports it.
        let rest = optsText;
        if (optsText !== null && spans !== null)
        {
            if (spans.source)
            {
                source = optsText.slice(spans.source.start, spans.source.end);
            }
            const properties = spans.rest.map(({ start, end }) => optsText.slice(start, end));
            rest = properties.length > 0 ? `{ ${ properties.join(', ') } }` : null;
        }
        return { fn, source, rest, spans, opts: null, wrapValue: false };
    }
    if (kind === 'selector')
    {
        return { fn, source: null, rest: null, opts: optsText, wrapValue: true };
    }
    // store: a bare object/value is wrapped in a factory arrow; an existing function is passed as-is.
    // The with-clause is the trailing StoreOptions (`with { name: 'auth' }`).
    return { fn, source: null, rest: null, opts: optsText, wrapValue: !isFactoryInitializer(initializer) };
}

/** The structural split of a component parameter, recovered by the TypeScript parser. */
export interface ComponentParam
{
    /**
     * Absolute span of the TYPE annotation (the type after `:`), or null when the parameter is untyped.
     * Both a named interface (`props: ButtonProps`) and an inline object type (`props: { a?: X }`) land
     * here identically - it is just the TypeScript type node's range.
     */
    typeSpan: { start: number; end: number } | null;

    /**
     * Absolute span of the object-binding PATTERN (braces included) when the parameter destructures
     * (`{ a, b = d }: T`), or null when the parameter is a plain identifier (`props: T`).
     */
    patternSpan: { start: number; end: number } | null;

    /**
     * The parameter's identifier when it is a plain name (`props`, `p`, `data`), so codegen can emit
     * the runtime signature with the AUTHOR'S name - a body reading `p.x` needs the parameter to be
     * `p`, not the hardcoded `props`. Null for a destructuring pattern (which lowers to `props.<name>`).
     */
    identName: string | null;
}

/** Wrapper around the parameter so its node offsets are a fixed shift from the source. */
const PARAM_WRAPPER_PREFIX = 'function __c(';

/**
 * Splits a component parameter into its TYPE annotation and (when it destructures) its binding PATTERN,
 * using the real TypeScript parser rather than any Azeroth-specific rules. The parameter is wrapped as
 * `function __c(<param>){}` and the first parameter's `name`/`type` nodes are read back; their offsets,
 * shifted by the (constant) wrapper prefix and `base`, are returned as ABSOLUTE source spans so callers
 * can `copy()` them with mapping. Every standard parameter form is handled uniformly: `props: T`,
 * `{ a, b = d }: T`, an inline object type in place of `T`, and an untyped or empty parameter (null spans).
 *
 * @param paramText - The verbatim parameter text (the trimmed interior of the signature's `( )`).
 * @param base - The absolute source offset of `paramText[0]`.
 * @returns The type span and, for a destructuring binding, the pattern span (both absolute, or null).
 * @internal
 */
export function parseComponentParam(paramText: string, base: number): ComponentParam
{
    if (paramText.trim() === '')
    {
        return { typeSpan: null, patternSpan: null, identName: null };
    }
    const sf = parse(`${ PARAM_WRAPPER_PREFIX }${ paramText }){}`);
    const stmt = sf.statements[0];
    const param = stmt !== undefined && ts.isFunctionDeclaration(stmt) ? stmt.parameters[0] : undefined;
    if (param === undefined)
    {
        return { typeSpan: null, patternSpan: null, identName: null };
    }
    const shift = base - PARAM_WRAPPER_PREFIX.length;
    const typeSpan = param.type !== undefined
        ? { start: nodeStart(param.type, sf) + shift, end: param.type.getEnd() + shift }
        : null;
    const isPattern = ts.isObjectBindingPattern(param.name);
    const patternSpan = isPattern
        ? { start: nodeStart(param.name, sf) + shift, end: param.name.getEnd() + shift }
        : null;
    const identName = ts.isIdentifier(param.name) ? param.name.text : null;
    return { typeSpan, patternSpan, identName };
}

/** Member access for a key: `.name` for an ASCII identifier, else `["..."]`. */
export function memberAccess(key: string): string
{
    return /^[A-Za-z_$][\w$]*$/.test(key) ? `.${ key }` : `[${ JSON.stringify(key) }]`;
}

/** What a props pattern takes apart in a way no getter can read: a rest element, a key that is computed or a bigint, a list. */
export interface UnreadProp extends Span
{
    kind: 'rest' | 'key' | 'list';
}

/**
 * Parses a `component Name({ ... }: P)` destructuring pattern into the reactive PROP ALIASES it
 * introduces: each local binding name maps to the expression a bare read of it lowers to - `props.<prop>`,
 * or `(props.<prop> ?? <default>)` for a defaulted binding. A rename `{ orig: local }` maps `local` ->
 * `props.orig`. Nested object patterns extend the enclosing read, including its fallback.
 * What introduces no alias is `unread`, counted from the start of the text: the name would be bound to nothing.
 *
 * @param patternText - The `{ ... }` object-binding-pattern text (braces included).
 * @returns A map of local binding name -> the replacement expression, and what is in no such binding.
 * @internal
 */
export function parsePropsPattern(patternText: string, receiver = 'props',
    defaultValue: (expr: ts.Expression, earlierBindings: number, offset: number) => string = expr => nodeText(expr)): { aliases: Map<string, string>; unread: UnreadProp[] }
{
    const aliases = new Map<string, string>();
    const unread: UnreadProp[] = [];
    const sf = parse(`const ${ patternText } = __props;`);
    const stmt = sf.statements[0];
    const decl = stmt !== undefined && ts.isVariableStatement(stmt)
        ? stmt.declarationList.declarations[0]
        : undefined;
    if (decl === undefined || !ts.isObjectBindingPattern(decl.name))
    {
        return { aliases, unread };
    }
    const skip = (kind: UnreadProp['kind'], node: ts.Node): void =>
    {
        unread.push({ kind, start: nodeStart(node, sf) - 'const '.length, end: node.getEnd() - 'const '.length });
    };

    // Walk the pattern, threading the accessor prefix so a NESTED binding (`{ pos: { x } }`) aliases
    // `x` to `props.pos.x`. Each level's key read still goes through the prop getter, so reads stay
    // fine-grained.
    const walk = (pattern: ts.ObjectBindingPattern, prefix: string): void =>
    {
        for (const element of pattern.elements)
        {
            if (element.dotDotDotToken !== undefined)
            {
                skip('rest', element);
                continue;
            }
            // An object pattern element always has a name; only an array hole has none.
            const name = element.name as ts.BindingName;
            let prop: string | null = null;
            if (element.propertyName !== undefined)
            {
                if (ts.isIdentifier(element.propertyName))
                {
                    prop = element.propertyName.text;
                }
                else if (ts.isStringLiteralLikeNode(element.propertyName) || ts.isNumericLiteral(element.propertyName))
                {
                    prop = literalText(element.propertyName);
                }
            }
            else if (ts.isIdentifier(name))
            {
                prop = name.text;
            }
            if (prop === null)
            {
                skip('key', element.propertyName ?? name);
                continue;
            }
            let read = prefix + memberAccess(prop);
            if (element.initializer !== undefined)
            {
                const expr = element.initializer;
                const fallback = defaultValue(expr, aliases.size, nodeStart(expr, sf) - 'const '.length);
                read = `(${ read } ?? (${ fallback }))`;
            }
            if (ts.isObjectBindingPattern(name))
            {
                walk(name, read); // nested: descend with the extended accessor
                continue;
            }
            if (!ts.isIdentifier(name))
            {
                skip('list', name);
                continue;
            }
            aliases.set(name.text, read);
        }
    };
    walk(decl.name, receiver);
    return { aliases, unread };
}
