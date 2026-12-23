/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * First-class semantic diagnostics for `component` syntax: the mistakes the TYPE system cannot see - they fall out of the reactive analysis and the
 * markup AST:
 *   - azeroth/constant-derived     - a `derived` with no reactive dependencies AND no calls/side
 *                                    effects (a call may read a store accessor the analysis can't see);
 *   - azeroth/inert-effect         - an `effect` with no reactive dependencies AND no calls/side
 *                                    effects (same store-accessor caveat as constant-derived);
 *   - azeroth/self-write-in-effect - an `effect` that reads a `state` and also assigns it (a
 *                                    synchronous feedback loop);
 *   - azeroth/handler-not-function - an on* handler that runs at setup instead of on the event: an
 *                                    assignment, ++/--, or a zero-arg call of a plain reference
 *                                    (onClick={save()}). A call WITH arguments
 *                                    (onClick={makeHandler(id)}) is the handler-factory idiom and is
 *                                    left alone (this subsumes the old markup-level handler-call rule,
 *                                    so the two never both fire on one handler);
 *   - azeroth/malformed-component  - a `component` header that fails its shape check (missing name,
 *                                    unbalanced generics, missing body brace) would otherwise VANISH
 *                                    into opaque TS; this names exactly what is wrong;
 *   - azeroth/keyword-shadow       - a body-local binding named like a capture-guarded keyword
 *                                    (the STABILITY.md capture clause);
 *   - azeroth/unterminated-declaration - a missing `;` that let a declaration absorb the next one
 *                                    (the swallowed binding would silently vanish);
 *   - azeroth/non-ascii-name       - a letter outside ASCII or an escape in the name of a component, a
 *                                    declaration, a let= or an index= (every later stage reads ASCII names);
 *   - azeroth/unsupported-props-pattern - a prop destructured under a computed or a bigint key, or out of a
 *                                    list: no getter reads it, so its name would be bound to nothing;
 *   - azeroth/malformed-expression - text in the braces of a hole, an attribute or a spread that is not one
 *                                    expression: it would run beside the code it is written into;
 *   - azeroth/invisible-character  - U+0085 or U+200B in code, which TypeScript takes for space and JavaScript
 *                                    does not;
 *   - azeroth/style-section        - a `style { ... }` section that is unterminated, repeated, or
 *                                    written where it is not a section (inside a component body,
 *                                    or after a line with no `;`, where it would reach TypeScript
 *                                    as CSS and produce nonsense type errors).
 *
 * Plus the normative markup rules of GRAMMAR 6.6, defined HERE and nowhere else (the lowerer
 * assumes validated input; azeroth-tsc surfaces the same findings):
 *   - azeroth/tag-name             - a tag that names neither a component nor an element: `<My-Widget>` would
 *                                    be a subtraction, `<_x>` is text to the browser;
 *   - azeroth/reserved-event-name  - a host on* attribute that is not handler-form (`onclick`,
 *                                    `once`); the namespace is reserved for event handlers;
 *   - azeroth/duplicate-attr       - a repeated host attribute CLAIM: the case-folded name,
 *                                    an expression `bind:p`'s claimed `p`, or a handler form's
 *                                    event type (render modes disagree on
 *                                    the winner);
 *   - azeroth/duplicate-prop       - a repeated component prop key, including bind:'s claimed
 *                                    value + write-back keys and children=/markup-children;
 *   - azeroth/content-property-children - innerHTML/textContent combined with children, or a
 *                                    textarea's value beside children, innerHTML or textContent.
 *   - azeroth/text-only-content    - an element, component or control flow inside a <textarea>
 *                                    or <title>, whose content is one text.
 *   - azeroth/raw-text-content     - a hole or markup inside <iframe>, <noembed>, <noframes> or
 *                                    <xmp>, which the parser reads as raw text.
 *   - azeroth/title-value          - value or bind:value on a <title>, which shows nothing.
 *   - azeroth/ref-value            - a host `ref` with no value or a static string: it can
 *                                    never receive the element, and the render modes disagree
 *                                    on whether the attribute appears in the document.
 *
 * (assign-derived and use-before-declaration are out of scope here - left to TypeScript; the harder
 * data-flow rules are future work.)
 *
 * @see {@link diagnoseModule} - diagnose a whole module
 */

import * as ts from 'typescript/ast';

import type { MarkupAttribute, MarkupElement, MarkupFragment, Span } from './types.ts';
import type { BodyItem, ComponentDecl, ModuleItem } from './ast.ts';
import type { ReactiveAnalysis } from './analyze.ts';
import type { ReactiveSources } from './dep.ts';

import { parseModule, createCodeWalker, declaredName, isAsciiName, readName } from './parser.ts';
import { identifierEnd } from './code-walker.ts';
import { annotationEncoding, blankMarkupRegions, CompileError, parseMarkup, spreadArgument } from './markup-parser.ts';
import { misreading, type Misreading } from './expression-text.ts';
import { attrInnerSpan } from './lower.ts';
import { findConstructs } from './lower-reactive.ts';
import { evalConstant } from './optimize.ts';
import { DECLARATION_KEYWORDS, SOURCE_KINDS } from './keyword-spec.ts';
import { KEYWORD_OPTIONS } from './keyword-options.ts';
import { diagnoseOperatorDeclarationTails } from './operator-declaration-tails.ts';
import {
    hostEventType,
    isBindingAttr,
    isTagName,
    BINDING_ATTRS,
    isReservedHostAttribute,
    reservedHostAttributeMessage,
    contentChildrenMessage,
    textValueOwnerMessage,
    textOnlyChildMessage,
    rawTextParsedMessage,
    rawTextParsedRefusal,
    type MarkupContext,
    titleValueMessage,
    contentModel,
    isTextValueProperty,
    bindWriteBack,
    CONTENT_PROPERTIES,
    handlerValueMessage,
    URL_ATTRIBUTES,
    REFUSED_TAGS,
    rendersAsImage,
    isExecutableUrl,
    scriptTypeExecutes,
    executableUrlMessage,
    srcdocMessage,
    refusedTagMessage,
    refreshRefusal,
    executableScriptMessage,
    BUILTIN_SET,
    ONE_ELEMENT_COMPONENTS
} from 'azerothjs/semantics';
import { attributeMarkupContext, barePath, isRenderCallback, loneFunctionChild, markupBindingName, withoutSpacing } from './markup-util.ts';
import { analyzeComponent, arrayFormEachName, readExpressions } from './analyze.ts';
import { parseStatementsSlice, parseExpressionSlice, parseDeclarationSlice, declarationTail, optionNames } from './ts-slice.ts';
import { createMarkupSearch, findMarkupStart, INVISIBLE, isIdentStart, isWhitespace, scanTypeParams, skipBalanced, skipTrivia, withoutInvisible } from './scanner.ts';
import { traverseReactive } from './walk.ts';
import { isSetupHandler, setupHandlerMessage } from './handler.ts';
import { assignToDerivedMessage } from './rewrite.ts';
import { literalText, nodeStart, nodeText, parseSource, rethrowParseServerError } from './ts-parser.ts';

/** One AzerothJS semantic diagnostic over the original source. */
export interface AzerothDiagnostic
{
    /** Stable rule id, e.g. 'azeroth/constant-derived'. */
    code: string;
    severity: 'error' | 'warning';
    message: string;
    /** Source span. */
    start: number;
    end: number;
    /** What this mistake makes TypeScript misread, such as the markup it is in: what is reported there is the mistake again. */
    unreadable?: Span;
}

/**
 * Every semantic diagnostic for every component in a module: the reactive and structural
 * mistakes the type checker cannot see - an inert effect, a constant derived, a handler that
 * runs at setup, a bind target that can never wire.
 *
 * It reuses the SAME analysis and walk machinery codegen uses, so a diagnostic and the
 * compiled output can never disagree about what is reactive.
 *
 * Severities include 'error', but this function never throws and never fails a build itself;
 * the caller decides. The compile path treats an error-severity finding as fatal, while
 * azeroth-tsc reports the same findings with their severity.
 *
 * A handler-factory call WITH arguments, `onClick={makeHandler(id)}`, is deliberately not
 * flagged: that is the factory idiom, not a setup-time call.
 *
 * @param source - The module source.
 * @returns One entry per finding, each with a stable code, a severity, a message and a source
 *          span. Empty for a module containing no component.
 * @example
 * diagnoseModule('component C { derived d = 1 + 2; <p>{d}</p> }')[0].code;
 * // 'azeroth/constant-derived'
 *
 * @see {@link lintSource} for markup syntax slips, which are a separate layer.
 */
export function diagnoseModule(source: string): AzerothDiagnostic[]
{
    const diagnostics: AzerothDiagnostic[] = [];
    const items = parseModule(source).items;
    // Imports and module-scope variables, resolved once: a bind target that names one is a
    // silent half-dead binding (or a TypeError on the first keystroke, for an import).
    const moduleScope = moduleBindScope(source, items, diagnostics);
    const shadowed = moduleScope.shadowed;
    diagnoseStyleSections(source, items, diagnostics);
    diagnoseInvisibleCharacters(source, items, diagnostics);
    // The analysis reads the expressions a component renders. One request reads those of all other markup in the module.
    const holding = items.map((item) => ({ item, held: heldExpressions(source, item) }));
    const outer = outermost(holding.flatMap(({ held }) => held));
    // One alone is read as codegen reads it, so its text is asked for once, and in a function only where that fails.
    const whole = readExpressions(source, outer, outer.length > 1);
    for (const { item, held } of holding)
    {
        if (item.kind === 'style')
        {
            // The interior is CSS. Every rule below reads it as TypeScript or markup, and
            // `@media (width < 40rem)` alone would be enough to make one of them fire.
            continue;
        }
        if (item.kind === 'component')
        {
            if (!isAsciiName(item.name))
            {
                diagnostics.push(nonAsciiName(item));
            }
            diagnoseComponent(source, item, diagnostics, moduleScope, shadowed, held, whole);
        }
        else
        {
            diagnoseMalformedComponents(source, item.start, item.end, diagnostics);
            const shapes: AzerothDiagnostic[] = [];
            const malformed = shapeDeclarations(source.slice(item.start, item.end), item.start, false, shapes);
            const misread = diagnoseExpressions(source, held, whole, toldSpans(malformed, shapes), diagnostics, true);
            // Module-scope markup (`const row = () => <li/>`) compiles through the same
            // lowerer, so it answers to the same GRAMMAR 6.6 rules.
            const markup: AzerothDiagnostic[] = [];
            walkEmbeddedMarkup(source, item.start, item.end, { element: embeddedRuleVisitor(source, markup, shadowed), syntax: markup });
            // ...to the declaration shape rules, since its keywords are lowered too...
            // ...and to the bind-target rule: a bind in module-scope markup was invisible to the
            // per-component pass and compiled to the same silent half-dead binding. A synthetic
            // one-item body reuses the whole resolver with module scope only.
            const binds: AzerothDiagnostic[] = [];
            diagnoseBindTargets(
                source,
                { body: [{ kind: 'opaque-statements', start: item.start, end: item.end }] } as unknown as ComponentDecl,
                { sources: [], hasProps: false, scopes: [], whole, forms: new Map(), rowForms: new Map() },
                binds,
                moduleScope,
                true
            );
            diagnostics.push(...besides(misread, markup), ...shapes, ...besides(misread, binds));
        }
    }
    // The rest of a word that an invisible character splits stands where no word may, which was told with the character.
    return diagnostics.filter(({ code, start }) => !LEFT_OVER.has(code) || !goesOn(source, start));
}

/** The rules that find text where none may stand. */
const LEFT_OVER: ReadonlySet<string> = new Set(['azeroth/malformed-declaration', 'azeroth/malformed-expression', 'azeroth/syntax']);

/**
 * The parser is TOTAL: a `component` header that fails its shape check (no name, an
 * unbalanced type-parameter list, a missing body brace) silently becomes opaque
 * TypeScript - "my component vanished" with no error anywhere. This pass walks the
 * OPAQUE module regions with the same step machinery the parser uses (so `component`
 * inside strings, comments, or markup never triggers) and names exactly what went
 * wrong. Only clear declaration INTENT is flagged: the keyword followed by an
 * identifier or `{`; `obj.component`, `component: T`, `component = x` stay silent.
 *
 * @internal `azeroth/malformed-component`
 */
function diagnoseMalformedComponents(source: string, start: number, end: number, out: AzerothDiagnostic[]): void
{
    let i = start;
    const walk = createCodeWalker(source, start, end);
    while (i < end)
    {
        const s = walk(i);
        if (s.kind === 'identifier' && s.text === 'component' && !s.member)
        {
            const reason = malformedComponentReason(source, s.next);
            if (reason !== null)
            {
                out.push({
                    code: 'azeroth/malformed-component',
                    severity: 'error',
                    message: `This looks like a \`component\` declaration, but ${ reason } - so it is `
                        + 'treated as plain TypeScript and the component does not exist.',
                    start: i,
                    end: i + 'component'.length
                });
            }
        }
        i = s.next;
    }
}

/**
 * @internal Why a `component` keyword ending at `keywordEnd` failed to parse
 * as a declaration, or null when it does not look like one (or would in fact parse -
 * e.g. the keyword sits inside a component body's opaque run, not at module level).
 */
function malformedComponentReason(source: string, keywordEnd: number): string | null
{
    const nameStart = skipTrivia(source, keywordEnd);

    // Anonymous header: `component {` shows intent with no name.
    if (source[nameStart] === '{')
    {
        return 'the component name is missing (write `component Name { ... }`)';
    }
    const nameEnd = readName(source, nameStart);
    // `component = x`, `component: T`, `component,` ... - an ordinary identifier, and so is one that ends its line.
    if (nameEnd === nameStart || /[\r\n\u2028\u2029]/.test(source.slice(keywordEnd, nameStart)))
    {
        return null;
    }

    // `component Name` - two identifiers on one line are not valid TypeScript, so the
    // declaration intent is unambiguous. Find which shape check fails.
    let cursor = skipTrivia(source, nameEnd);

    if (source[cursor] === '<')
    {
        const closed = scanTypeParams(source, cursor);
        if (closed === -1)
        {
            return 'its type-parameter list never closes (unbalanced `<...>`)';
        }
        cursor = skipTrivia(source, closed);
    }

    if (source[cursor] === '(')
    {
        const closed = skipBalanced(source, cursor);
        if (closed >= source.length && source[source.length - 1] !== ')')
        {
            return 'its parameter list never closes (unbalanced `(...)`)';
        }
        cursor = skipTrivia(source, closed);
    }

    if (source[cursor] !== '{')
    {
        return 'the body `{` is missing after the signature';
    }
    return null; // shape is fine here - the keyword was simply not at a recognized position
}

/** One imported binding: the local name, its source offset, and the span of its whole import statement. */
interface ImportBinding { name: string; start: number; end: number; stmtStart: number; stmtEnd: number }

/** Escapes every regex metacharacter in `value` so it can be embedded in a `new RegExp(...)` pattern
 *  and still only match itself literally. @internal */
export function escapeRegExp(value: string): string
{
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parses the `import ... from '...'` statements of a `.azeroth` module (which precede any markup, so
 * they are plain TS) and yields each bound LOCAL name with its offset. Side-effect imports yield
 * nothing.
 *
 * Deliberately NOT one `/import\s+(?:type\s+)?([\s\S]*?)\s+from\s*['"][^'"]+['"]\s*;?/g` regex: an
 * unbounded `[\s\S]*?` immediately followed by a multi-token literal it can also partially match
 * (`\s+from`) is a textbook polynomial-regex shape on a large adversarial source file (a
 * `.azeroth`/`.ts` module is exactly "uncontrolled data" here - it can arrive from an untrusted PR
 * built in CI, or a file opened in an editor). Finding the statement boundary with plain string
 * scans keeps each step linear.
 */
function importBindings(source: string): ImportBinding[]
{
    const out: ImportBinding[] = [];
    const importKeywordRe = /\bimport\b/g;
    let km: RegExpExecArray | null;

    while ((km = importKeywordRe.exec(source)) !== null)
    {
        const stmtStart = km.index;
        const afterImport = /^\s+/.exec(source.slice(stmtStart + 'import'.length));
        if (afterImport === null)
        {
            continue; // `import(...)` / `import.meta` - not a static import statement
        }
        let clauseStart = stmtStart + 'import'.length + afterImport[0].length;

        // A leading `type` (before any binding) marks a type-only import; skip it too.
        const typeMatch = /^type\s+/.exec(source.slice(clauseStart));
        if (typeMatch !== null)
        {
            clauseStart += typeMatch[0].length;
        }

        // Scan forward for a `from` keyword immediately (only whitespace between) followed by a
        // quoted specifier - that is the statement's end. Each candidate is an O(1) lookahead, so
        // this whole scan is linear in the statement's length.
        const fromKeywordRe = /\bfrom\b/g;
        fromKeywordRe.lastIndex = clauseStart;
        let clauseEnd = -1;
        let stmtEnd = -1;
        let fm: RegExpExecArray | null;
        while ((fm = fromKeywordRe.exec(source)) !== null)
        {
            const specifierMatch = /^\s*(['"])[^'"]*\1\s*;?/.exec(source.slice(fm.index + 'from'.length));
            if (specifierMatch !== null)
            {
                clauseEnd = fm.index;
                stmtEnd = fm.index + 'from'.length + specifierMatch[0].length;
                break;
            }
        }
        if (clauseEnd === -1)
        {
            continue; // no `from '...'` found - not a well-formed import statement
        }

        const clause = source.slice(clauseStart, clauseEnd).trimEnd();

        // default import: leading `Foo` before any `{`/`*`
        const defName = /^\s*([A-Za-z_$][\w$]*)\s*(?=,|$)/.exec(clause)?.[1];
        if (defName !== undefined && !clause.trimStart().startsWith('{') && !clause.trimStart().startsWith('*'))
        {
            const at = clauseStart + clause.indexOf(defName);
            out.push({ name: defName, start: at, end: at + defName.length, stmtStart, stmtEnd });
        }
        // namespace: `* as NS`
        const nsName = /\*\s*as\s+([A-Za-z_$][\w$]*)/.exec(clause)?.[1];
        if (nsName !== undefined)
        {
            const at = clauseStart + clause.indexOf(nsName, clause.indexOf('as'));
            out.push({ name: nsName, start: at, end: at + nsName.length, stmtStart, stmtEnd });
        }
        // named: `{ a, b as c, type T }` - the LOCAL name is after `as`, else the imported name.
        // Located by index, not a `{([^}]*)}` regex - unanchored, that regex is retried at every
        // offset, so a clause with many `{` and no `}` costs O(n) per offset, O(n^2) overall.
        const braceOpen = clause.indexOf('{');
        const braceClose = braceOpen === -1 ? -1 : clause.indexOf('}', braceOpen + 1);
        if (braceOpen !== -1 && braceClose !== -1)
        {
            const namedInner = clause.slice(braceOpen + 1, braceClose);
            const blockStart = clauseStart + braceOpen + 1;
            let cursor = 0;
            for (const raw of namedInner.split(','))
            {
                const partStart = blockStart + cursor;
                cursor += raw.length + 1; // + the comma
                const part = raw.replace(/^\s*type\s+/, '');
                // Anchored (`^\s*`), not a bare search: unanchored, this regex is also retried at
                // every offset in `part` - the same O(n^2) shape as the brace lookup above.
                const alias = /^\s*[A-Za-z_$][\w$]*\s+as\s+([A-Za-z_$][\w$]*)/.exec(part);
                const name = alias ? alias[1] : /^[A-Za-z_$][\w$]*/.exec(part.trim())?.[0];
                if (name === undefined)
                {
                    continue;
                }
                const at = partStart + raw.indexOf(name, alias ? raw.indexOf('as') : 0);
                out.push({ name, start: at, end: at + name.length, stmtStart, stmtEnd });
            }
        }
    }
    return out;
}

/**
 * diagnoseUnusedImports
 *
 * Reports an `azeroth/unused-import` warning for each imported name that is never used. RELIABLE
 * because it checks usage TWO ways and only flags when BOTH say unused:
 *   1. VALUE use - walk the compiled JS (markup already lowered to h()/component calls) with the TS
 *      AST; an identifier reference there means the import is used at runtime. Source text is NOT
 *      scanned for value use - markup makes naive scanning mis-parse.
 *   2. TYPE use - the compiled JS drops type annotations, so a type-only import (`import type { T }`,
 *      `props: { x: T }`) looks unused above. Cross-check the SOURCE: if the name appears anywhere
 *      outside its own import statement, keep it (conservative - never flag a name that might be a type
 *      or a use the value-walk can't see).
 *
 * @param source - the `.azeroth` module source.
 * @param compiledJs - the JS produced by {@link generateModule} for the same source.
 * @returns one warning per genuinely-unused import, located at the name in the source import.
 */
export function diagnoseUnusedImports(source: string, compiledJs: string): AzerothDiagnostic[]
{
    const bindings = importBindings(source);
    if (bindings.length === 0)
    {
        return [];
    }

    // (1) value usages, from the compiled JS AST (excluding the compiled import declarations themselves).
    const declared = new Set(bindings.map(b => b.name));
    const valueUsed = new Set<string>();
    const sf = parseSource(compiledJs, ts.ScriptKind.TS);
    const visit = (n: ts.Node): void =>
    {
        if (ts.isImportDeclaration(n))
        {
            return; // an import binding referencing itself is not a use
        }
        if (ts.isIdentifier(n) && declared.has(n.text) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !isDottedHeritageName(n))
        {
            valueUsed.add(n.text);
        }
        n.forEachChild(visit);
    };
    sf.forEachChild(visit);

    const out: AzerothDiagnostic[] = [];
    for (const b of bindings)
    {
        if (valueUsed.has(b.name))
        {
            continue;
        }
        // (2) conservative source cross-check: any occurrence outside ALL import statements => keep.
        // `b.name` can only be `[A-Za-z0-9_$]` by construction (it came out of an identifier-shaped
        // capture above), so escaping just `$` is sufficient today - but escaping every regex
        // metacharacter (not just the one this call site happens to need) keeps that true by
        // construction instead of by an invariant a future caller could quietly break.
        const re = new RegExp(`(?<![\\w$.])${ escapeRegExp(b.name) }(?![\\w$])`, 'g');
        let usedElsewhere = false;
        let occ: RegExpExecArray | null;
        while ((occ = re.exec(source)) !== null)
        {
            const at = occ.index;
            if (!bindings.some(other => at >= other.stmtStart && at < other.stmtEnd))
            {
                usedElsewhere = true;
                break;
            }
        }
        if (!usedElsewhere)
        {
            out.push({
                code: 'azeroth/unused-import',
                severity: 'warning',
                message: `\`${ b.name }\` is imported but never used - remove the import.`,
                start: b.start,
                end: b.end
            });
        }
    }
    return out;
}

/** @internal */
/**
 * Keywords added AFTER 1.0 shipped its grammar, per the STABILITY.md capture clause:
 * a contextual keyword claims the shape `<word> { ... }`, so a local binding with the
 * same name invites a silent re-interpretation. Each addition lists itself here and
 * the shadow diagnostic covers it; the ORIGINAL keyword set is deliberately absent
 * (flagging pre-existing code would be noise, not protection).
 */
const CAPTURE_GUARDED_KEYWORDS = ['mount'] as const;

/** @internal `azeroth/keyword-shadow`: a body-local binding named like a guarded keyword. */
function diagnoseKeywordShadows(source: string, component: ComponentDecl, out: AzerothDiagnostic[]): void
{
    for (const item of component.body)
    {
        if (item.kind !== 'opaque-statements')
        {
            continue;
        }
        const region = source.slice(item.start, item.end);
        for (const keyword of CAPTURE_GUARDED_KEYWORDS)
        {
            const pattern = new RegExp(`\\b(?:let|const|var|function)\\s+(${ keyword })\\b`, 'g');
            let match: RegExpExecArray | null;
            while ((match = pattern.exec(region)) !== null)
            {
                const at = item.start + match.index + match[0].length - keyword.length;
                out.push({
                    code: 'azeroth/keyword-shadow',
                    severity: 'warning',
                    message: `\`${ keyword }\` is a reactive keyword: \`${ keyword } { ... }\` at a statement start `
                        + 'parses as the keyword block, not this binding. Rename the local.',
                    start: at,
                    end: at + keyword.length
                });
            }
        }
    }
}

/**
 * The `style { ... }` section's three failure modes, all of which are otherwise SILENT - the
 * parser is total, so a section it does not recognise simply becomes opaque TypeScript and the
 * author is told `Cannot find name 'red'` about their own CSS.
 *
 *   - unterminated: a missing `}` swallows the rest of the file into the stylesheet, so every
 *     component below it disappears;
 *   - repeated: two sections leave "which stylesheet defines `.card`" with no answer, so one
 *     section per module is the rule and the second is rejected rather than silently ignored;
 *   - misplaced: the shape is recognised ONLY at a module statement start. Inside a component
 *     body, or after a line with no `;`, the same text is legal-but-meaningless TypeScript.
 *
 * @internal `azeroth/style-section`
 */
function diagnoseStyleSections(source: string, items: readonly ModuleItem[], out: AzerothDiagnostic[]): void
{
    let seen = 0;
    for (const item of items)
    {
        if (item.kind === 'style')
        {
            seen++;
            if (item.unterminated)
            {
                out.push({
                    code: 'azeroth/style-section',
                    severity: 'error',
                    message: 'This `style` section is never closed, so the rest of the file is inside it. Add the closing `}`.',
                    start: item.start,
                    end: item.start + 'style'.length
                });
            }
            else if (seen > 1)
            {
                out.push({
                    code: 'azeroth/style-section',
                    severity: 'error',
                    message: 'A module has ONE `style` section - a class defined in two of them has no single scope. Merge them.',
                    start: item.start,
                    end: item.start + 'style'.length
                });
            }
            continue;
        }
        if (item.kind === 'opaque')
        {
            diagnoseMisplacedStyle(source, item.start, item.end, false, out);
            continue;
        }
        for (const body of item.body)
        {
            if (body.kind === 'opaque-statements')
            {
                diagnoseMisplacedStyle(source, body.start, body.end, true, out);
            }
        }
    }
}

/** Words after which `style` is a NAME being declared, never the section keyword. */
const STYLE_BINDERS: ReadonlySet<string> = new Set(['const', 'let', 'var', 'function', 'class', 'get', 'set']);

/**
 * Reports a `style { ... }` shape sitting in code the parser handed to TypeScript. Walks with
 * the parser's own {@link createCodeWalker}, so `style` in a string, a comment or markup never triggers,
 * and a property (`el.style`), a binding (`const style = ...`) or a member (`{ style: x }`) is
 * left alone - only the bare keyword followed by `{` is flagged, which is meaningless in every
 * TypeScript reading.
 *
 * @internal `azeroth/style-section`
 */
function diagnoseMisplacedStyle(source: string, start: number, end: number, inComponent: boolean, out: AzerothDiagnostic[]): void
{
    let i = start;
    const walk = createCodeWalker(source, start, end);
    let prevWord = '';
    while (i < end)
    {
        const s = walk(i);
        if (s.kind === 'identifier' && s.text === 'style' && !s.member && !STYLE_BINDERS.has(prevWord))
        {
            const brace = skipTrivia(source, s.next);
            if (source[brace] === '{')
            {
                out.push({
                    code: 'azeroth/style-section',
                    severity: 'error',
                    message: inComponent
                        ? '`style { ... }` is a module SECTION, not a component body item - a stylesheet belongs '
                            + 'to the file, not to an instance. Move it outside the component.'
                        : '`style { ... }` is only a section where a statement may begin. Terminate the previous '
                            + 'statement with `;`, or rename this binding.',
                    start: i,
                    end: s.next
                });
            }
        }
        i = s.next;
        prevWord = s.prevWord;
    }
}

/** Whether an invisible character stands before `at` with a word on either side of it. */
function goesOn(source: string, at: number): boolean
{
    let end = at;
    while (INVISIBLE.test(source[end - 1] ?? ''))
    {
        end--;
    }
    return end < at && /[\p{ID_Continue}$]$/u.test(source.slice(Math.max(0, end - 2), end)) && /^[\p{ID_Continue}$\\]/u.test(source.slice(at, at + 2));
}

/**
 * Refuses U+0085 and U+200B in code: they come in with pasted code and cannot be seen. Every character is looked at but
 * those of text, strings, templates, comments, regular expressions and CSS, which may hold them. One in the middle of a
 * word makes two words of it, so a syntax error that TypeScript finds may be its doing.
 *
 * @internal `azeroth/invisible-character`
 */
function diagnoseInvisibleCharacters(source: string, items: readonly ModuleItem[], out: AzerothDiagnostic[]): void
{
    const report = (i: number): void =>
    {
        const last = out.at(-1);
        if (last?.code === 'azeroth/invisible-character' && last.end === i)
        {
            last.end++;
            return;
        }
        out.push({
            code: 'azeroth/invisible-character',
            severity: 'error',
            message: `An invisible character, ${ codePoint(source[i] as string) }, stands in the code. TypeScript reads it as a space and JavaScript does not: delete it.`,
            start: i,
            end: i + 1
        });
    };
    const readCode = (start: number, end: number, expression: boolean): void =>
    {
        if (!INVISIBLE.test(source.slice(start, end)))
        {
            return;
        }
        const walk = createCodeWalker(source, start, end, expression, expression);
        for (let i = start; i < end;)
        {
            const { kind, next } = walk(i);
            if (kind === 'markup')
            {
                readMarkup(parseMarkup(source, i).node);
            }
            else if (kind === 'trivia' && source[i] !== '/')
            {
                for (let at = i; at < next; at++)
                {
                    if (INVISIBLE.test(source[at] as string))
                    {
                        report(at);
                    }
                }
            }
            else if (kind === 'punct' && next > i + 1)
            {
                // The type parameters of an arrow in markup are one step.
                readCode(i + 1, next - 1, true);
            }
            else if (kind === 'literal' && source[i] === '`')
            {
                for (let at = i + 1; at < next; at++)
                {
                    if (source[at] === '\\')
                    {
                        at++;
                    }
                    else if (source.startsWith('${', at))
                    {
                        const close = skipBalanced(source, at + 1);
                        readCode(at + 2, close - 1, true);
                        at = close - 1;
                    }
                }
            }
            i = next;
        }
    };
    const readMarkup = (node: MarkupElement | MarkupFragment): void =>
    {
        let at = node.start;
        for (const attr of node.kind === 'element' ? node.attributes : [])
        {
            if (attr.value.kind === 'expression')
            {
                readCode(source.indexOf('{', attr.start) + 1, attr.end - 1, true);
            }
            at = attr.end;
        }
        // Between the children stand only space and the holes with nothing in them, which the parser drops.
        at = source.indexOf('>', at) + 1;
        for (const child of node.children)
        {
            readCode(at, child.start, true);
            if (child.kind === 'expression')
            {
                readCode(child.start + 1, child.end - 1, true);
            }
            else if (child.kind !== 'text')
            {
                readMarkup(child);
            }
            at = child.end;
        }
        readCode(at, source.lastIndexOf('<', node.end - 1), true);
    };
    for (const item of items)
    {
        readCode(item.start, item.kind === 'style' ? item.bodyStart : item.end, false);
    }
    for (const found of out)
    {
        if (found.code === 'azeroth/invisible-character' && goesOn(source, found.end))
        {
            found.unreadable = { start: found.start, end: found.end };
        }
    }
}

/** The body-item kinds that are `<keyword> <name> = <value>` declarations (name + value spans). */
const DECLARATION_KINDS: ReadonlySet<string> = new Set([
    'state', 'derived', 'deferred', 'resource', 'stream', 'store', 'selector', 'form'
]);

/** Text without one of these words holds no declaration for the shape rules to check, and no `with` clause. */
const DECLARATION_WORD = new RegExp(`\\b(?:${ [...DECLARATION_KINDS, 'with'].join('|') })\\b`);

/**
 * Every span of a component body that holds TypeScript the compiler may find markup in: opaque
 * statement runs, effect/watch/wrapper bodies, a declaration's value together with its
 * `with { ... }` clause, and an effect's or watch's options. One enumerator, so the rule family,
 * the bind-target rule and the derived-write rule cover the same ground and no rule is
 * position-dependent.
 */
function* embeddedSpans(source: string, component: ComponentDecl): Generator<[number, number]>
{
    for (const item of component.body)
    {
        if (item.kind === 'opaque-statements')
        {
            yield [item.start, item.end];
        }
        else if (item.kind === 'effect' || item.kind === 'watch' || item.kind === 'wrapper')
        {
            // In the order of the source.
            if (item.kind !== 'wrapper' && item.optionsStart !== null && item.optionsEnd !== null)
            {
                yield [item.optionsStart, item.optionsEnd];
            }
            yield [item.bodyStart, item.bodyEnd];
        }
        else if (DECLARATION_KINDS.has(item.kind))
        {
            // A type annotation holds no markup and no write, so the span opens at the initializer;
            // a declaration without one still carries its `with { ... }` clause.
            const decl = item as Parameters<typeof parseDeclarationSlice>[1];
            const parsed = parseDeclarationSlice(source, decl);
            if (parsed?.initializer)
            {
                yield [parsed.mapPos(nodeStart(parsed.initializer, parsed.sourceFile)), decl.end];
            }
            else if (decl.optionsStart !== null && decl.optionsEnd !== null)
            {
                yield [decl.optionsStart, decl.optionsEnd];
            }
        }
    }
}

/** Every span of a component that may hold markup it does not render in place: those above, and a parameter with its default values. */
function* markupSpans(source: string, component: ComponentDecl): Generator<[number, number]>
{
    if (component.propsParam)
    {
        yield [component.propsParam.start, component.propsParam.end];
    }
    yield* embeddedSpans(source, component);
}

/**
 * @internal Mistakes in declarations that would corrupt the module in silence:
 *
 *   - `azeroth/unterminated-declaration` - `state a = 1  state b = 2;` (no `;` after the first)
 *     parses as ONE declaration whose value ABSORBED the second, so `b` vanishes with no error.
 *     Detect a declaration keyword at depth 0 inside a value and point at it.
 *   - `azeroth/non-ascii-name` / `azeroth/array-suffix` / `azeroth/malformed-declaration` -
 *     the shape rules ({@link diagnoseDeclarationShape}), run over top-level declarations AND
 *     every nested span that can hold one, together with the option rule ({@link diagnoseOptions}).
 *
 * Returns the shape-flagged declaration spans, so the caller can suppress hints (the
 * constant-derived pair) that a malformed value would otherwise mistrigger.
 */
function diagnoseDeclarationSlips(source: string, component: ComponentDecl, out: AzerothDiagnostic[]): Array<[number, number]>
{
    const flagged: Array<[number, number]> = [];
    for (const item of component.body)
    {
        if (!DECLARATION_KINDS.has(item.kind))
        {
            continue;
        }
        const decl = item as Parameters<typeof parseDeclarationSlice>[1];
        const previousCount = out.length;

        const absorbed = findAbsorbedDeclaration(source, decl.nameEnd, decl.valueEnd);
        if (absorbed !== -1)
        {
            out.push({
                code: 'azeroth/unterminated-declaration',
                severity: 'error',
                message: 'Missing `;`: this declaration keyword sits inside the previous declaration\'s value, so it was absorbed and this binding will not exist. End the previous declaration with a semicolon.',
                start: absorbed,
                end: absorbed + (source.slice(absorbed).match(/^\w+/)?.[0].length ?? 1)
            });
        }

        // A missing `;` also lets a declaration absorb the RETURN MARKUP. Two shapes:
        //
        //   1. `derived x = <div/>;` - markup right after `=`. `step` sees it in expression
        //      position and reports `kind: 'markup'`; findAbsorbedMarkup points at it. (Markup
        //      at bracket depth 0 in a value is never valid - it would emit raw, untransformed
        //      markup into the JS.)
        //   2. `state count = 0` then `<div>...` - the value `0` makes `<` a COMPARISON to `step`
        //      (`0 < div > ...`), so the markup is not seen as markup; instead the whole thing runs
        //      to the component body end with no `;`. An unterminated value-declaration is the
        //      tell: statementEnd only returns a non-`;` end when it hit the body limit.
        const absorbedMarkup = findAbsorbedMarkup(source, decl.nameEnd, decl.valueEnd, source[decl.end - 1] !== ';');
        if (absorbedMarkup !== -1)
        {
            const tag = source.slice(absorbedMarkup).match(/^<\/?[A-Za-z][\w-]*|^<>/)?.[0].length ?? 1;
            out.push({
                code: 'azeroth/unterminated-declaration',
                severity: 'error',
                message: `Missing \`;\`: markup here was absorbed into the \`${ decl.kind } ${ decl.name }\` declaration's value, so the binding is malformed and this markup is dropped from the render. Markup at the top level of a value is not part of the value. If this markup is the component's render, end the declaration with \`;\` before it; if it is the declaration's value, wrap it in parentheses.`,
                start: absorbedMarkup,
                end: absorbedMarkup + tag
            });
        }
        else if (source[decl.end - 1] !== ';')
        {
            // Unterminated: the declaration's value has no closing `;` and ran to the end of the
            // component body, swallowing whatever followed - the return markup, the next
            // statement - into a malformed value. (findAbsorbedDeclaration above already handles
            // the decl->decl shape with its own, more specific message; this is the general case.)
            out.push({
                code: 'azeroth/unterminated-declaration',
                severity: 'error',
                message: `\`${ decl.kind } ${ decl.name }\` is missing its terminating \`;\`, so everything after the value - including the component's return markup - was absorbed into it and is lost. Add a semicolon after the value.`,
                start: decl.start,
                end: decl.nameEnd
            });
        }

        // An absorbed keyword or render already explains this declaration.
        const span = out.length === previousCount ? diagnoseDeclarationShape(source, decl, 0, out, true)
            : [decl.start, decl.end] as [number, number];
        if (span !== null)
        {
            flagged.push(span);
        }
    }

    // Nested declarations lower through the same slice machinery, so the shape rules walk every
    // span and every markup expression that can hold one.
    for (const item of component.body)
    {
        if (item.kind === 'markup')
        {
            for (const expr of collectMarkupExpressions(source, item.node))
            {
                flagged.push(...shapeDeclarations(expr.code, expr.codeStart, true, out));
            }
            continue;
        }
        if (item.kind === 'effect' || item.kind === 'watch' || item.kind === 'wrapper')
        {
            flagged.push(...shapeDeclarations(source.slice(item.bodyStart, item.bodyEnd), item.bodyStart, false, out));
        }
        else if (item.kind === 'opaque-statements')
        {
            flagged.push(...shapeDeclarations(source.slice(item.start, item.end), item.start, false, out, true));
        }
        else if (DECLARATION_WORD.test(source.slice(item.nameEnd, item.valueEnd)))
        {
            const parsed = parseDeclarationSlice(source, item);
            if (parsed?.initializer)
            {
                const start = parsed.mapPos(nodeStart(parsed.initializer, parsed.sourceFile));
                const end = source[item.valueEnd - 1] === ';' ? item.valueEnd - 1 : item.valueEnd;
                flagged.push(...shapeDeclarations(source.slice(start, end), start, true, out));
            }
        }
        diagnoseOptions(source, item, 0, out);
        if ('optionsStart' in item && item.optionsStart !== null && item.optionsEnd !== null)
        {
            flagged.push(...shapeDeclarations(source.slice(item.optionsStart, item.optionsEnd), item.optionsStart, true, out));
        }
    }
    return flagged;
}

/**
 * The declaration shape rules and the option rule over one code region and its embedded markup; returns the
 * spans the shape rules flagged. `base` rebases positions; `expression` says the region starts in expression position.
 */
function shapeDeclarations(code: string, base: number, expression: boolean, out: AzerothDiagnostic[], componentBody = false): Array<[number, number]>
{
    const flagged: Array<[number, number]> = [];
    if (!DECLARATION_WORD.test(code))
    {
        return flagged;
    }
    diagnoseOperatorDeclarationTails(code, base, expression, out, componentBody);
    for (const construct of findConstructs(code, expression, base))
    {
        diagnoseOptions(code, construct, base, out);
        if (!DECLARATION_KINDS.has(construct.kind))
        {
            continue;
        }
        const decl = construct as Parameters<typeof parseDeclarationSlice>[1];
        const span = diagnoseDeclarationShape(code, decl, base, out, SOURCE_KINDS.has(decl.kind));
        if (span !== null)
        {
            flagged.push(span);
        }
    }
    for (const expr of embeddedMarkupExpressions(code, expression))
    {
        flagged.push(...shapeDeclarations(expr.code, base + expr.codeStart, true, out));
    }
    return flagged;
}

/**
 * @internal `azeroth/unknown-option` - a name in a keyword's `with { ... }` clause that the keyword does
 * not take. The runtime ignores it, so a misspelled option is lost without a sign. TypeScript checks
 * the values of the options it is shown. A syntax error in the clause is `azeroth/syntax`: no check sees
 * the clause of a `state`, and lowering the reads in `{ filter.page }` would make it valid.
 */
function diagnoseOptions(code: string, item: BodyItem, base: number, out: AzerothDiagnostic[]): void
{
    const kind = item.kind === 'form' && item.isArray ? 'form[]' : item.kind;
    const allowed = KEYWORD_OPTIONS[kind];
    if (allowed === undefined || !('optionsStart' in item) || item.optionsStart === null || item.optionsEnd === null)
    {
        return;
    }
    const start = item.optionsStart;
    // An effect with dependencies is written `effect (...)`.
    const keyword = kind === 'watch' ? 'effect (...)' : kind;
    const { names, error } = optionNames(code.slice(start, item.optionsEnd));
    if (error !== null)
    {
        out.push({ code: 'azeroth/syntax', severity: 'error', message: `Syntax error in the options of \`${ keyword }\`.`, start: base + start + error, end: base + start + error + 1 });
    }
    for (const option of names.filter(({ text }) => !allowed.includes(text)))
    {
        out.push({
            code: 'azeroth/unknown-option',
            severity: 'error',
            message: `Unknown option '${ option.text }' for \`${ keyword }\`. Allowed: ${ allowed.join(', ') }.`,
            start: base + start + option.start,
            end: base + start + option.end
        });
    }
}

/**
 * @internal The declaration SHAPE rules, applied to one declaration (top-level or
 * nested; `shift` rebases slice-relative positions):
 *
 *   - `azeroth/non-ascii-name` - a name with a letter outside ASCII or an escape.
 *   - `azeroth/array-suffix` - the `[]` suffix is form-only (GRAMMAR ArraySuffix); on any
 *     other keyword the suffix lands in the value span, TypeScript's error recovery eats
 *     the initializer, and codegen emits `undefined` - so the spelling is rejected here.
 *   - `azeroth/malformed-declaration` - the general class, keyed on the SLICE PARSE
 *     OUTCOME (a token scan false-positives on `=>` in type annotations): the slice is
 *     null, or the initializer is absent from an unclean parse, or the recovered
 *     initializer is an artifact (zero-width, or `=`-leading like `x = = 1`). The
 *     first declaration must consume its whole value and any options must reach the
 *     terminator. Markup-bearing values may parse uncleanly even when valid.
 *
 * Returns the flagged declaration's absolute span, or null. The specific rule suppresses
 * the general one on the same declaration.
 */
function diagnoseDeclarationShape(
    source: string,
    decl: Parameters<typeof parseDeclarationSlice>[1],
    shift: number,
    out: AzerothDiagnostic[],
    checkTail: boolean
): [number, number] | null
{
    if (!isAsciiName(decl.name))
    {
        out.push(nonAsciiName(decl, shift));
        return [decl.start + shift, decl.end + shift];
    }
    // TypeScript ends the name at such a character, which was told.
    if (INVISIBLE.test(source.slice(decl.nameStart, decl.nameEnd)))
    {
        return [decl.start + shift, decl.end + shift];
    }
    if (decl.kind !== 'form')
    {
        const bracket = skipTrivia(source, decl.nameEnd);
        if (source[bracket] === '[')
        {
            const close = skipTrivia(source, bracket + 1);
            if (source[close] === ']')
            {
                out.push({
                    code: 'azeroth/array-suffix',
                    severity: 'error',
                    message: `The \`[]\` suffix belongs to \`form\` declarations (\`form ${ decl.name }[] = ...\`). A \`${ decl.kind }\` holding a list is \`${ decl.kind } ${ decl.name } = [...]\` - as written, the initializer would be silently dropped.`,
                    start: bracket + shift,
                    end: close + 1 + shift
                });
                return [decl.start + shift, decl.valueEnd + shift];
            }
        }
    }
    const parsed = parseDeclarationSlice(source, decl);
    const init = parsed?.initializer;
    const artifact = init && (nodeStart(init, parsed.sourceFile) === init.end || nodeText(init, parsed.sourceFile).startsWith('='));
    const tail = checkTail && parsed && !artifact ? declarationTail(source, decl, parsed) : null;
    if (tail)
    {
        const fix = source[tail.start] === ',' ? 'Write each binding as a separate declaration.'
            : 'End the declaration with `;` before the following statement.';
        out.push({
            code: 'azeroth/malformed-declaration',
            severity: 'error',
            message: `\`${ decl.kind } ${ decl.name }\` would drop \`${ declarationExcerpt(source, tail.start, tail.end) }\`. ${ fix }`,
            start: tail.start + shift,
            end: tail.end + shift
        });
        return [decl.start + shift, decl.end + shift];
    }
    if (parsed && (init ? !artifact : parsed.clean))
    {
        return null;
    }
    out.push({
        code: 'azeroth/malformed-declaration',
        severity: 'error',
        message: `\`${ decl.kind } ${ decl.name }\` has a malformed value in \`${ declarationExcerpt(source, skipTrivia(source, decl.nameEnd), decl.valueEnd) }\`. Write \`${ decl.kind } <name> = <value>;\`.`,
        start: decl.start + shift,
        end: decl.valueEnd + shift
    });
    return [decl.start + shift, decl.end + shift];
}

/** A character by its code point, such as U+200D: one that cannot be seen has no other spelling in a message. */
function codePoint(character: string): string
{
    return `U+${ (character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0') }`;
}

/** A name the compiler declares, with a letter outside ASCII or an escape. */
function nonAsciiName({ name, nameStart, nameEnd }: { name: string; nameStart: number; nameEnd: number }, shift = 0): AzerothDiagnostic
{
    return {
        code: 'azeroth/non-ascii-name',
        severity: 'error',
        message: `The name \`${ name.replace(/\p{Default_Ignorable_Code_Point}/gu, codePoint) }\` is not written in ASCII. A component, a declaration, a \`let=\` and an \`index=\` take a name of the letters a to z and A to Z, digits, \`_\` and \`$\`, without escapes. Rename it.`,
        start: nameStart + shift,
        end: nameEnd + shift
    };
}

/** Keep messages readable when a large expression follows the error. The range retains the whole tail. */
function declarationExcerpt(source: string, start: number, end: number): string
{
    return end - start > 60 ? source.slice(start, start + 59) + '…' : source.slice(start, end);
}

/**
 * @internal Scans `[from, to)` for a markup region at bracket depth 0 - markup absorbed into a
 * declaration value because a `;` was missing (`state count = 0` then `<div>...`). Returns its
 * offset, or -1. `step` only reports `kind: 'markup'` in expression position with a real tag/
 * fragment start, so a `<` comparison operator (`a < b`) is never mistaken for markup; and markup
 * nested inside brackets (depth > 0) is skipped, leaving only the top-level absorbed case.
 */
function findAbsorbedMarkup(source: string, from: number, to: number, unterminated: boolean): number
{
    let i = from;
    let depth = 0;
    const walk = createCodeWalker(source, from, to, true);
    let afterBrace = false;
    while (i < to)
    {
        const s = walk(i);
        if (s.kind === 'markup' && depth === 0)
        {
            return i;
        }
        // An unterminated declaration can absorb a return tree as comparison tokens.
        // In `0 <div>{value()}<p>...</p></div>` the apparent object ends at the hole's
        // brace. Recover the location only when a complete nested tag actually follows.
        if (unterminated && depth === 0 && afterBrace && s.text === '<' && isIdentStart(source[i + 1]))
        {
            try
            {
                if (parseMarkup(source, i).end <= to)
                {
                    return i;
                }
            }
            catch (error)
            {
                if (!(error instanceof CompileError))
                {
                    throw error;
                }
            }
        }
        if (s.kind !== 'trivia')
        {
            afterBrace = s.kind === 'close' && s.text === '}';
        }
        if (s.kind === 'open')
        {
            depth++;
        }
        else if (s.kind === 'close')
        {
            depth--;
        }
        i = s.next;
    }
    return -1;
}

/**
 * @internal Scans `[from, to)` for a declaration keyword at bracket depth 0 that is followed by an
 * identifier name (the parser's own declaration-intent rule) - i.e. a swallowed declaration. Returns
 * its offset, or -1. A member access (`store.foo`) or a value use (`x ? state : y`) is excluded
 * because the keyword is either preceded by `.` or declares no name there.
 */
function findAbsorbedDeclaration(source: string, from: number, to: number): number
{
    let i = from;
    let depth = 0;
    const walk = createCodeWalker(source, from, to, true);
    while (i < to)
    {
        const s = walk(i);
        if (s.kind === 'open')
        {
            depth++;
        }
        else if (s.kind === 'close')
        {
            depth--;
        }
        else if (s.kind === 'identifier' && depth === 0 && !s.member && DECLARATION_KEYWORDS.has(s.text)
            && declaredName(source, s.next, to, s.text === 'form') !== null)
        {
            return i;
        }
        i = s.next;
    }
    return -1;
}

/** `held` are the expressions of the markup that the component does not render in place, and `whole` says which of them TypeScript read whole. */
function diagnoseComponent(source: string, component: ComponentDecl, out: AzerothDiagnostic[], moduleScope: ModuleBindScope, shadowed: ReadonlySet<string>,
    held: readonly WrittenExpression[], whole: ReadonlySet<number>): void
{
    diagnoseKeywordShadows(source, component, out);
    const slips: AzerothDiagnostic[] = [];
    const malformedSpans = diagnoseDeclarationSlips(source, component, slips);
    out.push(...slips);
    const told = toldSpans(malformedSpans, slips);
    const analysis = analyzeComponent(source, component, shadowed);
    const shown: WrittenExpression[] = [];
    for (const item of component.body)
    {
        if (item.kind === 'markup')
        {
            walkMarkupDeep(source, item.node, { expression: (each) => shown.push(each) });
        }
    }
    const misread = [...diagnoseExpressions(source, shown, analysis.whole, told, out, false), ...diagnoseExpressions(source, held, whole, told, out, true)];
    const found: AzerothDiagnostic[] = [];
    diagnoseMeaning(source, component, found, moduleScope, shadowed, analysis, malformedSpans);
    out.push(...besides(misread, found));
}

/** The rules about what a component's code and markup mean, which read more than the shape of a declaration or an expression. */
function diagnoseMeaning(source: string, component: ComponentDecl, out: AzerothDiagnostic[], moduleScope: ModuleBindScope, shadowed: ReadonlySet<string>,
    analysis: ReactiveAnalysis, malformedSpans: readonly [number, number][]): void
{
    for (const { name, start, end } of analysis.propDefaultWrites ?? [])
    {
        out.push({
            code: 'azeroth/prop-default-write', severity: 'error', start, end,
            message: `Cannot write to destructured prop \`${ name }\` in a parameter default. Assign to a local variable instead.`
        });
    }

    // A rest element in the props parameter (`{ a, ...rest }`) cannot be lowered: props are read
    // through per-key getters to stay reactive, and there is no single getter for "the remaining
    // props". Reject it with a located error instead of emitting a body that reads an unbound `rest`.
    const unread = analysis.unreadProps ?? [];
    if (component.propsParam !== null && unread.some(({ kind }) => kind === 'rest'))
    {
        out.push({
            code: 'azeroth/unsupported-props-rest',
            severity: 'error',
            message: 'A rest element (`...rest`) in a component props parameter is not supported: '
                + 'props are read through getters to stay reactive. Name the props you use, or take the '
                + 'whole object (`component C(props: P)`) and read `props.x`.',
            start: component.propsParam.start,
            end: component.propsParam.end
        });
    }
    for (const { kind, start, end } of unread.filter((each) => each.kind !== 'rest'))
    {
        const text = source.slice(start, end);
        out.push({
            code: 'azeroth/unsupported-props-pattern', severity: 'error', start, end,
            message: kind === 'key'
                ? `\`${ text }\` is not supported as the key of a destructured prop: props are read through getters to stay reactive, so a key is a name, a string or a number. For another, take the whole object (\`component C(props: P)\`) and read \`props[key]\`.`
                : `\`${ text }\` is not supported in a component props parameter: props are read through getters to stay reactive, and the entries of a list have none. Name the list (\`{ rows }\`) and read its entries, as in \`rows[0]\`.`
        });
    }
    // azeroth/constant-derived and azeroth/inert-effect
    for (const scope of analysis.scopes)
    {
        // A reactive dependency means it is neither constant nor inert. A scope that is NOT pure
        // (it contains a call, `new`, `await`, or an assignment) is also exempt: a call may read an
        // external reactive source the dependency analysis cannot see - a store accessor like
        // `router.location()` - so warning would be a false positive whose suggested fix ("use a
        // plain value") would silently break reactivity. Only a dependency-free, side-effect-free
        // scope (e.g. `derived x = 1 + 2`) is provably constant/inert.
        if (scope.deps.length > 0 || !scope.pure)
        {
            continue;
        }
        // A malformed declaration lowers to an `undefined` value that reads as "no reactive
        // source"; the shape error already fired, and this hint on top would point the
        // author at the wrong fix - the specific finding suppresses the general one.
        // INTERSECTION, not start-containment: the flagged declaration may be the scope
        // itself (a flagged derived) or NESTED inside it (a broken decl in an effect body
        // whose enclosing scope starts earlier), and both pairings are the same mistrigger.
        if (malformedSpans.some(([from, to]) => from < scope.span.end && to > scope.span.start))
        {
            continue;
        }
        if (scope.origin === 'derived')
        {
            // Name the binding when known (`` `derived d` ``); fall back to a bare `` `derived` ``
            // for an anonymous scope so the message never renders a dangling backtick-space.
            const subject = scope.name ? `\`derived ${ scope.name }\`` : 'This `derived`';
            out.push({
                code: 'azeroth/constant-derived',
                severity: 'warning',
                message: `${ subject } reads no reactive source, so it never changes - use a plain value.`,
                start: scope.span.start,
                end: scope.span.end
            });
        }
        else if (scope.origin === 'effect')
        {
            out.push({
                code: 'azeroth/inert-effect',
                severity: 'warning',
                message: 'This `effect` reads no reactive source, so it runs once and never re-runs - call it during setup, or read a `state`/`derived` to make it reactive.',
                start: scope.span.start,
                end: scope.span.end
            });
        }
    }

    // azeroth/self-write-in-effect
    const reactive: ReactiveSources = { names: new Set(analysis.sources.map(s => s.name)), hasProps: analysis.hasProps, paramName: analysis.paramName };
    const stateNames = new Set(analysis.sources.filter(s => s.kind === 'state').map(s => s.name));
    diagnoseSelfWriteEffects(source, component, reactive, stateNames, out);

    // azeroth/assign-to-derived (semantic phase). The reactive rewrite ALSO rejects this
    // (the codegen-time backstop), so derived mutation is caught in both phases.
    diagnoseDerivedWrites(source, component, analysis, out);
    diagnoseBindTargets(source, component, analysis, out, moduleScope);
    diagnoseReusedMarkupValues(source, component, out);

    // azeroth/handler-not-function, plus the GRAMMAR 6.6 markup rules (duplicate-attr,
    // duplicate-prop, reserved-event-name, content-property-children) - both walk the SAME
    // deep markup traversal, embedded expression markup included.
    //
    // Every embedded span is walked too: markup held in a statement, an effect body, a
    // declaration value, a with-clause or an effect's options compiles through the same
    // emitter, so leaving one out makes EVERY rule in this family position-dependent - a
    // duplicate attribute, a reserved event name, or a keyless <For> an error in markup
    // position and silent one line above.
    for (const item of component.body)
    {
        if (item.kind === 'markup')
        {
            diagnoseEventHandlers(source, item.node, out);
            walkMarkupDeep(source, item.node, { element: markupRuleVisitor(source, out, shadowed), syntax: out });
        }
    }
    const embeddedRules = embeddedRuleVisitor(source, out, shadowed);
    for (const [start, end] of markupSpans(source, component))
    {
        walkEmbeddedMarkup(source, start, end, { element: embeddedRules, syntax: out });
    }

    // azeroth/multiple-roots. The generator returns the LAST top-level markup region,
    // so every earlier one would be built and silently discarded - a section that
    // "vanishes" with no error (field-reported). Make it loud at compile time.
    const markupItems = component.body.filter((item) => item.kind === 'markup');
    for (const extra of markupItems.slice(0, -1))
    {
        out.push({
            code: 'azeroth/multiple-roots',
            severity: 'error',
            message: 'A component renders exactly one top-level markup region, and only the last '
                + 'one is returned - this region would be silently discarded. Wrap sibling roots '
                + 'in a fragment (<>...</>) or a single host element.',
            start: extra.start,
            end: extra.end
        });
    }
}

/** The expressions of the markup in code that is not rendered in place: statements, values, options, the default values of a parameter. */
function heldExpressions(source: string, item: ModuleItem): WrittenExpression[]
{
    const held: WrittenExpression[] = [];
    const spans = item.kind === 'component' ? markupSpans(source, item) : item.kind === 'opaque' ? [[item.start, item.end] as const] : [];
    for (const [start, end] of spans)
    {
        walkEmbeddedMarkup(source, start, end, { expression: (each) => held.push(each) });
    }
    return held;
}

/** Those of the expressions that stand in no other. Each comes before the ones in it. */
function outermost(expressions: readonly WrittenExpression[]): WrittenExpression[]
{
    let end = 0;
    return expressions.filter((each) =>
    {
        const outer = each.start >= end;
        end = Math.max(end, each.end);
        return outer;
    });
}

/** What rules found, without what they say of the places of `misread` markup: they judge the start of a text that is no expression. */
function besides(misread: readonly Span[], found: readonly AzerothDiagnostic[]): AzerothDiagnostic[]
{
    return found.filter(({ start, end }) => !misread.some((place) => place.start <= start && end <= place.end));
}

/** Where a syntax error is a mistake that a rule for declarations told, and what it said. */
interface ToldSpan extends Span
{
    by: AzerothDiagnostic | undefined;
}

/** Where the rules for declarations have found a mistake: in the declaration and in what they name. A warning refuses nothing. */
function toldSpans(malformed: readonly [number, number][], found: readonly AzerothDiagnostic[]): ToldSpan[]
{
    const errors = found.filter(({ severity }) => severity === 'error');
    return [
        ...malformed.map(([start, end]) => ({ start, end, by: errors.find((each) => start <= each.start && each.end <= end) })),
        ...errors.map((by) => ({ start: by.start, end: by.end, by }))
    ];
}

/**
 * @internal `azeroth/malformed-expression` - the braces of a hole, an attribute and a spread hold one expression. `whole` has
 * those TypeScript read whole; each of the others is read alone. A `bind:` that starts with no expression has no target.
 * Returns the holes, attributes and spreads that were reported.
 */
function diagnoseExpressions(source: string, expressions: readonly WrittenExpression[], whole: ReadonlySet<number>, told: readonly ToldSpan[], out: AzerothDiagnostic[], held: boolean): Span[]
{
    const read = new Set(whole);
    const misread: Span[] = [];
    let done = 0;
    for (const each of expressions)
    {
        // What an expression holds is judged once the expression is right.
        if (each.start < done || read.has(each.start))
        {
            continue;
        }
        for (const start of readExpressions(source, [each], held))
        {
            read.add(start);
        }
        const code = source.slice(each.start, each.end);
        const wrong = read.has(each.start) ? null : misreading(code, held, each.namespace);
        if (wrong === null)
        {
            continue;
        }
        const at = { start: each.start + wrong.start, end: each.start + wrong.end };
        const { start: from, end: to } = wrong.part ?? wrong;
        const declared = wrong.kind === 'syntax' ? told.find(({ start, end }) => start < each.start + to && each.start + from < end) : undefined;
        if (declared !== undefined)
        {
            // TypeScript finds the same mistake.
            if (declared.by !== undefined)
            {
                declared.by.unreadable = each.place;
            }
            continue;
        }
        done = each.end;
        misread.push(each.place);
        const untargeted = each.attr?.name?.startsWith('bind:') === true && wrong.start <= skipTrivia(code, 0);
        out.push({
            code: untargeted ? 'azeroth/bind-target-not-reactive' : 'azeroth/malformed-expression',
            severity: 'error',
            message: untargeted ? missingTargetMessage(code.trim()) : misreadingMessage(code, wrong, each.attr),
            ...(untargeted || wrong.kind === 'nothing' ? each.place : at),
            unreadable: each.place
        });
    }
    return misread;
}

/** What is wrong with a `bind:` that has no target. */
function missingTargetMessage(text: string): string
{
    return text === ''
        ? '`bind:` needs a writable reactive value, but this target is empty. Bind a `state` name or a `form` field.'
        : `\`bind:\` needs a writable reactive value, but \`${ text }\` is not a valid target expression. Bind a \`state\` name or a \`form\` field, or handle the event yourself with an onInput handler.`;
}

/** What is wrong with the text of an expression, and what to write in its place. */
function misreadingMessage(code: string, wrong: Misreading, attr: MarkupAttribute | null): string
{
    if (wrong.kind === 'syntax')
    {
        return `Syntax error: ${ wrong.text }`;
    }
    if (wrong.kind === 'nothing')
    {
        return attr?.name ? `'${ attr.name }' has nothing between its braces. Write ${ attr.name }={ value }.` : 'This spread has nothing between its braces. Write { ...props }.';
    }
    const first = code.slice(skipTrivia(code, 0), wrong.start).trim();
    const rest = code.slice(wrong.start, wrong.end);
    const several = /^,\s*\S/.test(rest);
    const statement = wrong.statement === true || /^;\s*\S/.test(rest);
    let advice = '';
    if (several && attr?.spread)
    {
        advice = ' Give each spread braces of its own.';
    }
    else if ((several || statement) && attr?.name && hostEventType(attr.name) !== null)
    {
        advice = ' A handler that does several things is a function: () => { ... }.';
    }
    else if (several)
    {
        advice = ' Write an array for several values.';
    }
    else if (statement)
    {
        advice = ' Statements go in the body of the component or of a function.';
    }
    else if (rest.startsWith('<') && first.endsWith('>'))
    {
        advice = ' Elements side by side go in a fragment, <>...</>.';
    }
    else if (rest.startsWith('...') && attr === null)
    {
        advice = ' Write { list } to render the items of a list.';
    }
    const excerpt = declarationExcerpt(rest, 0, rest.length);
    return first === ''
        ? `\`${ excerpt }\` is not an expression.${ advice }`
        : `Braces in markup hold one expression, and \`${ excerpt }\` is left over after \`${ declarationExcerpt(first, 0, first.length) }\`.${ advice }`;
}

/**
 * Flags an `effect` that updates a `state` FROM ITS OWN VALUE - a SELF-REFERENTIAL write: `count = count
 * + 1`, `count++`, `count += 1`. Reactivity is compile-time here, so reading the state inside the write
 * makes it a dependency the write then changes -> the effect re-triggers itself -> a feedback loop.
 *
 * It deliberately does NOT flag a write whose value comes from a DIFFERENT source even when the same
 * state is read elsewhere in the body - e.g. the clamp idiom `effect { if (page > totalPages) page =
 * totalPages }`. There `page` is only read in the GUARD; the new value is `totalPages` (another source),
 * so the write converges (it stops once `page <= totalPages`) rather than looping.
 */
function diagnoseSelfWriteEffects(source: string, component: ComponentDecl, reactive: ReactiveSources, stateNames: ReadonlySet<string>, out: AzerothDiagnostic[]): void
{
    // True when the write reads the very state it assigns: `x++`/`--x`, a compound `x += ...`, or `x = ...x...`.
    const isSelfReferential = (target: ts.Identifier, expression: ts.Node): boolean =>
    {
        if (ts.isPostfixUnaryExpression(expression) || ts.isPrefixUnaryExpression(expression))
        {
            return true;
        }
        if (ts.isBinaryExpression(expression))
        {
            if (expression.operatorToken.kind !== ts.SyntaxKind.EqualsToken)
            {
                return true; // compound (`+=`, `||=`, ...) reads the target before writing
            }
            const rhs = expression.right;
            if (ts.isIdentifier(rhs))
            {
                return rhs.text === target.text;
            }
            let reads = false;
            traverseReactive(rhs, { names: new Set([target.text]), hasProps: false }, {
                read: () =>
                {
                    reads = true;
                }
            });
            return reads;
        }
        return false;
    };

    for (const item of component.body)
    {
        if (item.kind !== 'effect')
        {
            continue;
        }
        const { sourceFile, mapPos } = parseStatementsSlice(source.slice(item.bodyStart, item.bodyEnd), item.bodyStart);
        const flagged = new Set<string>();
        traverseReactive(sourceFile, reactive, {
            write: (target, expression) =>
            {
                if (!stateNames.has(target.text) || flagged.has(target.text) || !isSelfReferential(target, expression))
                {
                    return;
                }
                flagged.add(target.text);
                out.push({
                    code: 'azeroth/self-write-in-effect',
                    severity: 'warning',
                    message: `This \`effect\` updates \`${ target.text }\` from its own value - a synchronous feedback loop (the write re-triggers the effect). Compute the value with \`derived\`, or update a different state.`,
                    start: mapPos(nodeStart(target, sourceFile)),
                    end: mapPos(target.getEnd())
                });
            }
        });
    }
}

/**
 * Flags any assignment / `++` / `--` whose target is a `derived` (read-only) value, in every
 * reactive code region of a component: effect bodies, opaque setup statements, and markup
 * expressions (handlers, attributes, holes). A derived has no setter, so a write is a
 * compile-time error (the reactive rewrite enforces the same thing during codegen).
 */
/**
 * The message for a `bind:` whose target is a plain local rather than reactive state.
 *
 * Deliberately parallel to {@link assignToDerivedMessage}: that one covers a target that is
 * reactive but not writable, this one a target that is writable but not reactive. Between them
 * they are the two halves of GRAMMAR's "requires a writable reactive lvalue".
 */
export function bindTargetNotReactiveMessage(name: string): string
{
    return `\`bind:\` needs a writable reactive value, but \`${ name }\` is a plain variable. `
        + 'Writing to it cannot update the DOM, so the binding would only work one way. '
        + `Declare it as \`state ${ name }\` if it must change.`;
}

/**
 * Names a markup element introduces for its subtree: `let={row}` and `index={i}`.
 *
 * These are accessors, not variables, so they are neither a plain local nor a component-level
 * source - and a bind target must be judged against the scope it actually resolves in.
 */
function markupBoundNames(el: MarkupElement): string[]
{
    return el.attributes.map(attr => markupBindingName(el.tag, attr)).filter(name => name !== undefined);
}

/** An array-form linkage carried LEXICALLY with a row name: which form, its keys, its openness. */
interface RowFormLink
{
    form: string;
    keys: ReadonlySet<string>;
    open: boolean;
}

/** The lexical scope a bind target resolves in: rows (with any form linkage), region locals, nested keywords. */
interface BindScope
{
    rows: ReadonlyMap<string, RowFormLink | null>;
    region: ReadonlyMap<string, 'param' | 'local'>;
    keywords: ReadonlySet<string>;
}

/**
 * The complete bind-target rule. GRAMMAR: `bind:p={lvalue}` requires a WRITABLE REACTIVE lvalue.
 * The writable reactive lvalues are exactly: a `state` name, a `form` field path
 * (`login.email`), and an array-form row field (`row.qty`). A STORE is none of these: the
 * handle is a function (`box()`) and its state is written through its own setters, so a dotted
 * "store path" is a compile-silent mount crash and is rejected here.
 *
 * Resolution is scope-ordered, innermost first, and row-form linkage is LEXICAL: each `<For>`
 * binds its own row to its own array form, carried through the walk beside the row name. The
 * EMITTER wires row fields by NAME, component-wide - so wherever the lexical linkage and the
 * name-keyed registry disagree (two rows sharing a name, a plain row shadowing an array-form
 * row), the bind would wire the wrong form and is rejected with a rename.
 *
 * Dotted targets are classified from the AST and canonicalized, never pattern-matched: spacing,
 * comments, and line-wrapped dots spell the same chain. Wrapper spellings (parentheses, a
 * non-null assertion, bracket access) defeat the emitter rewrite even when the chain under them
 * is valid, so they are rejected with the plain spelling. What the rule cannot resolve it
 * leaves alone: an unsuppressable false positive is worse than a silent defect.
 */
function diagnoseBindTargets(
    source: string, component: ComponentDecl, analysis: ReactiveAnalysis,
    out: AzerothDiagnostic[], moduleScope: ModuleBindScope, moduleLevel = false
): void
{
    const IDENT = /^[A-Za-z_$][\w$]*$/;

    const stateNames = new Set<string>();
    const readOnlyKinds = new Map<string, string>();
    for (const src of analysis.sources)
    {
        if (src.kind === 'state')
        {
            stateNames.add(src.name);
        }
        else
        {
            readOnlyKinds.set(src.name, src.kind);
        }
    }
    const handleKinds = new Map<string, string>();
    for (const item of component.body)
    {
        if (item.kind === 'form' || item.kind === 'store' || item.kind === 'resource'
            || item.kind === 'stream' || item.kind === 'selector')
        {
            handleKinds.set(item.name, item.kind);
        }
    }
    const propAliases = analysis.propAliases ?? new Map<string, string>();
    const paramName = analysis.hasProps ? analysis.paramName ?? null : null;
    const openForms = analysis.openForms ?? new Set<string>();
    const arrayForms = analysis.arrayForms ?? new Map<string, ReadonlySet<string>>();
    const rowFormsGlobal = analysis.rowForms;

    // At module level "declare it as state" is illegal advice; the module remedy is the truth.
    const plainMessage = (name: string): string => moduleLevel
        ? '`bind:` needs a writable reactive value, but `' + name + '` is a module-scope '
            + 'variable, which no component tracks - the input would never update when it changes. '
            + 'Move it into the component as `state`.'
        : bindTargetNotReactiveMessage(name);

    // Plain variables the component body declares at statement level, destructured included.
    const plainLocals = new Set<string>();
    for (const item of component.body)
    {
        if (item.kind !== 'opaque-statements')
        {
            continue;
        }
        const { sourceFile } = parseStatementsSlice(blankMarkupRegions(source, item.start, item.end), item.start);
        for (const statement of sourceFile.statements)
        {
            if (ts.isVariableStatement(statement))
            {
                for (const declaration of statement.declarationList.declarations)
                {
                    collectBoundNames(declaration.name, plainLocals);
                }
            }
            else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement))
                && statement.name !== undefined)
            {
                plainLocals.add(statement.name.text);
            }
        }
    }

    const remedy = 'Bind a `state` instead, or handle the event yourself with an onInput handler.';
    const propsMessage = (read: string): string =>
        '`bind:` needs a writable reactive value, but `' + read + '` is a prop, and props are '
        + 'read-only in the child - the parent owns the value. `bind:` it where this component '
        + 'is used and call the write-back callback the parent passes, or copy it into local `state`.';
    const renameMessage = (text: string, head: string, why: string): string =>
        '`' + text + '` cannot be wired reliably: ' + why + ' The compiler wires array-form row '
        + 'fields by NAME across the whole component, so this bind cannot be proven to reach '
        + 'the right row. Rename one `let={ ' + head + ' }`.';
    const depthMessage = (text: string, field: string): string =>
        '`' + text + '` goes deeper than the field: `bind:` wires exactly one level (`' + field
        + '`), and a deeper write mutates the values snapshot without notifying anything. Bind '
        + '`' + field + '`, or handle the event yourself with an onInput handler.';
    const notAssignableMessage = (text: string): string =>
        '`bind:` needs a writable reactive value, but `' + text + '` is not an assignable '
        + 'expression. Bind a `state` name or a `form` field, or handle the event yourself '
        + 'with an onInput handler.';
    const thisMessage = (text: string): string =>
        '`bind:` needs a writable reactive value, but `' + text + '` is never one: a component '
        + 'is a plain function, so `this` is undefined at runtime. Bind a `state` name instead.';
    const wrappedMessage = (canonical: string): string =>
        '`bind:` rewrites its target to wire the write-back, and parentheses, a non-null '
        + 'assertion, or bracket access around it defeat the rewrite - the binding would read '
        + 'and write raw, unwired values. Write the target plainly as `' + canonical + '`.';

    /** The message for a resolved-invalid bare target, or null when the target is valid/unknown. */
    const resolveBare = (name: string, scope: BindScope): string | null =>
    {
        // A reactive keyword declared INSIDE the embedded region (a nested `state` in a callback
        // is a real scoped source) shadows every outer meaning of the name. The region scan cannot
        // place it in an exact function scope, so the name is left ALONE rather than resolved -
        // silence over a wrong rejection.
        if (scope.keywords.has(name))
        {
            return null;
        }
        if (name === 'this')
        {
            return thisMessage('this');
        }
        if (scope.rows.has(name))
        {
            return '`bind:` needs a writable reactive value, but `' + name + '` is a row binding, '
                + 'which is read-only. Bind to the state the row came from, or handle the '
                + 'event yourself with an onInput handler.';
        }
        const local = scope.region.get(name);
        if (local === 'param')
        {
            return '`bind:` needs a writable reactive value, but `' + name + '` is a function '
                + 'parameter, which nothing reactive tracks - the input could never update. ' + remedy;
        }
        if (local === 'local')
        {
            return plainMessage(name);
        }
        if (stateNames.has(name))
        {
            return null;
        }
        const roKind = readOnlyKinds.get(name);
        if (roKind !== undefined)
        {
            return '`bind:` needs a writable reactive value, but `' + name + '` is a `' + roKind
                + '` value, which is read-only. Bind the `state` it is computed from, or handle '
                + 'the event yourself with an onInput handler.';
        }
        const handle = handleKinds.get(name);
        if (handle === 'form')
        {
            // Never recommend a spelling the compiler itself would reject: an array form has no
            // direct fields, an open form has no knowable ones, an empty form none at all.
            const rowKeys = arrayForms.get(name);
            if (rowKeys !== undefined)
            {
                const opening = '`bind:` needs a writable reactive value, but `' + name + '` is '
                    + 'the `form ' + name + '[]` handle itself, which has no fields of its own';
                if (openForms.has(name))
                {
                    return opening + ', and its row fields are not knowable at compile time. '
                        + 'Inline the blank-row fields in the `form ' + name + '[]` literal, or '
                        + 'handle the event yourself with an onInput handler.';
                }
                const first = [...rowKeys].find(key => isSpellableField(key));
                if (first === undefined)
                {
                    return opening + ', and its blank row declares no fields `bind:` can wire. '
                        + 'Handle the event yourself with an onInput handler.';
                }
                return opening + '. Iterate its rows and bind a row field there '
                    + '(`<For each={' + name + '.rows()} key={(row) => row.key} let={ row }>` '
                    + 'with `bind:value={row.' + first + '}`).';
            }
            const fields = analysis.forms.get(name) ?? new Set<string>();
            if (openForms.has(name) || fields.size === 0)
            {
                return '`bind:` needs a writable reactive value, but `' + name + '` is the '
                    + '`form` handle itself, which is not assignable' + (openForms.has(name)
                    ? ', and its fields are not knowable at compile time. Inline the fields '
                            + 'in the initial object literal to bind them, or handle the event '
                            + 'yourself with an onInput handler.'
                    : ', and it declares no fields.');
            }
            const first = [...fields].find(key => isSpellableField(key));
            if (first === undefined)
            {
                return '`bind:` needs a writable reactive value, but `' + name + '` is the '
                    + '`form` handle itself, which is not assignable, and none of its field names '
                    + 'is an identifier `bind:` can wire. Handle the event yourself with an '
                    + 'onInput handler.';
            }
            return '`bind:` needs a writable reactive value, but `' + name + '` is the `form` '
                + 'handle itself, which is not assignable. Bind one of its fields instead '
                + '(`' + name + '.' + first + '`).';
        }
        if (handle === 'store')
        {
            return '`bind:` needs a writable reactive value, but `' + name + '` is the `store` '
                + 'handle itself, which is not assignable. A store is read as `' + name + '()` and '
                + 'written through its own setters - bind a `state` instead, or write through a '
                + 'store method in an onInput handler.';
        }
        if (handle !== undefined)
        {
            return '`bind:` needs a writable reactive value, but `' + name + '` is a `' + handle
                + '` handle, which is read-only. Copy its value into `state` to edit it, or '
                + 'handle the event yourself with an onInput handler.';
        }
        if (propAliases.has(name))
        {
            return propsMessage(name);
        }
        if (plainLocals.has(name))
        {
            return plainMessage(name);
        }
        if (moduleScope.imports.has(name))
        {
            return '`bind:` needs a writable reactive value, but `' + name + '` is an import, '
                + 'and an imported binding cannot be assigned. Own the value as `state`, or write '
                + 'back through a function the module exports.';
        }
        if (moduleScope.vars.has(name))
        {
            return '`bind:` needs a writable reactive value, but `' + name + '` is a module-scope '
                + 'variable, which no component tracks - the input would never update when it changes. '
                + 'Move it into the component as `state`.';
        }
        return null;
    };

    /** The message for a resolved-invalid dotted target (canonical spelling), or null when valid/unknown. */
    const resolveDotted = (text: string, scope: BindScope): string | null =>
    {
        const segments = text.split('.');
        const head = segments[0] as string;
        if (scope.keywords.has(head))
        {
            return null;
        }
        if (scope.rows.has(head))
        {
            const link = scope.rows.get(head) ?? null;
            const field = segments[1] as string;
            // The emitter sugars row fields BY FIELD NAME, component-wide, and routes through the
            // row object's OWN `.form` - so which <For> registered a shared row name never
            // matters when both agree the FIELD is a row field. The only mis-wires are per field:
            // the registry claims a field this row does not carry (sugar on the wrong shape), or
            // drops a field this row needs (raw, dead).
            const sugared = rowFormsGlobal.get(head)?.has(field) ?? false;
            if (link === null)
            {
                if (sugared)
                {
                    return renameMessage(text, head, '`' + head + '` names a plain row here, but '
                        + 'an array-form row elsewhere in this component claims `' + field + '` '
                        + 'as a row field, so the emitter would wire it as one.');
                }
                // Property writes through a plain row alias are the author's business.
                return null;
            }
            if (link.open)
            {
                return '`' + text + '` cannot be wired: `' + head + '` iterates an array form '
                    + 'whose row fields are not knowable at compile time, because its initial '
                    + 'object does not declare them all literally. Inline the blank-row fields in '
                    + 'the `form ..[]` literal, or handle the event yourself with an onInput handler.';
            }
            if (!link.keys.has(field))
            {
                return '`' + text + '` is not a row field of `form ' + link.form + '[]` - its '
                    + 'row fields are ' + [...link.keys].map(k => '`' + k + '`').join(', ') + '.';
            }
            if (!sugared)
            {
                return renameMessage(text, head, 'another <For> row named `' + head + '` decides '
                    + 'which fields wire by name, and it does not carry `' + field + '` - the '
                    + 'bind would emit raw and dead.');
            }
            if (segments.length > 2)
            {
                return depthMessage(text, head + '.' + field);
            }
            return null;
        }
        // A param or a local as the head may ALIAS something writable: property writes through
        // an alias are the author's business. Only precisely classified heads are rejected.
        if (scope.region.has(head))
        {
            return null;
        }
        if (head === 'this')
        {
            return thisMessage(text);
        }
        if (paramName !== null && head === paramName)
        {
            return propsMessage(text);
        }
        // A destructured prop is precisely classified, unlike a plain local alias: the alias
        // exists ONLY as a props read, so a path through it is a write into the parent's object.
        if (propAliases.has(head))
        {
            return propsMessage(text);
        }
        const fields = analysis.forms.get(head);
        if (fields !== undefined)
        {
            const field = segments[1] as string;
            if (fields.has(field))
            {
                return segments.length > 2 ? depthMessage(text, head + '.' + field) : null;
            }
            // An OPEN key set (non-literal initializer, spread, computed key) means the compiler
            // cannot wire the field even though createForm may create it at runtime - and cannot
            // list "the fields" honestly either.
            if (openForms.has(head))
            {
                return '`' + text + '` cannot be wired: the fields of `form ' + head + '` are '
                    + 'not knowable at compile time, because its initial object does not declare '
                    + 'them all literally. Inline the field in the initial object literal, or '
                    + 'handle the event yourself with an onInput handler.';
            }
            if (fields.size === 0)
            {
                return '`' + text + '` is not a field of `form ' + head + '`, which declares no fields.';
            }
            return '`' + text + '` is not a field of `form ' + head + '` - its fields are '
                + [...fields].map(k => '`' + k + '`').join(', ') + '.';
        }
        // The array-form HANDLE has no fields of its own - a dotted bind through it targets the
        // FieldArrayApi record and is dead in both directions.
        const rowKeys = arrayForms.get(head);
        if (rowKeys !== undefined)
        {
            const opening = '`' + text + '` reads the `form ' + head + '[]` handle, which has no '
                + 'fields of its own - its rows do.';
            if (openForms.has(head))
            {
                return opening + ' Its row fields are not knowable at compile time - inline the '
                    + 'blank-row fields in the `form ' + head + '[]` literal, or handle the event '
                    + 'yourself with an onInput handler.';
            }
            const first = [...rowKeys].find(key => isSpellableField(key));
            if (first === undefined)
            {
                return opening + ' Its blank row declares no fields `bind:` can wire. Handle '
                    + 'the event yourself with an onInput handler.';
            }
            return opening + ' Iterate them and bind the row field there '
                + '(`<For each={' + head + '.rows()} key={(row) => row.key} let={ row }>` with '
                + '`bind:value={row.' + first + '}`).';
        }
        const handle = handleKinds.get(head);
        if (handle === 'store')
        {
            return '`bind:` cannot write through `' + head + '`, a `store` handle: a store is '
                + 'read as `' + head + '()` and written through its own setters, so `' + text + '` '
                + 'never reaches its state. Bind a `state` instead, or write through a store '
                + 'method in an onInput handler.';
        }
        if (handle === 'resource' || handle === 'stream' || handle === 'selector')
        {
            return '`bind:` needs a writable reactive value, but `' + text + '` writes into '
                + '`' + head + '`, a `' + handle + '` handle, which is read-only. Copy its value '
                + 'into `state` to edit it, or handle the event yourself with an onInput handler.';
        }
        return null;
    };

    /**
     * Syntax-level vetting for a target the canonicalizer could not classify. The write-back
     * synthesizes `target = value`, so a non-lvalue shape emits a module that is not valid
     * JavaScript - the bundler fails pointing into GENERATED code, never at the bind. Element
     * access with a computed key (`arr[i]`) is a legal lvalue and stays silent like other aliases.
     */
    const resolveShape = (text: string, scope: BindScope): string | null =>
    {
        let expression: ts.Expression;
        try
        {
            // parseExpressionSlice wraps the text in parentheses, with which no other statement starts; unwrap ITS wrapper only.
            const { expression: wrapped } = parseExpressionSlice(text, 0).sourceFile.statements[0] as ts.ExpressionStatement;
            expression = ts.isParenthesizedExpression(wrapped) ? wrapped.expression : wrapped;
        }
        catch (error)
        {
            rethrowParseServerError(error);
            return null;
        }
        // Author wrappers around the whole target.
        while (ts.isParenthesizedExpression(expression) || ts.isNonNullExpression(expression))
        {
            expression = expression.expression;
        }
        if (expression.kind === ts.SyntaxKind.ThisKeyword)
        {
            return thisMessage(text);
        }
        if (ts.isIdentifier(expression))
        {
            return resolveBare(expression.text, scope);
        }
        if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression))
        {
            let sawOptional = false;
            let computedAccess = false;
            let bracketKey: string | null = null;
            let node: ts.Expression = expression;
            while (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)
                || ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node))
            {
                if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node))
                {
                    node = node.expression;
                    continue;
                }
                if (node.questionDotToken !== undefined)
                {
                    sawOptional = true;
                }
                if (ts.isElementAccessExpression(node))
                {
                    const argument = node.argumentExpression;
                    if (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument))
                    {
                        bracketKey = literalText(argument);
                    }
                    else
                    {
                        computedAccess = true;
                    }
                }
                node = node.expression;
            }
            if (node.kind === ts.SyntaxKind.ThisKeyword)
            {
                return thisMessage(text);
            }
            if (sawOptional)
            {
                return '`bind:` needs a writable reactive value, but `' + text + '` is an optional '
                    + 'chain, which can never be assigned. Bind the non-optional path, or handle '
                    + 'the event yourself with an onInput handler.';
            }
            if (bracketKey !== null && ts.isIdentifier(node)
                && (analysis.forms.has(node.text) || arrayForms.has(node.text)))
            {
                return 'The field `' + bracketKey + '` of `form ' + node.text + '` cannot be '
                    + 'wired by `bind:`: its name is not an identifier, so the compiler cannot '
                    + 'rewrite the access. Handle the event yourself with an onInput handler.';
            }
            // A computed element access on a resolvable-or-not head is an alias-class lvalue.
            void computedAccess;
            return null;
        }
        return notAssignableMessage(text);
    };

    const report = (attr: MarkupAttribute, message: string, code = 'azeroth/bind-target-not-reactive'): void =>
    {
        out.push({ code, severity: 'error', message, start: attr.start, end: attr.end });
    };

    const emptyScope: BindScope =
    {
        rows: new Map<string, RowFormLink | null>(),
        region: new Map<string, 'param' | 'local'>(),
        keywords: new Set<string>()
    };

    /**
     * Flags row-field READS the emitter would sugar into something this name does not hold.
     *
     * The model here MUST be the emitter's, not a lexical one. The emitter rewrites `NAME.field`
     * whenever the name-keyed registry claims that field for that name, component-wide, and it
     * deliberately does NOT let a same-named parameter or local shadow a row (walk.ts rowFieldOf:
     * row names are excluded from shadow registration on purpose). So a callback param, local, or
     * loop variable that happens to share a registered row name is sugared too - `{items.map(row
     * => row.qty)}` beside a `<For let={ row }>` over an array form compiles to
     * `row().form.values().qty` on a plain object and throws at first render. An earlier version
     * of this rule keyed on lexical rows and SKIPPED shadowed names, which silenced exactly the
     * crashing set.
     *
     * Only a KEYWORD source (a nested `state`/`store`) genuinely shadows, because the emitter
     * honours those; those stay silent.
     */
    const flagPoisonedRowReads = (sourceFile: ts.SourceFile, sliceStart: number, scope: BindScope, keywords: ReadonlySet<string>): void =>
    {
        const report = (node: ts.Node, message: string): void =>
        {
            out.push({
                code: 'azeroth/row-name-collision',
                severity: 'error',
                message,
                start: sliceStart + nodeStart(node, sourceFile),
                end: sliceStart + node.getEnd()
            });
        };

        const wiredByName = 'The compiler wires array-form row fields by NAME across the whole '
            + 'component, and it does not let a same-named local shadow a row.';

        const visitRead = (node: ts.Node): void =>
        {
            // `const { field } = row` and `row["field"]` are never rewritten (the sugar matches a
            // dotted access only), so they read the raw `{ key, form }` record and render empty.
            if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name)
                && node.initializer !== undefined && ts.isIdentifier(node.initializer))
            {
                const rowName = node.initializer.text;
                const link = scope.rows.get(rowName) ?? null;
                if (link !== null && !link.open && !keywords.has(rowName))
                {
                    const bound = new Set<string>();
                    collectBoundNames(node.name, bound);
                    const field = [...bound].find(key => link.keys.has(key));
                    if (field !== undefined)
                    {
                        report(node.name, 'Destructuring `' + rowName + '` does not read its form '
                            + 'fields: a row is a `{ key, form }` record, and only a dotted read '
                            + '(`' + rowName + '.' + field + '`) is rewritten to the field value. '
                            + 'Read the fields you need through the row.');
                        return;
                    }
                }
            }
            if (ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression)
                && (ts.isStringLiteral(node.argumentExpression)
                    || ts.isNoSubstitutionTemplateLiteral(node.argumentExpression)))
            {
                const rowName = node.expression.text;
                const link = scope.rows.get(rowName) ?? null;
                const field = literalText(node.argumentExpression);
                if (link !== null && !link.open && link.keys.has(field) && !keywords.has(rowName))
                {
                    report(node, '`' + rowName + '["' + field + '"]` is not rewritten to the field '
                        + 'value: only a dotted read is. Write `' + rowName + '.' + field + '`.');
                    return;
                }
            }
            if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)
                && ts.isIdentifier(node.name))
            {
                const name = node.expression.text;
                const field = node.name.text;
                const link = scope.rows.get(name) ?? null;
                // ONLY an exact registry DISAGREEMENT is reported: this row lexically carries the
                // field and the name-keyed registry does not, or the reverse. That is decidable
                // from the two tables and nothing else.
                //
                // Everything softer was retired. Reporting a read merely because the registry
                // claims the name - a helper parameter, a statement-scoped local, a row whose
                // `each=` could not be followed - required guessing what the author meant, and six
                // rounds of adversarial review each found valid programs it refused: a helper
                // called WITH the row is correct, `rows.values()` is a documented getter, a form
                // named in a guard is not iterated. A rule that fails a build has to be right
                // every time, and this one could not be.
                if (link !== null && !link.open && !keywords.has(name))
                {
                    const sugared = rowFormsGlobal.get(name)?.has(field) ?? false;
                    if (link.keys.has(field) !== sugared)
                    {
                        report(node, '`' + name + '.' + field + '` would not read what this row '
                            + 'holds: ' + wiredByName + ' Rename one `let={ ' + name + ' }`.');
                        return;
                    }
                }
            }
            node.forEachChild(visitRead);
        };
        visitRead(sourceFile);
    };

    /** Scans a TS slice for embedded markup, resolving the scope surrounding each region. */
    const scanEmbedded = (start: number, end: number, scope: BindScope, expression = false): void =>
    {
        const search = createMarkupSearch(source, start, end, expression);
        const first = search(start);
        // A read is poisoned by the REGISTRY, so any component that registers a row can carry one
        // - including in a slice with no markup at all. It is ALSO poisoned when the lexical row
        // exists but the registry is empty, which is exactly what a component whose only <For>
        // failed to link looks like: the rows render and every field reads nothing, and gating on
        // the registry alone meant that component was never scanned at all.
        const hasRows = rowFormsGlobal.size > 0 || scope.rows.size > 0;
        if ((first === -1 || first >= end) && !hasRows)
        {
            return;
        }
        // Keyword constructs nested in this slice (`state` in a .map callback, a `store` in an
        // effect body) declare scoped sources the TS parse cannot see.
        const declared = findConstructs(source.slice(start, end), false, start)
            .map(construct => 'name' in construct ? construct.name : null)
            .filter((name): name is string => typeof name === 'string');
        const keywords = declared.length > 0 ? new Set([...scope.keywords, ...declared]) : scope.keywords;
        const { sourceFile } = parseStatementsSlice(blankMarkupRegions(source, start, end), start);
        if (hasRows)
        {
            flagPoisonedRowReads(sourceFile, start, scope, keywords);
        }
        if (first === -1 || first >= end)
        {
            return;
        }
        let pos = start;
        for (;;)
        {
            const at = pos === start ? first : search(pos);
            if (at === -1 || at >= end)
            {
                return;
            }
            let parsed: { node: MarkupElement | MarkupFragment; end: number };
            try
            {
                parsed = parseMarkup(source, at);
            }
            catch (error)
            {
                rethrowParseServerError(error);
                // Malformed markup is another rule's finding; this one must not crash on it.
                return;
            }
            const local = regionScopeAt(sourceFile, at - start);
            let region = scope.region;
            let rows = scope.rows;
            if (local.size > 0)
            {
                region = new Map([...scope.region, ...local]);
                rows = new Map([...scope.rows].filter(([name]) => !local.has(name)));
            }
            visitNode(parsed.node, { rows, region, keywords });
            pos = parsed.end;
        }
    };

    const visitNode = (node: MarkupElement | MarkupFragment, scope: BindScope): void =>
    {
        let inner = scope;
        if (node.kind === 'element')
        {
            const introduced = markupBoundNames(node);
            if (introduced.length > 0)
            {
                // A `<For>` over an array form links its `let=` row to that form, LEXICALLY;
                // every other introduced name (an `index=`, a Show/Match `let=`) is a plain row.
                let link: RowFormLink | null = null;
                const letAttr = node.attributes.find(a => a.name === 'let');
                const letName = letAttr === undefined ? undefined : markupBindingName(node.tag, letAttr);
                if (node.tag === 'For' && letName !== undefined)
                {
                    const eachAttr = node.attributes.find(a => !a.spread && a.name === 'each' && a.value.kind === 'expression');
                    const formName = eachAttr !== undefined && eachAttr.value.kind === 'expression'
                        ? arrayFormEachName(eachAttr.value.code, arrayForms) : null;
                    const keys = formName !== null ? arrayForms.get(formName) : undefined;
                    if (formName !== null && keys !== undefined)
                    {
                        link = { form: formName, keys, open: openForms.has(formName) };
                    }
                }
                const rows = new Map(scope.rows);
                for (const name of introduced)
                {
                    rows.set(name, name === letName ? link : null);
                }
                let region = scope.region;
                if (introduced.some(name => scope.region.has(name)))
                {
                    const trimmed = new Map(scope.region);
                    for (const name of introduced)
                    {
                        trimmed.delete(name);
                    }
                    region = trimmed;
                }
                inner = { rows, region, keywords: scope.keywords };
            }

            // A file input never round-trips its value: the browser reports a fake path and
            // refuses the write back. Only a STATIC type="file" is knowable at compile time.
            const isFileInput = !node.isComponent && node.tag.toLowerCase() === 'input'
                && node.attributes.some(a => !a.spread && a.name === 'type'
                    && a.value.kind === 'static' && a.value.value.trim().toLowerCase() === 'file');

            for (const attr of node.attributes)
            {
                if (attr.spread || attr.name === null || attr.value.kind !== 'expression')
                {
                    continue;
                }
                if (!attr.name.startsWith('bind:'))
                {
                    // A render-function attribute can hold markup of its own; its binds answer
                    // to the scope of the function that carries them.
                    scanEmbedded(source.indexOf('{', attr.start) + 1, attr.end - 1, inner, true);
                    continue;
                }
                if (isFileInput && attr.name === 'bind:value')
                {
                    report(attr, 'The `value` of a file input cannot be two-way bound: the '
                        + 'browser only reports a fake path and refuses the write back. Read '
                        + '`$event.target.files` in an `onChange` handler and keep what you '
                        + 'need in `state`.', 'azeroth/bind-file-input');
                    continue;
                }
                const target = attr.value.code.trim();
                let message: string | null;
                if (IDENT.test(target))
                {
                    message = resolveBare(target, inner);
                }
                else
                {
                    // Dotted targets are classified from the AST, never a regex: whitespace, a
                    // comment, or a line-wrapped dot spell the SAME chain, and wrapper spellings
                    // (parens, `!`, bracket access) of a knowable chain defeat the emitter.
                    const chain = canonicalDottedChain(target);
                    if (chain !== null)
                    {
                        const resolved = chain.canonical.includes('.')
                            ? resolveDotted(chain.canonical, inner)
                            : resolveBare(chain.canonical, inner);
                        message = resolved ?? (chain.wrapped ? wrappedMessage(chain.canonical) : null);
                    }
                    else
                    {
                        message = resolveShape(target, inner);
                    }
                }
                if (message !== null)
                {
                    report(attr, message);
                }
            }
        }

        for (const child of node.children)
        {
            if (child.kind === 'element' || child.kind === 'fragment')
            {
                visitNode(child, inner);
            }
            else if (child.kind === 'expression')
            {
                scanEmbedded(child.start + 1, child.end - 1, inner, true);
            }
        }
    };

    for (const item of component.body)
    {
        if (item.kind === 'markup')
        {
            visitNode(item.node, emptyScope);
        }
    }
    for (const [start, end] of embeddedSpans(source, component))
    {
        scanEmbedded(start, end, emptyScope);
    }
}

/**
 * A markup value is a NODE, so using one twice cannot mean what it reads as.
 *
 * `const frag = <b/>; <p>{frag}{frag}</p>` serializes TWO copies on the server and mounts ONE on
 * the client, because appending the same DOM node twice moves it. GRAMMAR's mode-equivalence
 * clause is unconditional for accepted programs - "string rendering followed by hydration is
 * observably equivalent to client rendering" - so the language has to refuse this program rather
 * than pick a winner between the modes. Making it equivalent instead would mean markup values
 * were re-renderable templates rather than nodes, which is a different language.
 *
 * The shape of this rule follows `azeroth/multiple-roots`: something the author wrote that would
 * be silently discarded (there, a whole region; here, one of the two placements) is made loud.
 *
 * Reuse is counted per REFERENCE in markup, which catches the literal `{frag}{frag}`. A reference
 * inside a callback (`{items.map(() => frag)}`) renders the same node once per item and is not
 * counted - it reads as one reference and the rule does not model call counts.
 *
 * @internal `azeroth/markup-value-reused`
 */
function diagnoseReusedMarkupValues(source: string, component: ComponentDecl, out: AzerothDiagnostic[]): void
{
    // Locals whose initializer IS a markup region. `blankMarkupRegions` replaces each region with
    // a `0` at the region's own offset, so a markup initializer parses as a NumericLiteral whose
    // position is exactly where markup starts in the ORIGINAL source - which is the test.
    const markupLocals = new Set<string>();
    for (const item of component.body)
    {
        if (item.kind !== 'opaque-statements')
        {
            continue;
        }
        const { sourceFile } = parseStatementsSlice(blankMarkupRegions(source, item.start, item.end), item.start);
        for (const statement of sourceFile.statements)
        {
            if (!ts.isVariableStatement(statement))
            {
                continue;
            }
            for (const declaration of statement.declarationList.declarations)
            {
                const initializer = declaration.initializer;
                if (initializer === undefined || !ts.isIdentifier(declaration.name)
                    || !ts.isNumericLiteral(initializer))
                {
                    continue;
                }
                const at = item.start + nodeStart(initializer, sourceFile);
                if (findMarkupStart(source, at) === at)
                {
                    markupLocals.add(declaration.name.text);
                }
            }
        }
    }
    if (markupLocals.size === 0)
    {
        return;
    }

    // PLACEMENTS, not references. Counting every identifier read a name appears in rejected
    // `onClick={() => log(frag)}` beside one placement, `{cond ? frag : frag}` (which places it
    // ONCE), and a `<For>` row parameter that merely shares the name - none of which diverge, all
    // of which compiled before. It also double-counted a single reference when markup was embedded
    // in a hole, so whether the rule fired depended on how TypeScript error-recovered the hole
    // text: an accident, not a rule.
    //
    // A placement is the narrow, decidable thing: a child hole whose ENTIRE expression is the
    // name, which is exactly what inserts the node. Anything else - a ternary, a call, an
    // attribute, a handler - is left alone. That undercounts (a name placed inside markup nested
    // in a hole is not seen), and undercounting is the safe direction: silence, never a false
    // build failure.
    const uses = new Map<string, { start: number; end: number }[]>();
    const countPlacements = (node: MarkupElement | MarkupFragment, shadowed: ReadonlySet<string>): void =>
    {
        // A `let=`/`index=` row name shadows a markup local of the same spelling for the whole
        // subtree, the same way the bind rule trims its own scope - without this, a row parameter
        // that merely shares the name was counted as a placement of the local.
        let inner = shadowed;
        if (node.kind === 'element')
        {
            const introduced = markupBoundNames(node);
            if (introduced.length > 0)
            {
                inner = new Set([...shadowed, ...introduced]);
            }
        }
        for (const child of node.children)
        {
            if (child.kind === 'element' || child.kind === 'fragment')
            {
                countPlacements(child, inner);
                continue;
            }
            if (child.kind !== 'expression')
            {
                continue;
            }
            const name = barePath(child.code);
            if (name === null || !markupLocals.has(name) || inner.has(name))
            {
                continue;
            }
            const at = skipTrivia(source, child.start + 1);
            const list = uses.get(name) ?? [];
            list.push({ start: at, end: at + name.length });
            uses.set(name, list);
        }
    };

    for (const item of component.body)
    {
        if (item.kind === 'markup')
        {
            countPlacements(item.node, new Set<string>());
        }
    }

    for (const [name, found] of uses)
    {
        if (found.length < 2)
        {
            continue;
        }
        // Reported on the SECOND and later placements: the first one is the placement that
        // survives on the client, so the later ones are the ones that vanish.
        for (const use of found.slice(1))
        {
            out.push({
                code: 'azeroth/markup-value-reused',
                // A WARNING, not an error. The divergence is real and measured, but the rule
                // decides it from syntax alone, and on this codebase every syntax-only guess about
                // author intent has eventually refused a valid program. It reports; it does not
                // fail the build.
                severity: 'warning',
                message: '`' + name + '` is a markup value, which is a single element - placing it '
                    + 'more than once renders it twice on the server and once on the client, where '
                    + 'the second placement MOVES the same node. Build the element where each copy '
                    + 'is used, or make `' + name + '` a function and call it at each placement.',
                start: use.start,
                end: use.end
            });
        }
    }
}

/** Imports and module-scope variables visible to every component in the module. */
interface ModuleBindScope
{
    imports: ReadonlySet<string>;
    vars: ReadonlySet<string>;
    shadowed: ReadonlySet<string>;
}

/** Collects value bindings once so diagnostics and builtin calls agree on their origin. */
export function moduleBindScope(source: string, items: readonly ModuleItem[], diagnostics?: AzerothDiagnostic[]): ModuleBindScope
{
    const imports = new Set<string>();
    const vars = new Set<string>();
    const shadowed = new Set<string>();
    const localExports: Array<{ name: string; start: number; end: number }> = [];
    const sourceRegions: Array<{ item: ModuleItem; starts: Set<number> }> = [];
    for (const item of items)
    {
        if (item.kind === 'component')
        {
            vars.add(item.name);
        }
        if (item.kind !== 'opaque')
        {
            continue;
        }
        const { sourceFile, mapPos } = parseStatementsSlice(blankMarkupRegions(source, item.start, item.end), item.start);
        const starts = new Set<number>();
        for (const statement of sourceFile.statements)
        {
            if (diagnostics && ts.isExportDeclaration(statement) && !statement.isTypeOnly
                && !statement.moduleSpecifier && statement.exportClause && ts.isNamedExports(statement.exportClause))
            {
                for (const spec of statement.exportClause.elements)
                {
                    const local = spec.propertyName ?? spec.name;
                    if (!spec.isTypeOnly && ts.isIdentifier(local))
                    {
                        localExports.push({ name: local.text, start: mapPos(nodeStart(local, sourceFile)), end: mapPos(local.end) });
                    }
                }
            }
            if (diagnostics && ts.isExpressionStatement(statement) && ts.isIdentifier(statement.expression))
            {
                // TypeScript parses the keyword of `state n = ...` as a standalone identifier.
                // Only an actual declaration found by the lowerer at this position can match.
                starts.add(nodeStart(statement, sourceFile));
            }
            if (ts.isImportDeclaration(statement) && statement.importClause !== undefined
                && statement.importClause.phaseModifier !== ts.SyntaxKind.TypeKeyword)
            {
                const clause = statement.importClause;
                const addImport = (name: string): void =>
                {
                    imports.add(name);
                    if (BUILTIN_SET.has(name) && ts.isStringLiteral(statement.moduleSpecifier)
                        && literalText(statement.moduleSpecifier) !== 'azerothjs')
                    {
                        shadowed.add(name);
                    }
                };
                if (clause.name !== undefined)
                {
                    addImport(clause.name.text);
                }
                if (clause.namedBindings !== undefined)
                {
                    if (ts.isNamespaceImport(clause.namedBindings))
                    {
                        imports.add(clause.namedBindings.name.text);
                    }
                    else
                    {
                        for (const element of clause.namedBindings.elements)
                        {
                            if (!element.isTypeOnly)
                            {
                                addImport(element.name.text);
                            }
                        }
                    }
                }
            }
            else if (ts.isVariableStatement(statement))
            {
                for (const declaration of statement.declarationList.declarations)
                {
                    collectBoundNames(declaration.name, vars);
                }
            }
            else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement))
                && statement.name !== undefined)
            {
                vars.add(statement.name.text);
            }
        }
        if (starts.size > 0)
        {
            sourceRegions.push({ item, starts });
        }
    }
    if (diagnostics && localExports.length > 0)
    {
        const reactive = new Set<string>();
        for (const { item, starts } of sourceRegions)
        {
            for (const decl of findConstructs(source.slice(item.start, item.end), false, item.start))
            {
                if ((decl.kind === 'state' || decl.kind === 'derived' || decl.kind === 'deferred') && starts.has(decl.start))
                {
                    reactive.add(decl.name);
                }
            }
        }
        for (const { name, start, end } of localExports)
        {
            if (reactive.has(name))
            {
                diagnostics.push({
                    code: 'azeroth/reactive-export', severity: 'error', start, end,
                    message: `Cannot export the reactive value \`${ name }\` by name. Export a reader function immediately after its declaration, for example \`export function readValue() { return ${ name }; }\`.`
                });
            }
        }
    }
    for (const name of vars)
    {
        if (BUILTIN_SET.has(name))
        {
            shadowed.add(name);
        }
    }
    return { imports, vars, shadowed };
}

/**
 * Whether `text` can be written as `x.${text}` - the only spelling `bind:` rewrites. This is a
 * PROPERTY-NAME test, not a standalone-identifier test: after a dot ES5 allows reserved words, so
 * `login.class` is legal and genuinely wires, while a standalone-identifier check called it
 * unspellable and told the author to write an onInput handler instead. Unicode names pass here
 * exactly as they do in the emitted code; an ASCII regex denied those.
 */
function isSpellableField(text: string): boolean
{
    try
    {
        const { sourceFile } = parseExpressionSlice(`_.${ text }`, 0);
        const statement = sourceFile.statements[0];
        if (statement === undefined || !ts.isExpressionStatement(statement))
        {
            return false;
        }
        const expression = ts.isParenthesizedExpression(statement.expression)
            ? statement.expression.expression : statement.expression;
        return ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.name)
            && expression.name.text === text;
    }
    catch (error)
    {
        rethrowParseServerError(error);
        return false;
    }
}

/** `B` in `implements a.B` or `interface I extends a.B`: a member of `a`, not a use of an import named `B`. */
function isDottedHeritageName(id: ts.Identifier): boolean
{
    if (!ts.isQualifiedName(id.parent) || id.parent.right !== id)
    {
        return false;
    }
    let name: ts.Node = id.parent;
    while (ts.isQualifiedName(name.parent))
    {
        name = name.parent;
    }
    return ts.isTypeReferenceNode(name.parent) && ts.isHeritageClause(name.parent.parent);
}

/** Adds every name a binding pattern declares (identifier, object or array pattern) to `into`. */
function collectBoundNames(name: ts.BindingName, into: Set<string>): void
{
    if (ts.isIdentifier(name))
    {
        into.add(name.text);
        return;
    }
    for (const element of name.elements)
    {
        if (element.name !== undefined)
        {
            collectBoundNames(element.name, into);
        }
    }
}

/**
 * The scope surrounding position `pos` in a parsed slice: parameter names of every enclosing
 * function and variable names of every enclosing block, innermost winning. These SHADOW component
 * and module declarations, which is what keeps `(x) => <input bind:value={x} />` resolving to
 * the parameter even when a `state x` exists.
 */
/**
 * The canonical `a.b.c` spelling of an identifier-rooted access chain, or null when the
 * expression is anything else (optional links, computed element access, calls, `this`).
 * Spacing, comments, and line breaks around the dots are erased - they do not change which
 * chain it is. `wrapped` is true when the spelling carries parentheses, non-null assertions,
 * or string-literal bracket access anywhere: those parse to the same chain but DEFEAT the
 * emitter rewrite (it matches bare identifier roots), so a wrapped spelling of even a valid
 * target must be rejected with the plain one.
 */
function canonicalDottedChain(text: string): { canonical: string; wrapped: boolean } | null
{
    try
    {
        const { sourceFile } = parseExpressionSlice(text, 0);
        const statement = sourceFile.statements[0];
        if (statement === undefined || !ts.isExpressionStatement(statement))
        {
            return null;
        }
        let node: ts.Expression = ts.isParenthesizedExpression(statement.expression)
            ? statement.expression.expression : statement.expression;
        let wrapped = false;
        const unwrap = (expression: ts.Expression): ts.Expression =>
        {
            let current = expression;
            while (ts.isParenthesizedExpression(current) || ts.isNonNullExpression(current))
            {
                wrapped = true;
                current = current.expression;
            }
            return current;
        };
        node = unwrap(node);
        const parts: string[] = [];
        for (;;)
        {
            if (ts.isPropertyAccessExpression(node))
            {
                if (node.questionDotToken !== undefined || !ts.isIdentifier(node.name)
                    || node.name.text.length === 0)
                {
                    return null;
                }
                parts.unshift(node.name.text);
                node = unwrap(node.expression);
                continue;
            }
            if (ts.isElementAccessExpression(node))
            {
                const argument = node.argumentExpression;
                const literal = ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument);
                if (node.questionDotToken !== undefined || !literal
                    || !isSpellableField(literalText(argument)))
                {
                    return null;
                }
                wrapped = true;
                parts.unshift(literalText(argument));
                node = unwrap(node.expression);
                continue;
            }
            break;
        }
        if (!ts.isIdentifier(node) || node.text.length === 0)
        {
            return null;
        }
        parts.unshift(node.text);
        return { canonical: parts.join('.'), wrapped };
    }
    catch (error)
    {
        rethrowParseServerError(error);
        return null;
    }
}

function regionScopeAt(sourceFile: ts.SourceFile, pos: number): Map<string, 'param' | 'local'>
{
    const scope = new Map<string, 'param' | 'local'>();
    const declare = (name: ts.BindingName, kind: 'param' | 'local'): void =>
    {
        const names = new Set<string>();
        collectBoundNames(name, names);
        for (const text of names)
        {
            scope.set(text, kind);
        }
    };
    const fromStatements = (statements: readonly ts.Statement[]): void =>
    {
        for (const statement of statements)
        {
            if (ts.isVariableStatement(statement))
            {
                for (const declaration of statement.declarationList.declarations)
                {
                    declare(declaration.name, 'local');
                }
            }
            else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement))
                && statement.name !== undefined)
            {
                scope.set(statement.name.text, 'local');
            }
        }
    };
    const visit = (node: ts.Node): void =>
    {
        if (pos < node.pos || pos >= node.end)
        {
            return;
        }
        if (ts.isSourceFile(node) || ts.isBlock(node) || ts.isModuleBlock(node))
        {
            fromStatements(node.statements);
        }
        else if (ts.isCaseClause(node) || ts.isDefaultClause(node))
        {
            fromStatements(node.statements);
        }
        else if (ts.isSignatureDeclaration(node))
        {
            for (const parameter of node.parameters)
            {
                declare(parameter.name, 'param');
            }
        }
        else if ((ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node))
            && node.initializer !== undefined && ts.isVariableDeclarationList(node.initializer))
        {
            for (const declaration of node.initializer.declarations)
            {
                declare(declaration.name, 'local');
            }
        }
        else if (ts.isCatchClause(node) && node.variableDeclaration !== undefined)
        {
            declare(node.variableDeclaration.name, 'local');
        }
        node.forEachChild(visit);
    };
    visit(sourceFile);
    return scope;
}

function diagnoseDerivedWrites(source: string, component: ComponentDecl, analysis: ReactiveAnalysis, out: AzerothDiagnostic[]): void
{
    const readOnly = new Map(analysis.sources.filter(s => s.kind !== 'state').map(s => [s.name, s.kind]));
    if (readOnly.size === 0)
    {
        return;
    }
    const reactive: ReactiveSources = { names: new Set(analysis.sources.map(s => s.name)), hasProps: analysis.hasProps, paramName: analysis.paramName };

    // Reports each read-only source written in a parsed slice, at the write's own identifier.
    const flag = (sourceFile: ts.SourceFile, mapPos: (p: number) => number, seen: Set<string>): void =>
    {
        traverseReactive(sourceFile, reactive, {
            write: (target) =>
            {
                const kind = readOnly.get(target.text);
                if (kind === undefined || seen.has(target.text))
                {
                    return;
                }
                seen.add(target.text);
                out.push({
                    code: 'azeroth/assign-to-derived',
                    severity: 'error',
                    message: assignToDerivedMessage(target.text, kind),
                    start: mapPos(nodeStart(target, sourceFile)),
                    end: mapPos(target.getEnd())
                });
            }
        });
    };

    // One treatment for a span and for a markup expression, applied recursively. The markup
    // regions of `code` are blanked before the parse, so an `attr={ x }` inside them is never
    // read as the assignment `attr = { x }`; the writes that really are inside that markup come
    // back through its own expressions, each parsed at its module offset.
    const flagCode = (code: string, base: number, seen: Set<string>, asStatements = false): void =>
    {
        const blanked = blankMarkupRegions(code, 0, code.length);
        const { sourceFile, mapPos } = asStatements
            ? parseStatementsSlice(blanked, base)
            : parseExpressionSlice(blanked, base);
        flag(sourceFile, mapPos, seen);
        for (const expr of embeddedMarkupExpressions(code))
        {
            flagCode(expr.code, base + expr.codeStart, seen);
        }
    };

    for (const [start, end] of embeddedSpans(source, component))
    {
        flagCode(source.slice(start, end), start, new Set<string>(), true);
    }
    for (const item of component.body)
    {
        if (item.kind === 'markup')
        {
            for (const expr of collectMarkupExpressions(source, item.node))
            {
                flagCode(expr.code, expr.codeStart, new Set<string>());
            }
        }
    }
}

/**
 * Yields the expressions of every markup region embedded in `code`, each with its offset inside
 * `code`. Scanning stops at the first region that does not parse.
 */
function* embeddedMarkupExpressions(code: string, expression = false): Generator<{ code: string; codeStart: number }>
{
    let pos = 0;
    const search = createMarkupSearch(code, pos, code.length, expression);
    while (pos < code.length)
    {
        const at = search(pos);
        if (at === -1 || at >= code.length)
        {
            return;
        }
        let parsed: { node: MarkupElement | MarkupFragment; end: number };
        try
        {
            parsed = parseMarkup(code, at);
        }
        catch (error)
        {
            rethrowParseServerError(error);
            return;
        }
        yield* collectMarkupExpressions(code, parsed.node);
        pos = parsed.end;
    }
}

/**
 * Yields every embedded expression of a markup tree - attribute values and holes - with the
 * offset of its `code` inside `source`, the string the tree was parsed from.
 */
function* collectMarkupExpressions(source: string, node: MarkupElement | MarkupFragment): Generator<{ code: string; codeStart: number }>
{
    if (node.kind === 'element')
    {
        for (const attr of node.attributes)
        {
            if (attr.value.kind === 'expression')
            {
                // The value is trimmed (a spread has its `...` cut too), so its offset is where
                // that text sits inside the braces.
                const inner = source.indexOf('{', attr.start) + 1;
                yield { code: attr.value.code, codeStart: source.indexOf(attr.value.code, attr.spread ? spreadArgument(source, inner) : inner) };
            }
        }
    }
    for (const child of node.children)
    {
        if (child.kind === 'expression')
        {
            yield { code: child.code, codeStart: child.start + 1 };
        }
        else if (child.kind === 'element' || child.kind === 'fragment')
        {
            yield* collectMarkupExpressions(source, child);
        }
    }
}

/** An expression written in markup, the attribute or spread it is the value of, null for a hole, and what holds it. */
interface WrittenExpression extends Span
{
    attr: MarkupAttribute | null;
    place: Span;
    namespace: MarkupContext | undefined;
}

/** What a walk of markup calls: for each element, and for each expression before those in its own markup. Markup that does not parse goes to `syntax`. */
interface MarkupVisitor
{
    element?: (el: MarkupElement) => void;
    expression?: (written: WrittenExpression) => void;
    syntax?: AzerothDiagnostic[];
}

/**
 * Walks EVERY markup element reachable from `node`: direct children, and markup embedded in
 * expression values (attribute values and holes), re-parsed from the ORIGINAL source so a
 * finding inside `{cond ? <a/> : <b/>}` carries its absolute span. One walker for every
 * markup-level rule, so no rule can quietly cover less markup than another.
 */
export function walkMarkupDeep(source: string, node: MarkupElement | MarkupFragment, visit: MarkupVisitor): void
{
    if (node.kind === 'element')
    {
        visit.element?.(node);
        for (const attr of node.attributes)
        {
            if (attr.value.kind === 'expression')
            {
                const namespace = attributeMarkupContext(node, attr);
                // A `let=` and an `index=` hold a name.
                if (attr.name === null || !isBindingAttr(node.tag, attr.name))
                {
                    visit.expression?.({ ...attrInnerSpan(source, attr), attr, place: { start: attr.start, end: attr.end }, namespace });
                }
                walkEmbeddedMarkup(source, source.indexOf('{', attr.start) + 1, attr.end - 1, visit, namespace, true);
            }
        }
    }
    for (const child of node.children)
    {
        if (child.kind === 'element' || child.kind === 'fragment')
        {
            walkMarkupDeep(source, child, visit);
        }
        else if (child.kind === 'expression')
        {
            visit.expression?.({ start: child.start + 1, end: child.end - 1, attr: null, place: { start: child.start, end: child.end }, namespace: child.namespace });
            walkEmbeddedMarkup(source, child.start + 1, child.end - 1, visit, child.namespace, true);
        }
    }
}

/**
 * Finds and walks any markup regions inside `[start, end)` of the original source.
 * A committed parse error refers to an actual markup span. A speculative parse can
 * instead have encountered TypeScript, so keep looking for the next markup region.
 */
function walkEmbeddedMarkup(source: string, start: number, end: number, visit: MarkupVisitor, namespace?: MarkupContext, expression = false): void
{
    let pos = start;
    const search = createMarkupSearch(source, start, end, expression);
    while (pos < end)
    {
        const at = search(pos);
        if (at === -1 || at >= end)
        {
            return;
        }
        let parsed: { node: MarkupElement | MarkupFragment; end: number };
        try
        {
            parsed = parseMarkup(source, at, namespace);
        }
        catch (error)
        {
            rethrowParseServerError(error);
            if (error instanceof CompileError && error.committed)
            {
                visit.syntax?.push({ code: 'azeroth/syntax', severity: 'error', message: error.message, start: error.offset, end: Math.min(source.length, error.offset + 1) });
                return;
            }
            pos = at + 1;
            continue;
        }
        walkMarkupDeep(source, parsed.node, visit);
        pos = parsed.end;
    }
}

/**
 * JS reserved words that cannot become a binding parameter: emitting `(let) => ...`
 * is a syntax error the author would meet as an opaque build failure.
 */
const RESERVED_BINDING_NAMES: ReadonlySet<string> = new Set([
    'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
    'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for',
    'function', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'null', 'return',
    'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var',
    'void', 'while', 'with', 'yield', 'await'
]);

/** True when `name` can be declared by a binding attribute: a plain, non-reserved identifier. */
function isBindingName(name: string): boolean
{
    return /^[A-Za-z_$][\w$]*$/.test(name) && !RESERVED_BINDING_NAMES.has(name);
}

/**
 * The binding-attribute rules (`let=` / `index=`, vocabulary-gated by tag): the value
 * must be a bare, non-reserved identifier (it becomes a callback parameter), the
 * declared names must be distinct, and the declaration must not compete with a
 * render-callback child, which binds the same names positionally.
 */
function bindingAttrRules(el: MarkupElement, source: string, out: AzerothDiagnostic[]): void
{
    const names: { name: string; attr: MarkupAttribute }[] = [];

    for (const attr of el.attributes)
    {
        if (attr.spread || attr.name === null || !isBindingAttr(el.tag, attr.name))
        {
            continue;
        }
        if (attr.value.kind !== 'expression')
        {
            out.push({
                code: 'azeroth/binding-value',
                severity: 'error',
                message: `'${ attr.name }' declares a subtree name and needs one: write ${ attr.name }={ name }`,
                start: attr.start,
                end: attr.end,
                unreadable: { start: attr.start, end: attr.end }
            });
            continue;
        }
        const { code } = attr.value;
        const name = withoutInvisible(code).trim();
        if (name !== '' && identifierEnd(name, 0) === name.length && !isAsciiName(name))
        {
            const nameStart = source.indexOf(code, attr.start);
            out.push(nonAsciiName({ name, nameStart, nameEnd: nameStart + code.length }));
            continue;
        }
        if (!isBindingName(name))
        {
            out.push({
                code: 'azeroth/binding-value',
                severity: 'error',
                message: `'${ attr.name }' declares a NAME, not an expression - write ${ attr.name }={ someName } `
                    + 'and read it bare in the subtree (a reserved word cannot be a name)',
                start: attr.start,
                end: attr.end,
                unreadable: { start: attr.start, end: attr.end }
            });
            continue;
        }
        names.push({ name, attr });
    }

    if (names.length === 0)
    {
        return;
    }

    const first = names[0];
    const second = names[1];
    if (first !== undefined && second !== undefined && first.name === second.name)
    {
        out.push({
            code: 'azeroth/binding-duplicate-name',
            severity: 'error',
            message: `'let' and 'index' declare the same name '${ second.name }' - the index would shadow the value`,
            start: second.attr.start,
            end: second.attr.end
        });
    }

}

/**
 * A render-callback child does not exist on a tag that declares binding attributes:
 * names are declared with `let=` / `index=`, read bare, and infer their types. A
 * zero-arg thunk child is the plain lazy form and stays legal where no name is declared.
 * The runtime's callback contract is untouched - it is what the binding attrs compile TO,
 * and the manual API; user components keep render-prop children.
 *
 * Beside a declared name the lone function child never receives it, so it is refused at any arity;
 * a <For> child that is not lone is left to for-row-shape, so no child gets two errors.
 *
 * The tag set and the names in the message both come from BINDING_ATTRS, so a tag
 * added to the vocabulary is covered here the same day rather than silently skipped.
 * Returns whether the child was refused.
 */
function callbackChildRule(el: MarkupElement, out: AzerothDiagnostic[], shadowed: boolean): boolean
{
    const declared = BINDING_ATTRS.get(el.tag);
    if (declared === undefined)
    {
        return false;
    }
    const names: { name: string; attr: string }[] = [];
    for (const attr of el.attributes)
    {
        const name = markupBindingName(el.tag, attr);
        if (attr.name !== null && name !== undefined && isBindingName(name))
        {
            names.push({ name, attr: attr.name });
        }
    }
    // A builtin <For> row is judged without the spacing beside it, as the lowerer drops it.
    const lone = loneFunctionChild(el.tag === 'For' && !shadowed ? withoutSpacing(el.children) : el.children);
    const only = el.children.filter(child => !(child.kind === 'text' && child.value.trim() === ''));
    const solo = only[0];
    const takesParams = only.length === 1 && solo !== undefined && solo.kind === 'expression'
        && isRenderCallback(solo.code);
    const child = names.length > 0 && lone !== undefined
        ? lone
        : takesParams && (el.tag !== 'For' || lone !== undefined) ? solo : undefined;
    if (child === undefined)
    {
        return false;
    }
    let message: string;
    if (names.length > 0)
    {
        const bare = names.map(n => `\`${ n.name }\``).join(' and ');
        const declares = names.length === 1
            ? `${ bare }, the name its \`${ names[0]?.attr }=\` declares`
            : `${ names.map(n => `\`${ n.name }\` (${ n.attr }=)`).join(' and ') }, the names it declares`;
        message = `A function child of this <${ el.tag }> does not receive ${ declares }: `
            + `put the markup directly inside <${ el.tag }> and read ${ bare } bare.`;
    }
    else
    {
        const form = [...declared].map(name => `${ name }={ ${ name === 'index' ? 'i' : 'name' } }`).join(' ');
        message = `A render-callback child does not exist on <${ el.tag }>: declare the name with `
            + `\`${ form }\` and read it bare inside, like state.`;
    }
    out.push({
        code: 'azeroth/callback-children-removed',
        severity: 'error',
        message,
        start: child.start,
        end: child.end
    });
    return true;
}

/**
 * `<For>` requires `key`. Its props type declares `key` non-optional and the runtime calls
 * `props.key(item, i)` unconditionally on both the reconcile and the hydrate path, so a keyless
 * `<For>` renders through SSR and then throws "props.key is not a function" the moment the
 * client mounts it - a page that serves and dies. Rejecting it at compile time is what the type
 * already says; a runtime index fallback would be a shim preserving a shape the contract forbids,
 * and index keys silently break row identity on reorder.
 *
 * @internal `azeroth/for-missing-key`
 */
function forKeyRule(el: MarkupElement, out: AzerothDiagnostic[]): void
{
    if (el.tag !== 'For'
        || el.attributes.some(attr => attr.spread || attr.name === 'key'))
    {
        return;
    }
    out.push({
        code: 'azeroth/for-missing-key',
        severity: 'error',
        message: '`<For>` needs a `key`: it tracks rows by key across updates, and without one the '
            + 'page renders on the server and then throws as soon as it mounts. Add '
            + '`key={(item) => item.id}` - any expression that is unique and stable per row.',
        start: el.start,
        end: el.end
    });
}

/**
 * A bare `<Outlet />` lowers to `Outlet()` with no argument, and nothing in that position can
 * reach the layout's own `children` - so the runtime deliberately REFUSES the call rather than
 * render an empty region while the matched leaf silently vanishes. This rule moves that exact
 * refusal to compile time, where every static surface sees it, instead of first render.
 * Any attribute (including a spread) or any child makes the element lower to a props call the
 * runtime accepts, so only the truly bare form is flagged. Two escapes are BY DESIGN, both
 * backstopped by the runtime refusal: a dotted tag (`<Router.Outlet />`) and an aliased import,
 * because those name shapes may be user components the rule cannot see into. A module that
 * imports its OWN `Outlet` from elsewhere is exempt entirely for the same reason.
 */
function bareOutletRule(el: MarkupElement, out: AzerothDiagnostic[]): void
{
    if (el.tag !== 'Outlet' || el.attributes.length > 0)
    {
        return;
    }
    if (el.children.some(child => !(child.kind === 'text' && child.value.trim() === '')))
    {
        return;
    }
    out.push({
        code: 'azeroth/outlet-bare',
        severity: 'error',
        message: 'A bare `<Outlet />` compiles to a call that cannot reach this layout\'s `children`, '
            + 'so the nested route content would silently vanish - the runtime refuses it the moment it '
            + 'renders. Forward the layout\'s own children explicitly: '
            + '`<Outlet children={ props.children } />` or `{ Outlet({ children: props.children }) }`.',
        start: el.start,
        end: el.end
    });
}

/**
 * A `<For>` row is one host element or one function literal, as rows move by element identity.
 * Spacing beside it or a builtin Transition/Portal element child warns; other text is refused.
 */
function forRowRule(el: MarkupElement, source: string, out: AzerothDiagnostic[], shadowed: boolean, refused: boolean): void
{
    if (!ONE_ELEMENT_COMPONENTS.has(el.tag))
    {
        return;
    }
    const real = shadowed
        ? el.children.filter(child => !(child.kind === 'text' && child.value.trim() === ''))
        : withoutSpacing(el.children);
    const solo = real[0];
    const manual = el.tag === 'For' ? loneFunctionChild(shadowed ? el.children : real) : undefined;
    if (real.length === 1 && solo !== undefined && (solo === manual || (solo.kind === 'element' && !solo.isComponent)))
    {
        const spacing = el.children.find(child => child !== solo);
        if (spacing !== undefined && !shadowed && !refused)
        {
            const element = solo.kind === 'element';
            const inside = element ? `<${ solo.tag }>` : 'the element it returns';
            out.push({
                code: 'azeroth/for-row-shape',
                severity: 'warning',
                message: `The spaces beside the ${ element ? inside : 'function' } in this <${ el.tag }> are dropped: `
                    + `${ el.tag === 'For' ? 'a row' : 'its child' } is the ${ element ? 'element' : 'function' } alone. `
                    + `Remove them, or put the space inside ${ inside }${ el.tag === 'For' ? ' or use CSS if it separates the rows' : '' }.`,
                start: spacing.start,
                end: spacing.end
            });
        }
        return;
    }
    const nodes = real.filter(child => child.kind !== 'text');
    const lone = nodes[0];
    const text = real.find(child => child.kind === 'text');
    if (!shadowed && nodes.length === 1 && lone?.kind === 'element' && !lone.isComponent && text !== undefined)
    {
        // Anchored at the text the author wrote, without the line break or indent around it.
        let start = text.start;
        let end = text.end;
        while (start < end && isWhitespace(source[start]))
        {
            start++;
        }
        while (end > start && isWhitespace(source[end - 1]))
        {
            end--;
        }
        // A line break reads as a space; only an invisible character is spelled by code point.
        const quoted = source.slice(start, end)
            .replace(/[ \t\n\f\v\r]+/g, run => run.includes('\n') ? ' ' : run)
            .replace(/(?! )[\p{White_Space}\p{Cc}\p{Cf}]/gu, codePoint);
        const role = el.tag === 'For' ? 'row' : 'child';
        out.push({
            code: 'azeroth/for-row-shape',
            severity: 'error',
            message: `A <${ el.tag }> ${ role } must be exactly one ${ el.tag === 'For' ? 'host ' : '' }element - this ${ role } has `
                + `text beside its <${ lone.tag }>: \`${ quoted }\`. Move the text inside <${ lone.tag }> or remove it: plain `
                + 'spaces beside the element are dropped, but a character reference or any other text is not.',
            start,
            end
        });
        return;
    }
    if (el.tag !== 'For')
    {
        return;
    }

    // Any other expression child is not a row: a function reference renders on the server but
    // throws on the client, and a bare hole beside let= reads a name that only a row element binds.
    const offender = solo ?? el;
    const component = real.length === 1 && solo?.kind === 'element' && !BUILTIN_SET.has(solo.tag) ? solo : null;
    const what = real.length === 0
        ? 'has no element to render'
        : real.length > 1
            ? `renders ${ real.length } children`
            : component !== null
                ? `is <${ component.tag }>, and a component may render any number of nodes`
                : solo?.kind === 'element'
                    ? `is rooted at <${ solo.tag }>, which renders a fragment rather than one element`
                    : 'is not an element';
    const written = component === null ? '' : source.slice(component.start, component.end);
    const shown = written.length > 60 || /[\r\n]/.test(written) ? `<${ component?.tag } ... />` : written;
    out.push({
        code: 'azeroth/for-row-shape',
        severity: 'error',
        message: `A <For> row must be exactly one host element - this row ${ what }. `
            + 'The list reconciler moves rows by element identity, so wrap the row in an element '
            + `(\`<li>\`, \`<div>\`, \`<g>\` inside SVG)${ component === null ? ' and put the control flow inside it.' : `: \`<li>${ shown }</li>\`.` }`,
        start: offender.start,
        end: offender.end
    });
}

/** The GRAMMAR 6.6 host-element rules: uniqueness, the reserved on* namespace, content ownership. */
function hostAttributeRules(el: MarkupElement, out: AzerothDiagnostic[]): void
{
    // Every child the lowerer keeps: the parser already dropped formatting whitespace, so a
    // same-line space or a whitespace reference is content here exactly as it is to h().
    const hasContent = el.children.length > 0;
    const textOwner = isTextValueProperty('value', el.tag)
        ? el.attributes.find(attr => !attr.spread && attr.name !== null && CONTENT_PROPERTIES.has(attr.name))?.name ?? null
        : null;
    // Keyed by the CLAIMED name, mapping to the first spelling (the GRAMMAR uniqueness
    // rule): an expression `bind:p` claims `p`, so `bind:value={v} value="y"` collides
    // here exactly as on a component - without the claim, the static attribute bakes into
    // the cloned template and fights the binding. A handler-form name claims its EVENT
    // TYPE (`onInput`/`onINPUT` denote one event; the client would attach both while
    // string rendering keeps one). Everything else claims its name CASE-FOLDED, because
    // HTML parses host attribute names case-insensitively - `value` and `VALUE` are one
    // parsed attribute. `class:`/`style:` stay composition, not uniqueness.
    const seen = new Map<string, string>();
    for (const attr of el.attributes)
    {
        if (attr.spread || attr.name === null)
        {
            continue;
        }
        // Case-folding IS the event-type claim: every handler-form spelling of one event
        // differs only in case (onInput/onINPUT), so folding the full name collides them
        // without a separate event key. eventType survives only to specialize the message.
        const eventType = hostEventType(attr.name);
        const expressionBind = attr.name.startsWith('bind:') && attr.value.kind === 'expression';
        const claimed = (expressionBind ? attr.name.slice(5) : attr.name).toLowerCase();
        const first = seen.get(claimed);
        if (first !== undefined)
        {
            const bindPair = first.startsWith('bind:') || attr.name.startsWith('bind:');
            out.push({
                code: 'azeroth/duplicate-attr',
                severity: 'error',
                message: first === attr.name
                    ? `Duplicate attribute '${ attr.name }' - render modes disagree on which one wins`
                    : eventType !== null
                        ? `'${ first }' and '${ attr.name }' name the same '${ eventType }' event - the client attaches both while string rendering keeps one, so the modes disagree. Use one spelling.`
                        : bindPair
                            ? `'${ claimed }' has two writers: '${ first }' and '${ attr.name }'. \`bind:${ claimed }\` owns the key and writes back - drop the attribute and seed the bound state instead.`
                            : `'${ first }' and '${ attr.name }' are one parsed attribute - HTML reads host attribute names case-insensitively, so render modes disagree on which wins.`,
                start: attr.start,
                end: attr.end
            });
        }
        else
        {
            seen.set(claimed, attr.name);
        }

        if (attr.name === 'ref' && attr.value.kind !== 'expression')
        {
            out.push({
                code: 'azeroth/ref-value',
                severity: 'error',
                message: '\'ref\' needs an expression value - a callback (`ref={ el => ... }`) or a '
                    + 'createRef box (`ref={ box }`). A bare or string-valued ref can never receive '
                    + 'the element, and the render modes disagree on whether the attribute appears in the document.',
                start: attr.start,
                end: attr.end
            });
        }

        if (attr.name.startsWith('on:'))
        {
            out.push({
                code: 'azeroth/reserved-event-name',
                severity: 'error',
                message: `'${ attr.name }' - the exact-case event form \`on:Type\` is reserved for a future language version; it is not accepted today.`,
                start: attr.start,
                end: attr.end
            });
        }
        else if (isReservedHostAttribute(attr.name))
        {
            out.push({
                code: 'azeroth/reserved-event-name',
                severity: 'error',
                message: reservedHostAttributeMessage(attr.name),
                start: attr.start,
                end: attr.end
            });
        }

        if (CONTENT_PROPERTIES.has(attr.name) && hasContent)
        {
            out.push({
                code: 'azeroth/content-property-children',
                severity: 'error',
                message: contentChildrenMessage(attr.name),
                start: attr.start,
                end: attr.end
            });
        }

        if ((attr.name === 'value' || attr.name === 'bind:value') && isTextValueProperty('value', el.tag) && (hasContent || textOwner !== null))
        {
            out.push({
                code: 'azeroth/content-property-children',
                severity: 'error',
                message: textValueOwnerMessage(hasContent ? 'children' : textOwner as string),
                start: attr.start,
                end: attr.end
            });
        }
    }
}

/**
 * Content the HTML parser reads as text: a `<textarea>` or `<title>` takes text and holes, a
 * raw-text element static text only, and a title has no value.
 */
function textContentRules(el: MarkupElement, out: AzerothDiagnostic[]): void
{
    if (el.namespace === 'math' && el.tag.toLowerCase() === 'annotation-xml' && el.children.some(child => child.kind !== 'text'))
    {
        const encoding = el.attributes.find(attr => attr.spread) ?? annotationEncoding(el);
        if (encoding?.value.kind === 'expression')
        {
            out.push({
                code: 'azeroth/annotation-encoding',
                severity: 'error',
                message: 'Markup inside <annotation-xml> needs a known parsing namespace. Use explicit attributes and omit encoding or provide a literal encoding.',
                start: encoding.start,
                end: encoding.end
            });
        }
    }
    const model = contentModel(el.tag, el.namespace);
    const joined = model === 'escapable-raw-text';
    if (!joined && model !== 'raw-text-parsed')
    {
        return;
    }
    const tag = el.tag.toLowerCase();
    if (model === 'raw-text-parsed' && el.children.length > 0 && el.children.every(c => c.kind === 'text'))
    {
        const message = rawTextParsedRefusal(tag, el.children.map(c => c.value).join(''));
        const first = el.children[0];
        const last = el.children.at(-1);
        if (message !== null && first !== undefined && last !== undefined)
        {
            out.push({ code: 'azeroth/raw-text-content', severity: 'error', message, start: first.start, end: last.end });
        }
    }
    for (const child of el.children)
    {
        if (child.kind === 'text' || (child.kind === 'expression' && joined))
        {
            continue;
        }
        out.push({
            code: joined ? 'azeroth/text-only-content' : 'azeroth/raw-text-content',
            severity: 'error',
            message: joined ? textOnlyChildMessage(tag, child.kind === 'element' ? `<${ child.tag }>` : '<>') : rawTextParsedMessage(tag),
            start: child.start,
            end: child.end
        });
    }
    if (tag !== 'title')
    {
        return;
    }
    for (const attr of el.attributes)
    {
        if (!attr.spread && (attr.name === 'value' || attr.name === 'bind:value'))
        {
            out.push({
                code: 'azeroth/title-value',
                severity: 'error',
                message: titleValueMessage(attr.name),
                start: attr.start,
                end: attr.end
            });
        }
    }
}

/**
 * The GRAMMAR 6.6 component-prop uniqueness rules. Every explicit attribute EMITS a props
 * key; a duplicate would fall to the object literal's last-wins and silently drop author
 * code. A `bind:` claims its value key AND its write-back callback key; exactly ONE
 * authored handler may share that callback key (codegen composes them, write-back first).
 * Markup children emit `children` too, so an explicit children= prop alongside them collides.
 */
function componentPropRules(el: MarkupElement, source: string, out: AzerothDiagnostic[], shadowed: ReadonlySet<string>): void
{
    const emitted = new Set<string>();
    const claim = (key: string, start: number, end: number): void =>
    {
        if (emitted.has(key))
        {
            out.push({
                code: 'azeroth/duplicate-prop',
                severity: 'error',
                message: `Duplicate prop '${ key }' - the later value would silently replace the earlier one`,
                start,
                end
            });
            return;
        }
        emitted.add(key);
    };

    bindingAttrRules(el, source, out);
    const own = shadowed.has(el.tag);
    const refused = callbackChildRule(el, out, own);
    if (!own)
    {
        bareOutletRule(el, out);
    }
    forRowRule(el, source, out, own, refused);
    forKeyRule(el, out);

    for (const attr of el.attributes)
    {
        if (attr.spread || attr.name === null)
        {
            continue;
        }
        const name = attr.name;
        if (attr.value.kind === 'static' || attr.value.kind === 'none')
        {
            claim(name, attr.start, attr.end);
        }
        else if (hostEventType(name) !== null)
        {
            // Claimed in the write-back pass below, where the one-composable exemption lives.
        }
        else if (name.startsWith('bind:'))
        {
            claim(name.slice(5), attr.start, attr.end);
        }
        else
        {
            claim(name, attr.start, attr.end);
        }
    }

    const composable = new Set<string>();
    for (const attr of el.attributes)
    {
        if (!attr.spread && attr.name !== null && attr.name.startsWith('bind:') && attr.value.kind === 'expression')
        {
            const { callback } = bindWriteBack(attr.name.slice(5));
            claim(callback, attr.start, attr.end);
            composable.add(callback);
        }
    }
    for (const attr of el.attributes)
    {
        if (attr.spread || attr.name === null || hostEventType(attr.name) === null || attr.value.kind !== 'expression')
        {
            continue;
        }
        if (composable.has(attr.name))
        {
            composable.delete(attr.name);
            continue;
        }
        claim(attr.name, attr.start, attr.end);
    }

    if (el.children.length > 0 && emitted.has('children'))
    {
        const childrenAttr = el.attributes.find(attr => !attr.spread && attr.name === 'children');
        out.push({
            code: 'azeroth/duplicate-prop',
            severity: 'error',
            message: "Duplicate prop 'children' - the element has markup children AND an explicit children= prop",
            start: childrenAttr?.start ?? el.start,
            end: childrenAttr?.end ?? el.start + el.tag.length + 1
        });
    }
}

/**
 * The value a build-time safety check can judge: a literal, or an expression the constant
 * FOLD will bake into the clone template (`href={'javascript:' + x}` where x folds). The
 * fold's own `evalConstant` decides, so this rule and the fold cannot disagree about what
 * "static" means - and a call expression never folds, which is why `unsafeUrl(...)` stays
 * an expression, reaches the runtime gate branded, and is never flagged here.
 *
 * @internal
 */
function foldedValue(value: MarkupAttribute['value']): string | null
{
    if (value.kind === 'static')
    {
        return value.value;
    }
    if (value.kind !== 'expression')
    {
        return null;
    }
    const folded = evalConstant(value.code);
    return folded === null ? null : String(folded);
}

/**
 * GRAMMAR Mode equivalence for the values the compiler FOLDS: a static tag or attribute is
 * baked into the clone template, which no runtime writer inspects, so a program the SSR
 * gate refuses would still render on the client - and in a `dom`-target build the gated
 * branch is not even emitted. The refusals are therefore applied HERE, at build time, over
 * exactly the values that fold, using the one policy the renderer applies at runtime.
 *
 * Deliberately NOT restated here: the tag-name and attribute-name productions (the markup
 * parser refuses those first), the `on*` reserved namespace and the `ref` value rule (each
 * already has its own rule above). What a static value CAN reach is a URL scheme, `srcdoc`,
 * a refused tag, an executing `<script>`, and a handler-form name given a string - the last
 * being the only one that puts live code in the cloned document.
 *
 * @internal
 */
function renderSafetyRules(el: MarkupElement, out: AzerothDiagnostic[]): void
{
    const tag = el.tag.toLowerCase();
    if (REFUSED_TAGS.has(tag))
    {
        out.push({
            code: 'azeroth/refused-tag',
            severity: 'error',
            message: `${ refusedTagMessage(tag) } (Refused at build time because a folded template reaches the document unchecked.)`,
            start: el.start,
            end: el.start + tag.length + 1
        });
    }
    if (tag === 'script')
    {
        const type = el.attributes.find(attr => !attr.spread && attr.name === 'type');
        // A type the compiler cannot fold is HOISTED out of the template and applied at
        // runtime, where the gate resolves it and judges the real value - so flagging it
        // here would refuse `<script type={ldJson}>`, a program the runtime accepts. Only
        // an ABSENT type, or one that folds to an executing MIME, is judged at build time.
        const dynamicType = type !== undefined && foldedValue(type.value) === null;
        if (!dynamicType && scriptTypeExecutes(type === undefined ? undefined : foldedValue(type.value) ?? undefined))
        {
            out.push({
                code: 'azeroth/executable-script',
                severity: 'error',
                message: executableScriptMessage(),
                start: el.start,
                end: el.start + tag.length + 1
            });
        }
    }

    // A refresh pragma's target: dangerous only in the PAIR, which is why the runtime gate
    // reads a sibling and this one reads the whole element. Folded values only - a dynamic
    // content is hoisted and judged at runtime with its real value, exactly as a dynamic
    // `<script type>` is above.
    if (tag === 'meta')
    {
        const pragma = el.attributes.find(attr => !attr.spread && attr.name?.toLowerCase() === 'http-equiv');
        const content = el.attributes.find(attr => !attr.spread && attr.name?.toLowerCase() === 'content');
        if (pragma !== undefined && content !== undefined)
        {
            const written = foldedValue(content.value);
            const refusal = written === null ? null : refreshRefusal(tag, foldedValue(pragma.value), written);
            if (refusal !== null)
            {
                out.push({
                    code: 'azeroth/unsafe-url',
                    severity: 'error',
                    message: `${ refusal } (Refused at build time because a folded template reaches the document unchecked.)`,
                    start: content.start,
                    end: content.end
                });
            }
        }
    }

    for (const attr of el.attributes)
    {
        if (attr.spread || attr.name === null)
        {
            continue;
        }
        const name = attr.name.toLowerCase();
        // A handler-form name whose value is a STRING is written as an inline event handler
        // content attribute by the clone - the one shape in this set that hands the browser
        // code rather than a URL. An expression value is the legal form and is typed elsewhere.
        // Handler-form is classified on the AUTHORED name: `onClick` is a handler, `onclick`
        // is a reserved name the rule above already refuses. Only the URL checks below fold
        // case, because HTML attribute names are case-insensitive and these are not.
        if (hostEventType(attr.name) !== null && attr.value.kind !== 'expression')
        {
            out.push({
                code: 'azeroth/handler-value',
                severity: 'error',
                message: handlerValueMessage(attr.name, attr.value.kind === 'none' ? 'a bare attribute' : 'string'),
                start: attr.start,
                end: attr.end
            });
            continue;
        }
        const written = foldedValue(attr.value);
        if (written === null)
        {
            continue;
        }
        if (name === 'srcdoc')
        {
            out.push({
                code: 'azeroth/unsafe-url',
                severity: 'error',
                message: srcdocMessage(attr.name),
                start: attr.start,
                end: attr.end
            });
        }
        else if (URL_ATTRIBUTES.has(name) && isExecutableUrl(written, rendersAsImage(tag, name)))
        {
            // The TAG is load-bearing: it is what lets an inline image data URL pass on
            // `<img src>` while the same string is refused on `<a href>`.
            out.push({
                code: 'azeroth/unsafe-url',
                severity: 'error',
                message: executableUrlMessage(attr.name, written),
                start: attr.start,
                end: attr.end
            });
        }
    }
}

/**
 * GRAMMAR two-way binding: `bind:p={lvalue}` REQUIRES an expression. A static or bare
 * `bind:` never binds - the lowerer's value-kind check precedes its bind branch - so on a
 * host it would bake a literal `bind:p` attribute into the document, and on a component
 * it would pass a dead string prop; both are silent authoring corruption.
 */
function bindExpressionRule(el: MarkupElement, out: AzerothDiagnostic[]): void
{
    for (const attr of el.attributes)
    {
        if (attr.spread || attr.name === null || !attr.name.startsWith('bind:') || attr.value.kind === 'expression')
        {
            continue;
        }
        out.push({
            code: 'azeroth/bind-value',
            severity: 'error',
            message: `'${ attr.name }' needs an expression lvalue: \`${ attr.name }={ x }\`. A static or bare bind never binds`
                + (el.isComponent ? '.' : ` - it would emit a literal '${ attr.name }' attribute into the document.`),
            start: attr.start,
            end: attr.end
        });
    }
}

/** Dispatches one element to its name-domain's rule set. */
function markupRuleVisitor(source: string, out: AzerothDiagnostic[], shadowed: ReadonlySet<string>): (el: MarkupElement) => void
{
    return (el) =>
    {
        if (!isTagName(el.tag, el.isComponent))
        {
            const end = el.start + 1 + el.tag.length;
            // TypeScript is shown a call of any value, which gives a function in an attribute or a function child no types.
            const called = loneFunctionChild(el.children) === undefined ? el.attributes.at(-1)?.end ?? end : el.end;
            out.push({
                code: 'azeroth/tag-name',
                severity: 'error',
                message: el.isComponent
                    ? `<${ el.tag }> names no component: one is called by an identifier or a dotted path, such as <Widget> or <Ui.Widget>. A custom element starts with a lower-case letter, as in <my-widget>.`
                    : `<${ el.tag }> is not a tag: the name of an element starts with a letter and holds only letters, digits, \`-\` and \`_\`. A component starts with a capital letter.`,
                start: el.start,
                end,
                ...(el.isComponent && { unreadable: { start: el.start, end: called } })
            });
        }
        bindExpressionRule(el, out);
        // Host-only: a component tag names a function, not an element the browser parses.
        if (!el.isComponent)
        {
            renderSafetyRules(el, out);
        }

        if (el.isComponent)
        {
            componentPropRules(el, source, out, shadowed);
        }
        else
        {
            hostAttributeRules(el, out);
            textContentRules(el, out);
        }
    };
}

/** Flags one element's on* handlers whose value would run at setup, not on the event. */
function setupHandlerRule(out: AzerothDiagnostic[]): (el: MarkupElement) => void
{
    return (el) =>
    {
        for (const attr of el.attributes)
        {
            if (!attr.spread && attr.name !== null && hostEventType(attr.name) !== null &&
                attr.value.kind === 'expression' && isSetupHandler(attr.value.code))
            {
                const handler = attr.value.code.trim();
                out.push({
                    code: 'azeroth/handler-not-function',
                    severity: 'error',
                    message: setupHandlerMessage(handler, attr.name),
                    start: attr.start,
                    end: attr.end
                });
            }
        }
    };
}

/** Walks markup for on* handlers whose value would run at setup, not on the event. */
function diagnoseEventHandlers(source: string, node: MarkupElement | MarkupFragment, out: AzerothDiagnostic[]): void
{
    walkMarkupDeep(source, node, { element: setupHandlerRule(out) });
}

/**
 * The rule set for markup embedded in a TypeScript span: the markup rules plus the setup-handler
 * check. In markup position those two run as separate walks, so only the embedded spans compose
 * them here.
 */
function embeddedRuleVisitor(source: string, out: AzerothDiagnostic[], shadowed: ReadonlySet<string>): (el: MarkupElement) => void
{
    const rules = markupRuleVisitor(source, out, shadowed);
    const handlers = setupHandlerRule(out);
    return (el) =>
    {
        rules(el);
        handlers(el);
    };
}
