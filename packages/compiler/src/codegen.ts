/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * The unified IR backend. Compiles a `.azeroth` module to JavaScript. Each `component` becomes a factory function; opaque
 * regions are copied verbatim; the runtime names used are auto-imported. e.g.
 * `<h1>Count: {count()}</h1>` becomes `h('h1', {}, 'Count: ', () => (count()))`.
 *
 * Inside a component:
 *   - state/derived/effect desugar to createSignal/createMemo/createEffect, and every emitted
 *     expression runs through the R2 rewrite (rewrite.ts): reactive reads/writes become
 *     getter/setter calls.
 *   - The markup output is emitted from ONE IR (the RenderPlan produced by lower.ts) through a single
 *     emitter:
 *       * an element-rooted output emits a MODE-DISPATCHED body (emitUnifiedBody): the IR->h() tree
 *         (emitNode) for SSR string + hydrate, and a hoisted tmpl() clone wired by
 *         firstChild/nextSibling paths for fresh DOM render;
 *       * a fragment-/slot-rooted output emits the IR->h() tree directly;
 *       * markup embedded inside an expression (fallback={<p/>}, {cond ? <a/> : <b/>}) is lowered
 *         (lowerMarkup) and emitted through the same emitNode in `raw` mode (reads left for the single
 *         outer rewrite).
 *     The IR's dependency sets (plus a fallback reactivity heuristic for reads the analysis can't see)
 *     pick per binding between a reactive getter and a set-once value. ONE emitter: clone in the DOM,
 *     serialize for SSR, adopt on hydrate.
 *
 * @see {@link generateModule} - the module emit entry point
 * @internal The compiler's codegen stage; not re-exported from the package's public index.
 */

import { createMarkupSearch, skipTrivia } from './scanner.ts';
import { parseMarkup, CompileError, MAX_MARKUP_DEPTH, markupDepthError } from './markup-parser.ts';
import { isFactoryProp, isBranchPosition, bindWriteBack, canonicalHandlerName, contentModel, hostNamespaceForTag, neutralizeRawText, leadingNewlinePad, escapeCarriageReturns, VOID_ELEMENTS } from 'azerothjs/semantics';
import { isSetupHandler, setupHandlerMessage } from './handler.ts';
import { quoteString, wrapDynamic, isFunctionLiteral, isBareReference, isMemberAccess, isLiteralValue, objectKey, alreadyImports, barePath } from './markup-util.ts';
import { buildLineStarts, locationFor, encodeMappings, type SourceMapV3, type RawSegment } from './sourcemap.ts';
import type { MarkupContext, MarkupElement, MarkupFragment, Span } from './types.ts';
import { parseModule } from './parser.ts';
import { diagnoseModule, moduleBindScope } from './diagnostics.ts';
import { analyzeComponent } from './analyze.ts';
import { lowerComponent, lowerMarkup } from './lower.ts';
import { styleScopeOf } from './style-section.ts';
import { optimize } from './optimize.ts';
import { parseDeclarationSlice, factoryPlan, parseValueEnd } from './ts-slice.ts';
import { RUNTIME_FN, RUNTIME_FN_FIELD_ARRAY, isFactoryItem, LOWERABLE_WORDS } from './keyword-spec.ts';
import { setterName } from './rewrite.ts';
import { MARKER_ROW } from './markers.ts';
import { lowerStatements, lowerExpression, watchDepGetters } from './lower-reactive.ts';
import { renderSources, type ReactiveSources } from './dep.ts';
import type { ComponentDecl } from './ast.ts';
import { htmlTagOf, isTableLiteral, isReactive, type RenderPlan, type TemplateNode, type TemplateElement, type Binding, type TextBinding, type BindBinding, type EventBinding, type ClassBinding, type StyleBinding, type ReactiveExpr, type ComponentBinding, type ComponentChildren, type LetBinding, type PropEntry } from './ir.ts';
import { nodeStart, nodeText, rethrowParseServerError } from './ts-parser.ts';

const RUNTIME_MODULE = 'azerothjs/internal';

/**
 * The compiled-output runtime-contract version this compiler emits against. Every
 * compiled module asserts it at load (`assertRuntimeContract(N)`), so a prebuilt
 * artifact meeting a runtime that speaks a DIFFERENT contract fails with a clear
 * "rebuild with the matching compiler" error instead of undefined behavior. Bump it
 * ONLY when the emit vocabulary or helper semantics change incompatibly; the runtime's
 * RUNTIME_CONTRACT_VERSION (azerothjs/internal) must move with it in lockstep, and a drift
 * spec fails the build if the two disagree.
 */
export const EMITTED_CONTRACT_VERSION = 7;

/** Empty reactive-source set, for compiling markup in module scope (no component state in scope). */
const NO_SOURCES: ReactiveSources = { names: new Set(), hasProps: false };

/**
 * Pre-filter for module-scope lowering, derived from the keyword table so a new keyword is
 * covered by declaring it there. Built from the surface words rather than hand-listed: a
 * region matching none of them holds no lowerable construct and stays verbatim.
 */
const LOWERABLE_WORD_RE = new RegExp(`\\b(?:${ [...LOWERABLE_WORDS].join('|') })\\b`);

/**
 * Renders a keyword's trailing options argument. In dev emission the declared identifier is
 * injected as the primitive's devtools `name`; user-written options are spread after it, so an
 * explicit `with { name }` wins. Outside dev the options pass through untouched (or render empty).
 */
function namedOptions(opts: string | null, name: string, emit: Emit): string
{
    if (!emit.dev)
    {
        return opts !== null ? `, ${ opts }` : '';
    }
    const label = JSON.stringify(name);
    return opts !== null ? `, { name: ${ label }, ...(${ opts }) }` : `, { name: ${ label } }`;
}

/** Result of compiling a `.azeroth` module with the new pipeline. */
export interface CompileResult
{
    code: string;
    map: SourceMapV3 | null;
}

/** Options for {@link generateModule}. */
export interface GenerateOptions
{
    /**
     * Emit for SSR/hydration as well as the client (the default). Set `false` for a
     * CLIENT-ONLY build: each component body emits just the template-clone path, dropping
     * the `isStringMode()/isHydrating()` guard and the entire h()-tree branch - roughly
     * half the compiled output - for apps that never server-render.
     */
    ssr?: boolean;

    /**
     * Dev-server emission: every reactive keyword passes its declared identifier as the
     * primitive's devtools debug name (`state count` -> `createSignal(0, { name: "count" })`),
     * so the inspector labels nodes with the names the user wrote. Off (the default) emits
     * no names - production output is unchanged by this feature existing.
     */
    dev?: boolean;
}

/** Tracks runtime names used and templates hoisted while emitting a module. */
interface Emit
{
    used: Set<string>;
    showHelper: string;
    namespaceHelper: string;
    importsShow: boolean;
    templates: Map<string, string>;

    /** Client-only build: skip the SSR/hydration branch in every component body. */
    clientOnly: boolean;

    /** Dev emission: keyword declarations pass their identifier as the devtools debug name. */
    dev: boolean;
    /**
     * True while emitting markup embedded inside an expression (`emitMarkupExpr`).
     * In this mode the emit helpers leave reads RAW - a single outer
     * `rewriteReactive` (in the enclosing `rewriteExpr`) rewrites the whole
     * projected expression once. The non-idempotent rewrite must not run twice.
     */
    raw: boolean;

    /**
     * How many expression holes deep the markup walk currently is. The parser's cap is per
     * {@link parseMarkup} call and every hole re-enters it at depth 0, so nesting THROUGH holes is
     * bounded here or nowhere - and unbounded, it overflows the stack with an unlocated RangeError.
     */
    holeDepth: number;

    /**
     * Absolute source offset of the OUTERMOST markup region currently being compiled. Nested levels
     * compile a slice of it, so their own offsets are slice-relative and cannot locate anything in the
     * file; this is the one absolute anchor a depth failure inside that recursion can be reported at.
     */
    regionStart: number;

    /**
     * The module's `style { }` class-name map, or null when it has no section. Resolved BEFORE
     * any item is emitted, because the section may sit after the components it styles and every
     * markup class in the module resolves against the one stylesheet.
     */
    classes: Readonly<Record<string, string>> | null;

    /** Builtin names the module imports from elsewhere: those tags keep their children. */
    shadowed: ReadonlySet<string>;
}

/** Interns the clone factory arguments, including the parsing context of a detached root. */
function allocateTemplate(emit: Emit, root: TemplateNode, displaced: TemplateNode[]): string
{
    const html = quoteString(serialize(root, displaced));
    const args = root.kind === 'element' && root.namespace !== undefined && root.namespace !== hostNamespaceForTag(root.tag)
        ? `${ html }, ${ quoteString(root.namespace) }`
        : html;
    const existing = emit.templates.get(args);
    if (existing !== undefined)
    {
        return existing;
    }
    const name = `_tmpl$${ emit.templates.size + 1 }`;
    emit.templates.set(args, name);
    return name;
}

/**
 * Returns an event handler's source text, after REJECTING forms that would run at setup
 * instead of on the event - an assignment, `++`/`--`, or a zero-arg call of a plain
 * reference. Such an expression is not a function, so wiring it as a listener is a compile
 * error; the author must wrap it (`{ () => handler }`). Shares one classifier with
 * diagnoseModule via {@link isSetupHandler}, so the build-time diagnostic and this emit-time
 * guard always agree.
 *
 * @internal
 */
function handlerSource(source: string, handler: Span): string
{
    const code = source.slice(handler.start, handler.end);
    if (isSetupHandler(code))
    {
        throw new CompileError(setupHandlerMessage(code.trim()), handler.start);
    }
    return code;
}

/**
 * The emit entry point: a whole `.azeroth` module to JavaScript plus a source map.
 *
 * Module items are walked in order. Opaque regions are pushed verbatim, so ordinary TS and JS
 * - imports, helpers, types - passes through untouched, and each component is emitted through
 * generateComponent. The runtime names used and the templates hoisted are collected DURING
 * emission, then a single import line and the `const _tmpl$N = tmpl(...)` declarations are
 * prepended.
 *
 * Templates are interned, so identical markup anywhere in the module hoists to one shared
 * constant, and `tmpl` is imported only when at least one exists.
 *
 * Emitted code imports from `azerothjs`: the output is NOT standalone, it needs the runtime.
 *
 * @param source - The module source.
 * @param filename - Used only for the source map's `sources`.
 * @returns The compiled JS and its source map. `map` is null when the module contained no
 *          component at all, since there is nothing component-shaped to map.
 * @throws {CompileError} On malformed markup, or a semantic rule the emitter refuses.
 * @example
 * const { code } = generateModule('component Hi { <h1>hi</h1> }');
 * // code contains: function Hi(props) { ... return _tmpl$1(); }
 *
 * @see {@link parseModule}
 * @internal
 */
export function generateModule(source: string, filename = 'module.azeroth', options: GenerateOptions = {}): CompileResult
{
    // Semantic-validation gate: ANY error-severity diagnostic fails the compile here, before
    // a single line is emitted. generateModule is the one enforcement point, so the Vite
    // plugin and standalone callers reject identical inputs (no silent emit on either path).
    // (diagnoseModule parses internally; malformed-markup parse errors surface here too.)
    const errors = diagnoseModule(source).filter(d => d.severity === 'error');
    if (errors.length > 0)
    {
        const first = errors[0];
        if (first === undefined)
        {
            throw new CompileError('markup parse failed', 0);
        }
        throw new CompileError(`${ first.code }: ${ first.message }`, first.start);
    }

    const module = parseModule(source);
    const style = styleScopeOf(source, module);
    // Internal dispatchers can occur inside authored callbacks and module helpers.
    // Give them an unoccupied name even when an inner scope has a matching binding.
    // TypeScript accepts ASCII identifier characters written as Unicode escapes. Scanning
    // the decoded spelling also covers opaque module code and scopes inside embedded markup.
    const names = source.replace(/\\u(?:\{0*([0-7]?[0-9a-f])\}|00([0-7][0-9a-f]))/gi,
        (_match: string, braced: string | undefined, fixed: string) => String.fromCharCode(parseInt(braced ?? fixed, 16)));
    const usedNames = new Set(names.match(/(?:renderShow|hNS)(?:\$[0-9]+)?/g));
    const helperName = (base: string): string =>
    {
        let name = base;
        for (let i = 1; usedNames.has(name); i++)
        {
            name = `${ base }$${ i }`;
        }
        return name;
    };
    const bindings = moduleBindScope(source, module.items);
    const emit: Emit = { used: new Set(), showHelper: helperName('renderShow'), namespaceHelper: helperName('hNS'), importsShow: bindings.imports.has('Show'), templates: new Map(), clientOnly: options.ssr === false, dev: options.dev === true, raw: false, holeDepth: 0, regionStart: 0, classes: style?.classes ?? null, shadowed: bindings.shadowed };

    interface Piece { outStart: number; sourceStart: number; verbatim: boolean; }
    const pieces: Piece[] = [];
    let out = '';
    const push = (text: string, sourceStart: number, verbatim: boolean): void =>
    {
        pieces.push({ outStart: out.length, sourceStart, verbatim });
        out += text;
    };

    let hadComponent = false;
    for (const item of module.items)
    {
        if (item.kind === 'opaque')
        {
            // Compile any markup in module-scope code too - e.g. a top-level helper `const renderRow
            // = () => <li/>` (possibly shared by several components). No component reactive scope
            // applies here, so reads stay verbatim (NO_SOURCES). Regions with no markup are unchanged
            // and stay verbatim for clean source maps.
            const raw = source.slice(item.start, item.end);
            const projected = projectMarkup(raw, emit, NO_SOURCES, item.start, undefined, false);
            // A module-level "composable" (a plain function using the keywords) lowers here too.
            // Guard on a keyword token so keyword-free module code (imports, types, helpers) stays
            // byte-identical for clean source maps.
            // The marker test is not an optimization: `projectMarkup` emits `__azRow(...)` row
            // markers for a raw-mode <For>, and ONLY the statement lowering strips them. A
            // keyword-free module helper (`const renderRow = (items) => <For .../>`) failed the
            // word test, skipped the strip, and shipped a bare `__azRow(` into the module - a
            // ReferenceError at load. Markers never survive to emitted code.
            if (LOWERABLE_WORD_RE.test(projected) || projected.includes(MARKER_ROW))
            {
                const { code, used } = lowerStatements(projected, NO_SOURCES, item.start);
                for (const name of used)
                {
                    emit.used.add(name);
                }
                push(code, item.start, false);
            }
            else
            {
                push(projected, item.start, projected === raw);
            }
        }
        else if (item.kind === 'style')
        {
            // The section's RAW text goes to the runtime, which derives the same scope from it
            // that the class rewrite already used. Emitting pre-scoped text instead would make
            // the runtime scope it a SECOND time (`.btn_a1_b2`) and silently unstyle the page.
            if (style !== null && item === style.section)
            {
                emit.used.add('registerStyle');
                push(`registerStyle(${ quoteString(style.css) });\n`, item.start, false);
            }
        }
        else
        {
            hadComponent = true;
            // Record one piece per emitted line (from the component's spans) rather than a single
            // coarse piece for the whole component, so the source map is line-accurate.
            const gen = generateComponent(source, item, emit);
            const base = out.length;
            for (const span of gen.spans)
            {
                pieces.push({ outStart: base + span.genOffset, sourceStart: span.sourceOffset, verbatim: false });
            }
            out += gen.code;
        }
    }

    // Nothing to wire if there were no components AND no module-scope markup was compiled.
    if (!hadComponent && emit.used.size === 0 && emit.templates.size === 0)
    {
        return { code: out, map: null };
    }

    // The hoisted template consts call tmpl(), so import it when any exist.
    if (emit.templates.size > 0)
    {
        emit.used.add('tmpl');
    }
    const importLine = buildImport(source, emit);
    const hoisted = emit.templates.size > 0
        ? [...emit.templates].map(([args, name]) => `const ${ name } = tmpl(${ args });`).join('\n') + '\n'
        : '';
    const prefix = importLine + hoisted;
    const code = prefix + out;

    return { code, map: buildSourceMap(code, prefix.length, pieces, source, filename) };
}

/**
 * IR validation (runs after optimize, before any emit). Asserts the Render Plan's structural
 * invariants so a malformed IR can never reach codegen and silently produce wrong output:
 *   - template node ids are unique;
 *   - every binding targets an existing node;
 *   - the target's kind matches the binding (text->hole, component->slot, the rest->element).
 * A violation is a COMPILER bug (not user input), so it throws rather than degrading. Reads/
 * writes (no undefined setter, no derived mutation) are already enforced by the reactive
 * rewrite; this pass guards the template/binding graph.
 *
 * @internal
 */
function validatePlan(plan: RenderPlan): void
{
    const kindById = new Map<number, TemplateNode['kind']>();
    const walk = (node: TemplateNode): void =>
    {
        if (kindById.has(node.id))
        {
            throw new CompileError(`IR validation: duplicate template node id ${ node.id }`, 0);
        }
        kindById.set(node.id, node.kind);
        if (node.kind === 'element' || node.kind === 'fragment')
        {
            for (const child of node.children)
            {
                walk(child);
            }
        }
    };
    walk(plan.template);

    const expected: Record<Binding['kind'], TemplateNode['kind']> =
    {
        text: 'hole',
        attribute: 'element',
        property: 'element',
        event: 'element',
        bind: 'element',
        class: 'element',
        style: 'element',
        spread: 'element',
        ref: 'element',
        component: 'slot'
    };
    for (const binding of plan.bindings)
    {
        const actual = kindById.get(binding.target);
        if (actual === undefined)
        {
            throw new CompileError(`IR validation: ${ binding.kind } binding targets unknown node id ${ binding.target }`, 0);
        }
        if (actual !== expected[binding.kind])
        {
            throw new CompileError(`IR validation: ${ binding.kind } binding targets a '${ actual }' node (expected '${ expected[binding.kind] }')`, 0);
        }
    }
}

/** A generated component's code plus the source-map anchors linking its lines to `.azeroth` offsets. */
interface ComponentEmit { code: string; spans: { genOffset: number; sourceOffset: number }[] }

/** Emits a single component as a factory function, with per-line source-map anchors. */
function generateComponent(source: string, component: ComponentDecl, emit: Emit): ComponentEmit
{
    const analysis = analyzeComponent(source, component, emit.shadowed);
    const lowered = lowerComponent(source, component, analysis, emit.classes, emit.shadowed);
    const plan = lowered === null ? null : optimize(source, lowered);
    if (plan !== null)
    {
        validatePlan(plan);
    }
    const sources: ReactiveSources =
    {
        names: new Set(analysis.sources.map(s => s.name)),
        hasProps: analysis.hasProps,
        paramName: analysis.paramName,
        // Only `state` has a generated setter; `derived` is read-only. The rewrite uses this
        // to reject (rather than mis-emit a setter for) any write to a derived value.
        writable: new Set(analysis.sources.filter(s => s.kind === 'state').map(s => s.name)),
        kinds: new Map(analysis.sources.map(s => [s.name, s.kind])),
        // Destructured signature props (`component Name({ a }: P)`): the rewrite turns a bare `a` into `props.a`.
        propAliases: analysis.propAliases,
        // `form` declarations: a field read `f.name` becomes `f.values().name`, a write `f.name = v` becomes
        // `f.setValue('name', v)` (so `bind:value={f.name}` works); FormApi access (`f.errors()`) is untouched.
        forms: analysis.forms,
        // Array-form `<For>` row variables: `row.name` becomes `row.form.values().name` (through `.form`).
        rowForms: analysis.rowForms
    };

    const lines: string[] = [];
    // Source offset that each emitted line maps back to, so the source map resolves a runtime throw
    // (and the devtools' creation-line attribution) to the construct's REAL `.azeroth` line instead
    // of collapsing the whole component onto its declaration line.
    const lineSrc: number[] = [];
    const line = (code: string, src: number): void =>
    {
        lines.push(code);
        lineSrc.push(src);
    };
    for (const item of component.body)
    {
        if (item.kind === 'state')
        {
            const parsed = parseDeclarationSlice(source, item);
            const init = parsed?.initializer ? projectedSpan(source, parsed.mapPos(nodeStart(parsed.initializer, parsed.sourceFile)), item.valueEnd, sources, emit, true) : 'undefined';
            const typeArg = parsed?.type ? `<${ nodeText(parsed.type, parsed.sourceFile) }>` : '';
            const rawOpts = item.optionsStart !== null && item.optionsEnd !== null ? projectedSpan(source, item.optionsStart, item.optionsEnd, sources, emit, false) : null;
            emit.used.add(RUNTIME_FN.state);
            line(`const [${ item.name }, ${ setterName(item.name) }] = ${ RUNTIME_FN.state }${ typeArg }(${ init }${ namedOptions(rawOpts, item.name, emit) });`, item.nameStart);
        }
        else if (item.kind === 'derived' || item.kind === 'deferred')
        {
            const parsed = parseDeclarationSlice(source, item);
            const init = parsed?.initializer ? projectedSpan(source, parsed.mapPos(nodeStart(parsed.initializer, parsed.sourceFile)), item.valueEnd, sources, emit, true) : 'undefined';
            const rawOpts = item.optionsStart !== null && item.optionsEnd !== null ? projectedSpan(source, item.optionsStart, item.optionsEnd, sources, emit, false) : null;
            const fn = RUNTIME_FN[item.kind];
            emit.used.add(fn);
            line(`const ${ item.name } = ${ fn }(() => (${ init })${ namedOptions(rawOpts, item.name, emit) });`, item.nameStart);
        }
        else if (item.kind === 'form')
        {
            // `form NAME = { ...initial } [with { validate, onSubmit }]` -> a `createForm` declaration:
            // the `= { ... }` value is the form's `initial`, and the `with { ... }` object is spread in to
            // supply `validate`/`onSubmit`. Both go through the reactive rewrite so a `state` read inside
            // them becomes a getter call. Read explicitly for now (NAME.values()/NAME.setValue); the
            // field-access sugar that makes `bind:value={NAME.field}` work is layered on in the rewrite.
            const parsed = parseDeclarationSlice(source, item);
            const initial = parsed?.initializer ? projectedSpan(source, parsed.mapPos(nodeStart(parsed.initializer, parsed.sourceFile)), item.valueEnd, sources, emit, true) : '{}';
            const withObj = item.optionsStart !== null && item.optionsEnd !== null
                ? projectedSpan(source, item.optionsStart, item.optionsEnd, sources, emit, false)
                : null;
            const nameKey = emit.dev ? `name: ${ JSON.stringify(item.name) }, ` : '';
            if (item.isArray)
            {
                // `form NAME[] = { ...blankRow } [with { ... }]` -> a `createFieldArray` declaration: the
                // `= { ... }` value is the BLANK row (wrapped in a `blank` thunk), and the `with { ... }`
                // object supplies validate/validateArray/etc. Read explicitly (NAME.rows()/NAME.append()).
                emit.used.add(RUNTIME_FN_FIELD_ARRAY);
                const config = withObj !== null
                    ? `{ ${ nameKey }blank: () => (${ initial }), ...(${ withObj }) }`
                    : `{ ${ nameKey }blank: () => (${ initial }) }`;
                line(`const ${ item.name } = ${ RUNTIME_FN_FIELD_ARRAY }(${ config });`, item.nameStart);
            }
            else
            {
                emit.used.add(RUNTIME_FN.form);
                const config = withObj !== null ? `{ ${ nameKey }initial: (${ initial }), ...(${ withObj }) }` : `{ ${ nameKey }initial: (${ initial }) }`;
                line(`const ${ item.name } = ${ RUNTIME_FN.form }(${ config });`, item.nameStart);
            }
        }
        else if (isFactoryItem(item))
        {
            // Factory keywords are declaration sugar: `const NAME = createX(...)`, read explicitly
            // (NAME.data()/NAME.items()/NAME(key)). The value and any with-clause expressions still go
            // through the reactive rewrite so a state read inside them becomes a call. factoryPlan owns the
            // shared argument-shape decision (source split / value wrap / trailing options); here we render
            // it as runtime JS, applying the reactive rewrite to the value and the with-clause pieces.
            const parsed = parseDeclarationSlice(source, item);
            const value = parsed?.initializer ? projectedSpan(source, parsed.mapPos(nodeStart(parsed.initializer, parsed.sourceFile)), item.valueEnd, sources, emit, true) : 'undefined';
            // The clause is projected BEFORE the split, so factoryPlan divides TypeScript with no markup
            // in it and each piece is rewritten once.
            const optsText = item.optionsStart !== null && item.optionsEnd !== null
                ? projectMarkup(source.slice(item.optionsStart, item.optionsEnd), emit, sources, item.optionsStart)
                : null;
            const plan = factoryPlan(item.kind, optsText, parsed?.initializer);

            const sourceArg = plan.source !== null ? `() => (${ maybeRewrite(emit, plan.source, sources) }), ` : '';
            const valueArg = plan.wrapValue ? `() => (${ value })` : value;
            const rawTrailing = plan.rest !== null ? maybeRewrite(emit, plan.rest, sources)
                : plan.opts !== null ? maybeRewrite(emit, plan.opts, sources) : null;
            emit.used.add(plan.fn);
            line(`const ${ item.name } = ${ plan.fn }(${ sourceArg }${ valueArg }${ namedOptions(rawTrailing, item.name, emit) });`, item.nameStart);
        }
        else if (item.kind === 'effect')
        {
            const bodyCode = rewriteBody(source, item.bodyStart, item.bodyEnd, sources, emit);
            emit.used.add(RUNTIME_FN.effect);
            // `with { ... }` passes options (e.g. `name`) to createEffect; effect is always auto-tracked.
            const optionsArg = item.optionsStart !== null && item.optionsEnd !== null ? `, ${ projectedSpan(source, item.optionsStart, item.optionsEnd, sources, emit, false) }` : '';
            line(`${ RUNTIME_FN.effect }(() => {${ bodyCode }}${ optionsArg });`, item.start);
        }
        else if (item.kind === 'watch')
        {
            const bodyCode = rewriteBody(source, item.bodyStart, item.bodyEnd, sources, emit);
            emit.used.add(RUNTIME_FN.watch);
            const deps = watchDepGetters(source.slice(item.depsStart, item.depsEnd), sources, true).join(', ');
            const params = item.paramsStart !== null && item.paramsEnd !== null ? source.slice(item.paramsStart, item.paramsEnd) : '';
            const optionsArg = item.optionsStart !== null && item.optionsEnd !== null ? `, ${ projectedSpan(source, item.optionsStart, item.optionsEnd, sources, emit, false) }` : '';
            line(`${ RUNTIME_FN.watch }([${ deps }], (${ params }) => {${ bodyCode }}${ optionsArg });`, item.start);
        }
        else if (item.kind === 'wrapper')
        {
            const bodyCode = rewriteBody(source, item.bodyStart, item.bodyEnd, sources, emit);
            emit.used.add(item.fn);
            line(`${ item.fn }(() => {${ bodyCode }});`, item.start);
        }
        else if (item.kind === 'opaque-statements')
        {
            line(rewriteBody(source, item.start, item.end, sources, emit), item.start);
        }
    }

    const markupItem = component.body.find(i => i.kind === 'markup');
    line(emitOutput(source, plan, sources, emit), markupItem?.start ?? component.start);

    // Carry through any type parameters from a `component Name<T>(...)` signature so the body's `T`
    // references resolve; oxc strips them for the runtime output.
    const typeParams = component.typeParams ? source.slice(component.typeParams.start, component.typeParams.end) : '';
    // Emit the runtime signature with the AUTHOR'S parameter name when it is a plain identifier
    // (`component C(p: T)` -> `function C(p = {})`), so a body reading `p.x` resolves. A destructured
    // pattern uses the same collision-free receiver as its generated property reads.
    // `= {}` so a prop-less call site (`<C/>` lowers to `C()`) still gives the body a props object.
    const paramName = analysis.paramName ?? analysis.propReceiver ?? 'props';

    // The body runs inside a scope of its own. A component is a plain function call, so without
    // this its work belongs to whatever owner is ambient at the call site: a `provideContext` in
    // the body would be visible to every LATER SIBLING component in that scope, and the component's
    // effects would outlive it. `componentScope` attaches to the rendering owner, so a row, a
    // branch, or an enclosing component disposes it without anyone holding a disposer.
    //
    // Wrapping here rather than at the call sites is what keeps this a single integration point:
    // every compiled component gets it, and no emitted call site changes shape.
    emit.used.add('componentScope');
    const capture = Array.from(analysis.propCaptures ?? [], ([name, expr]) => `    const ${ name } = ${ expr };\n`).join('');
    const sig = `function ${ component.name }${ typeParams }(${ paramName } = {})\n{\n${ capture }    return componentScope(() =>\n    {\n`;

    // One source-map anchor per emitted line, keyed to the construct's source offset (the signature
    // maps to the component declaration). Without this the whole body collapses onto one piece and a
    // runtime throw - or the devtools' creation-line attribution - resolves to the wrong `.azeroth` line.
    const rendered = lines.map(l => `    ${ l }`);
    const spans: { genOffset: number; sourceOffset: number }[] = [{ genOffset: 0, sourceOffset: component.start }];
    let pos = sig.length;
    for (let i = 0; i < rendered.length; i++)
    {
        const src = lineSrc[i];
        if (src !== undefined)
        {
            spans.push({ genOffset: pos, sourceOffset: src });
        }
        pos += (rendered[i] ?? '').length + 1; // +1 for the '\n' between lines (join) / before the closing brace
    }
    // Body lines keep their existing indentation and their existing offsets, so every span computed
    // above still points at the right generated column - the wrapper only lengthens `sig`, which
    // the span walk already starts from.
    return { code: `${ sig }${ rendered.join('\n') }\n    });\n}`, spans };
}

/** Emits the component's rendered output via the unified IR-driven emitter. */
function emitOutput(source: string, plan: RenderPlan | null, sources: ReactiveSources, emit: Emit): string
{
    if (plan === null)
    {
        return 'return null;';
    }

    const elementRoot = plan.template.kind === 'element' && !hasFragment(plan.template);

    // Every element-rooted output emits the unified MODE-DISPATCHED body by default -
    // host-only AND control-flow/component slots. The one artifact clones in dom,
    // serializes in string, adopts in hydrate, so it is correct in every mode
    // (target-independent).
    if (elementRoot)
    {
        return emitUnifiedBody(source, plan, sources, emit);
    }

    // Fragment-root / slot-root / element-with-nested-fragment outputs
    // can't clone (no single element root), but are still IR-driven - the mode-aware
    // IR->h() emitter builds in dom, serializes in string, and adopts in hydrate, all
    // through h(): one emitter for top-level output.
    // Parenthesized so a leading newline in the emitted expression cannot trigger ASI
    // (`return` + line break silently becomes `return;`).
    return `return (${ emitNode(source, plan.template, plan, sources, emit) });`;
}

/**
 * True when an element's children are exactly one hole (`<td>{ expr }</td>`).
 * Such a hole needs NO comment anchors: the element itself bounds the content,
 * so the template stays anchor-free and the binding drives the element's
 * textContent directly (bindContent) - one text node instead of two comments
 * plus a marker scan per hole.
 */
function onlyChildHoleOf(node: TemplateNode): TemplateNode | null
{
    if (node.kind !== 'element' || node.children.length !== 1)
    {
        return null;
    }
    const child = node.children[0];
    return child !== undefined && child.kind === 'hole' ? child : null;
}

/**
 * Whether an element's children stay out of the clone's node paths: a `<textarea>` or `<title>`,
 * whose content is one text bindText drives, or a `<noscript>`, whose content is server-only.
 */
function ownsContent(node: TemplateNode): boolean
{
    if (node.kind !== 'element')
    {
        return false;
    }
    const model = contentModel(node.tag, node.namespace);
    return model === 'escapable-raw-text' || model === 'server-only';
}

/** The textareas and titles that hold a hole, outside any server-only content. */
function collectTextElements(node: TemplateNode, into: TemplateElement[]): void
{
    if (node.kind === 'element' && contentModel(node.tag, node.namespace) === 'escapable-raw-text')
    {
        if (node.children.some(child => child.kind === 'hole'))
        {
            into.push(node);
        }
        return;
    }
    if ((node.kind === 'element' && contentModel(node.tag, node.namespace) !== 'server-only') || node.kind === 'fragment')
    {
        for (const child of node.children)
        {
            collectTextElements(child, into);
        }
    }
}

/** The ids of every node inside a `<noscript>`, which the clone neither builds nor binds. */
function collectServerOnly(node: TemplateNode, into: Set<number>, inside = false): void
{
    if (inside)
    {
        into.add(node.id);
    }
    if (node.kind === 'element' || node.kind === 'fragment')
    {
        const below = inside || (node.kind === 'element' && contentModel(node.tag, node.namespace) === 'server-only');
        for (const child of node.children)
        {
            collectServerOnly(child, into, below);
        }
    }
}

/** A bindText call's arguments after the element: merged static text, and each hole's value. */
function textParts(source: string, el: TemplateElement, plan: RenderPlan, sources: ReactiveSources, emit: Emit): string
{
    const parts: string[] = [];
    let text: string | null = null;
    for (const child of el.children)
    {
        if (child.kind === 'text')
        {
            text = (text ?? '') + child.value;
            continue;
        }
        if (text !== null)
        {
            parts.push(quoteString(text));
            text = null;
        }
        if (child.kind === 'hole')
        {
            const binding = plan.bindings.find((b): b is TextBinding => b.kind === 'text' && b.target === child.id);
            parts.push(binding ? exprValue(source, binding.expr, sources, emit) : 'null');
        }
    }
    if (text !== null)
    {
        parts.push(quoteString(text));
    }
    return parts.map(part => `, ${ part }`).join('');
}

/** Collects the ids of holes that are their element's only child. */
function collectOnlyChildHoles(node: TemplateNode, into: Set<number>): void
{
    if (ownsContent(node))
    {
        return;
    }
    const hole = onlyChildHoleOf(node);
    if (hole !== null)
    {
        into.add(hole.id);
        return;
    }
    if (node.kind === 'element' || node.kind === 'fragment')
    {
        for (const child of node.children)
        {
            collectOnlyChildHoles(child, into);
        }
    }
}

/** Emits the template-clone path for a host-only output. */
function emitTemplatePath(source: string, plan: RenderPlan, sources: ReactiveSources, emit: Emit): string
{
    const onlyChildHoles = new Set<number>();
    collectOnlyChildHoles(plan.template, onlyChildHoles);

    const displaced: TemplateNode[] = [];
    const templateName = allocateTemplate(emit, plan.template, displaced);

    const paths = new Map<number, CloneStep[]>();
    computePaths(plan.template, [], paths);

    // Group element bindings by target node. A node with only attribute/event
    // bindings is wired DIRECTLY (setProp + addEventListener) - the tiny-runtime
    // path with no props object or dispatch loop. A node carrying a spread or ref
    // keeps the general bindProps, whose merge/ref semantics are the runtime's job.
    // Component bindings (control-flow / component slots) are collected separately
    // and driven into their co-range via bindSlot.
    // A textarea's or a title's holes are driven together by one bindText on the element, and
    // nothing inside a noscript is built or bound by the clone.
    const textElements: TemplateElement[] = [];
    collectTextElements(plan.template, textElements);
    const serverOnly = new Set<number>();
    collectServerOnly(plan.template, serverOnly);
    const textHoles = new Set<number>(textElements.flatMap(el => el.children.map(child => child.id)));

    const elementBindings = new Map<number, Binding[]>();
    const componentBindings: ComponentBinding[] = [];
    for (const binding of plan.bindings)
    {
        if (binding.kind === 'text' || serverOnly.has(binding.target))
        {
            continue;
        }
        if (binding.kind === 'component')
        {
            componentBindings.push(binding);
            continue;
        }
        const group = elementBindings.get(binding.target) ?? [];
        group.push(binding);
        elementBindings.set(binding.target, group);
    }

    const textBindings = plan.bindings.filter((b): b is TextBinding =>
        b.kind === 'text' && !textHoles.has(b.target) && !serverOnly.has(b.target));
    const boundIds = new Set<number>([
        ...elementBindings.keys(),
        ...textBindings.map(b => b.target),
        ...textElements.map(el => el.id),
        ...componentBindings.map(b => b.target)
    ]);

    // Restore each literal at its authored position before resolving any nested bindings.
    const restore = displaced.map(node =>
    {
        const path = pathExpr(paths.get(node.id) ?? []);
        return node.kind === 'text'
            ? `${ path }.replaceWith(${ quoteString(node.value) });`
            : `{ const holder = ${ path }; holder.replaceWith(holder.content); }`;
    });
    const decls = [...boundIds].map(id => `const ${ nodeVar(id) } = ${ pathExpr(paths.get(id) ?? []) };`);

    const binds: string[] = [];
    for (const [target, group] of elementBindings)
    {
        // Event types a `bind:` on this element already owns. An author handler for the same type
        // is COMPOSED into the write-back rather than registered separately: two registrations for
        // one element+event silently drop one (a duplicate object key on the h()/string path, an
        // overwritten slot in the delegated-handler store on the clone path), and the one that
        // died was always the binding.
        const boundEvents = new Set(group.filter(b => b.kind === 'bind').map(b => b.event));

        if (group.some(b => b.kind === 'spread' || b.kind === 'ref'))
        {
            emit.used.add('bindProps');
            binds.push(`bindProps(${ nodeVar(target) }, { ${ propEntries(source, group, sources, emit).join(', ') } });`);
            continue;
        }
        for (const binding of group)
        {
            if (binding.kind === 'attribute')
            {
                emit.used.add('setProp');
                const value = rewriteExpr(source, binding.expr, sources, emit);
                // Reactive when the analysis sees a dependency (or an explicit reactive flag), the
                // fallback heuristic treats the value as dynamic (a store/imported-signal read the
                // analysis can't see), OR the value is already callable-shaped: a function literal
                // (`prop={ () => expr }`) or a bare reference (`prop={ rowClass }`, `prop={ someSignal }`).
                // Both matter on their own: this is a plain DOM attribute (event handlers are a separate
                // binding kind, already split out before reaching here), so wrapDynamic's own doc comment
                // calls a bare reference here "a signal getter" - the framework's own stated intent.
                // Dependency analysis only sees reads written DIRECTLY in this expression, so it can't see
                // into a function literal's body, and it can't see into whatever a referenced identifier
                // points at; wrapDynamic passes both shapes through unchanged (to avoid double-wrapping),
                // so NEITHER existing signal catches either case on its own. Without this, `resolveReactive`
                // still unwraps the getter inside `setProp`, but only once, at binding time - the attribute
                // is set correctly on first render and then never again, which reads as "the value looks
                // right until you change the state." (A bare reference to a genuinely static value, e.g. a
                // module-level string constant, ends up effect-wrapped for nothing - harmless: the effect
                // just never re-runs, since nothing reactive was read.)
                if (isReactive(binding.expr) || wrapDynamic(value, false) !== value
                    || isFunctionLiteral(value) || isBareReference(value))
                {
                    emit.used.add('createEffect');
                    binds.push(`createEffect(() => setProp(${ nodeVar(target) }, ${ quoteString(binding.name) }, ${ value }));`);
                }
                else
                {
                    binds.push(`setProp(${ nodeVar(target) }, ${ quoteString(binding.name) }, ${ value });`);
                }
            }
            else if (binding.kind === 'property')
            {
                // A literal content property: one set-once property write, the same one the h() path
                // performs, so the clone and SSR/hydrate renders of this artifact agree.
                emit.used.add('setProp');
                binds.push(`setProp(${ nodeVar(target) }, ${ quoteString(binding.name) }, ${ binding.value === true ? 'true' : quoteString(binding.value) });`);
            }
            else if (binding.kind === 'event')
            {
                // Folded into the bind: write-back below when both claim this event - see there.
                if (boundEvents.has(binding.event))
                {
                    continue;
                }
                // bindEvent delegates bubbling event types to one document-level
                // listener (matching the bindProps path); non-bubbling types fall
                // back to a per-element listener inside the helper.
                emit.used.add('bindEvent');
                binds.push(`bindEvent(${ nodeVar(target) }, ${ quoteString(binding.event) }, ${ markupRewrite(emit, handlerSource(source, binding.handler), sources, binding.handler.start) });`);
            }
            else if (binding.kind === 'bind')
            {
                // Two-way: reactively write the DOM property from the state, and write the state back on the
                // control's input/change event.
                emit.used.add('setProp');
                emit.used.add('createEffect');
                emit.used.add('bindEvent');
                binds.push(`createEffect(() => setProp(${ nodeVar(target) }, ${ quoteString(binding.prop) }, ${ bindValue(source, binding, sources, emit) }));`);
                binds.push(`bindEvent(${ nodeVar(target) }, ${ quoteString(binding.event) }, ${ composedBindHandler(source, binding, group, sources, emit) });`);
            }
            else if (binding.kind === 'class')
            {
                // All class sources (static/dynamic/`class:` toggles) merged into one reactive className.
                emit.used.add('setProp');
                emit.used.add('createEffect');
                binds.push(`createEffect(() => setProp(${ nodeVar(target) }, 'class', ${ classCombined(source, binding, sources, emit) }));`);
            }
            else if (binding.kind === 'style')
            {
                emit.used.add('setProp');
                emit.used.add('createEffect');
                binds.push(`createEffect(() => setProp(${ nodeVar(target) }, 'style', ${ styleCombined(source, binding, sources, emit) }));`);
            }
        }
    }
    for (const binding of textBindings)
    {
        // An only-child hole drives its element's content directly (no anchors
        // in the clone); any other hole goes through the anchor-pair scheme.
        if (onlyChildHoles.has(binding.target))
        {
            emit.used.add('bindContent');
            binds.push(`bindContent(${ nodeVar(binding.target) }, ${ exprValue(source, binding.expr, sources, emit) });`);
        }
        else
        {
            emit.used.add('bindHole');
            binds.push(`bindHole(${ nodeVar(binding.target) }, ${ exprValue(source, binding.expr, sources, emit) });`);
        }
    }
    for (const el of textElements)
    {
        emit.used.add('bindText');
        binds.push(`bindText(${ nodeVar(el.id) }${ textParts(source, el, plan, sources, emit) });`);
    }
    for (const binding of componentBindings)
    {
        emit.used.add('bindSlot');
        binds.push(`bindSlot(${ nodeVar(binding.target) }, ${ emitComponentCall(source, binding, sources, emit) });`);
    }

    return [`const _r = ${ templateName }();`, ...restore, ...decls, ...binds, 'return _r;'].join('\n    ');
}

/**
 * Emits a component (or render-row) body as a MODE-DISPATCHED unified output:
 * `if (isStringMode() || isHydrating()) return <IR->h() tree>;`
 * then the dom-mode `tmpl()` clone. The IR->h() tree is mode-aware - the runtime
 * `h()` serializes it in string mode (SSR) and returns adoption descriptors in
 * hydrate mode, so SSR and hydration share ONE emitter and their markers align by
 * construction. Only a fresh dom render takes the clone path. The module-level
 * `tmpl()` const is inert until cloned, so the non-dom branch never reaches it.
 */
function emitUnifiedBody(source: string, plan: RenderPlan, sources: ReactiveSources, emit: Emit): string
{
    // Client-only build: no mode dispatch, no h()-tree branch - just the clone.
    if (emit.clientOnly)
    {
        return emitTemplatePath(source, plan, sources, emit);
    }
    emit.used.add('isStringMode');
    emit.used.add('isHydrating');
    const adoptOrSerialize = emitNode(source, plan.template, plan, sources, emit);
    const clone = emitTemplatePath(source, plan, sources, emit);
    return `if (isStringMode() || isHydrating())\n    {\n        return (${ adoptOrSerialize });\n    }\n    ${ clone }`;
}

/**
 * Emits a control-flow / component invocation from its IR binding:
 * `Tag({ get prop() {...}, get children() {...} })`, following the getter-object
 * prop contract. Built-ins are
 * auto-imported; user components rely on the source's own import.
 */
function emitComponentCall(source: string, binding: ComponentBinding, sources: ReactiveSources, emit: Emit): string
{
    const frameworkShow = binding.tag === 'Show' && !emit.shadowed.has(binding.tag);
    if (binding.builtin && (binding.tag !== 'Show' || frameworkShow))
    {
        emit.used.add(binding.tag);
    }

    // A bind: entry synthesizes a write-back callback; an authored callback prop may share
    // its key. Both must survive under ONE accessor (an object literal would let the later
    // one silently win), so the bind branch composes them - write-back FIRST, matching the
    // element path's composedBindHandler - and the event branch skips the folded entries.
    const bindCallbackNames = new Set<string>(binding.props
        .filter((prop): prop is Extract<PropEntry, { kind: 'bind' }> => prop.kind === 'bind')
        .map(prop => bindWriteBack(prop.prop).callback));

    const parts: string[] = [];
    for (const prop of binding.props)
    {
        if (prop.kind === 'spread')
        {
            parts.push(`...${ rewriteExpr(source, prop.expr, sources, emit) }`);
        }
        else if (prop.kind === 'static')
        {
            parts.push(`${ objectKey(prop.name) }: ${ prop.value === true ? 'true' : quoteString(prop.value) }`);
        }
        else if (prop.kind === 'event')
        {
            if (bindCallbackNames.has(prop.name))
            {
                continue;
            }
            const handler = markupRewrite(emit, handlerSource(source, prop.handler), sources, prop.handler.start);
            // objectKey because the classifier admits any non-lowercase third character, so an
            // authored name like `on-retry` must emit as a QUOTED accessor, not invalid JS.
            // Parens guard against ASI when the user-authored handler starts on its own line.
            parts.push(`get ${ objectKey(prop.name) }() { return (${ handler }); }`);
        }
        else if (prop.kind === 'bind')
        {
            // `bind:value={state}` -> a reactive value getter PLUS the write-back callback the component
            // calls with the new value (`onInput`/`onChange`, the native event name). The callback receives
            // the value directly (not a DOM event), and the `state = $value` assignment is run through the
            // reactive rewrite so it becomes the state's setter - a non-writable target is rejected there.
            const bound = source.slice(prop.expr.start, prop.expr.end);
            const value = markupRewrite(emit, bound, sources, prop.expr.start);
            const writeBack = `($event) => ${ markupRewrite(emit, `${ bound } = $event`, sources, prop.expr.start) }`;
            const callbackName = bindWriteBack(prop.prop).callback;
            const authored = binding.props
                .filter((entry): entry is Extract<PropEntry, { kind: 'event' }> =>
                    entry.kind === 'event' && entry.name === callbackName)
                .map(entry => authoredCall(source, entry.handler, sources, emit));
            const handler = authored.length === 0
                ? writeBack
                : `($event) => { (${ writeBack })($event); ${ authored.join('; ') }; }`;
            parts.push(`get ${ objectKey(prop.prop) }() { return (${ value }); }`);
            parts.push(`get ${ objectKey(callbackName) }() { return (${ handler }); }`);
        }
        else
        {
            const value = rewriteExpr(source, prop.expr, sources, emit);
            if (isFactoryProp(binding.tag, prop.name))
            {
                // A factory prop (`fallback`) is a function the component invokes - for
                // ErrorBoundary with `(error, reset)`, for Routes with no args. If the author
                // already wrote a function, pass it THROUGH; wrapping it in `() => (...)` would
                // make the component's `fallback(error, reset)` call hit the wrapper and discard
                // the arguments. A bare markup value (`fallback={<p/>}`) is wrapped so it stays lazy.
                const raw = source.slice(prop.expr.span.start, prop.expr.span.end).trim();
                // A branch fallback that is neither an arrow nor plain markup is a hole in the branch.
                const factory = !emit.shadowed.has(binding.tag) && isBranchPosition(binding.tag, prop.name) && raw[skipTrivia(raw, 0)] !== '<'
                    ? `() => [${ exprValue(source, prop.expr, sources, emit) }]`
                    : `() => (${ value })`;
                parts.push(`${ objectKey(prop.name) }: ${ isFunctionLiteral(raw) ? value : factory }`);
            }
            else
            {
                parts.push(`get ${ objectKey(prop.name) }() { return (${ value }); }`);
            }
        }
    }

    if (binding.children !== null)
    {
        // Binding names (`let=`/`index=`) are reactive GETTERS at runtime but read as VALUES in
        // markup - thread them into the child's rewrite as rowItems so `item.name` emits
        // `item().name`. Scoped to THIS child's emission: an identically named binding elsewhere
        // in the component is untouched. They arrive on a render child (the clone row path) or
        // on markup children.
        const lets = binding.children.kind !== 'dynamic' ? binding.children.lets : undefined;
        const letChild = lets !== undefined && lets.length > 0 ? binding.children : null;
        const childSources = letChild !== null
            ? letSources(source, lets ?? [], sources)
            : sources;
        const childValue = emitChildrenValue(source, binding.children, childSources, emit);
        // In RAW mode the rewrite is deferred to the enclosing pass, which walks plain text with
        // no IR - so the binding-name knowledge crosses the boundary as a `__azRow(...)` marker
        // the walk recognizes and the rewrite strips. Recognition is by this reserved marker,
        // never by a tag name: For is public manual API a user may call with getter-style reads.
        const wrapped = emit.raw && letChild !== null ? `${ MARKER_ROW }(${ childValue })` : childValue;
        // Parens are load-bearing: a children expression starting on the line after the
        // opening brace would otherwise emit `return` + newline, which ASI silently turns
        // into `return;` - children becomes undefined and <For> crashes at runtime.
        parts.push(`get children() { return (${ wrapped }); }`);
    }

    if (frameworkShow)
    {
        emit.used.add('renderShow');
        // A callback parameter may shadow the module's Show. Resolve the actual function
        // in the dispatcher before opting the framework builtin into stable branch selection.
        return parts.length === 0 ? `${ emit.showHelper }(Show)` : `${ emit.showHelper }(Show, { ${ parts.join(', ') } })`;
    }
    return parts.length === 0 ? `${ binding.tag }()` : `${ binding.tag }({ ${ parts.join(', ') } })`;
}

/**
 * Emits a component's `children` value from the lowered {@link ComponentChildren}:
 * a render function (clonable row -> a `tmpl()` clone factory; pass-through ->
 * the arrow verbatim), a dynamic `{expr}` thunk, or a markup children list built
 * with h() from the IR.
 */
function emitChildrenValue(source: string, children: ComponentChildren, sources: ReactiveSources, emit: Emit): string
{
    if (children.kind === 'dynamic')
    {
        return `() => (${ rewriteExpr(source, children.expr, sources, emit) })`;
    }
    if (children.kind === 'render')
    {
        // A clonable sub-plan (A1) -> a row factory that clones + wires the row;
        // Each binding has its own dependency analysis within the parameter scope.
        if ('template' in children.body)
        {
            // The captured param span already includes its parens when present
            // (`(i)` or a bare `i`), so emit it verbatim - don't re-wrap. Binding-attr
            // rows have no source arrow: the params are the declared names, in the
            // runtime order (value, then index; `_` fills an index-only value slot).
            const param = children.lets !== undefined && children.lets.length > 0
                ? letParamList(source, children.lets)
                : children.param ? source.slice(children.param.start, children.param.end) : '()';
            // Inside embedded markup (raw mode) a tmpl() clone can't live in an
            // expression, so emit the row via h() (the outer rewrite handles its
            // reads). Otherwise emit the mode-dispatched clone row.
            if (emit.raw)
            {
                return `${ param } => (${ emitNode(source, children.body.template, children.body, sources, emit) })`;
            }
            const scoped = children.param === null ? sources : renderSources(sources, param);
            return `${ param } => { ${ emitUnifiedBody(source, children.body, scoped, emit) } }`;
        }
        // Pass-through: the body span is the whole arrow (`(i) => ...`); emit verbatim.
        return rewriteExpr(source, children.body, sources, emit);
    }
    // Markup children with declared binding names (`let=`/`index=`): the thunk becomes
    // the runtime's value callback. Reads inside the plan are already rewritten through
    // rowItems, so a declared name reads like state.
    const lets = children.lets;
    if (lets !== undefined && lets.length > 0)
    {
        return `${ letParamList(source, lets) } => ${ emitMarkupChildren(source, children.plan, sources, emit) }`;
    }

    // Markup children: a thunk returning the node(s), built with h() from the IR.
    return `() => ${ emitMarkupChildren(source, children.plan, sources, emit) }`;
}

/**
 * The parameter list a binding-attr callback declares, in the runtime order: value,
 * then index, with `_` occupying an index-only For's value slot.
 */
function letParamList(source: string, lets: readonly LetBinding[]): string
{
    const value = lets.find(entry => entry.role === 'value');
    const index = lets.find(entry => entry.role === 'index');
    const params = [
        value ? source.slice(value.span.start, value.span.end).trim() : '_',
        ...(index ? [source.slice(index.span.start, index.span.end).trim()] : [])
    ];
    return `(${ params.join(', ') })`;
}

/**
 * The identifier names declared by binding attributes, merged with any outer rowItems so
 * nesting composes so nested Fors see both rows. Each span is a
 * bare identifier (`let={ item }` -> `item`); diagnoseModule rejects anything else.
 */
function letSources(source: string, lets: readonly LetBinding[], sources: ReactiveSources): ReactiveSources
{
    const rowItems = new Set(sources.rowItems);
    const locals = new Set(sources.locals);
    for (const entry of lets)
    {
        const lead = /^\s*([A-Za-z_$][\w$]*)/.exec(source.slice(entry.span.start, entry.span.end));
        if (lead?.[1] !== undefined)
        {
            rowItems.add(lead[1]);
            locals.delete(lead[1]);
        }
    }
    return { ...sources, rowItems, locals };
}

/**
 * Emits a markup children plan (a `fragment` of children) as an h()-built value:
 * a single non-hole child directly, otherwise an array of children. Each child is emitted with
 * {@link emitNode} (elements -> h(), holes -> reactive thunks, slots ->
 * component calls), so nested control flow composes.
 */
function emitMarkupChildren(source: string, plan: RenderPlan, sources: ReactiveSources, emit: Emit): string
{
    const root = plan.template;
    const children = root.kind === 'fragment' ? root.children : [root];
    const items = children.map(child => emitNode(source, child, plan, sources, emit));
    const solo = items[0];
    // A sole hole stays an array item, or resolving the children would read it once.
    return items.length === 1 && solo !== undefined && children[0]?.kind !== 'hole' ? solo : `[${ items.join(', ') }]`;
}

/**
 * Emits a single template node as an h()-built VALUE expression (from the IR):
 * static text -> a quoted string, a `hole` -> its reactive/static binding value,
 * a `slot` -> its component call, an `element` -> `h('tag', { props }, ...kids)`,
 * a `fragment` -> an array. Used for component markup children, where building
 * with h() (rather than cloning) keeps the emitter simple; the clone wins are on
 * the top-level skeleton and render-fn rows.
 */
function emitNode(source: string, node: TemplateNode, plan: RenderPlan, sources: ReactiveSources, emit: Emit): string
{
    if (node.kind === 'text')
    {
        return quoteString(node.value);
    }
    if (node.kind === 'hole')
    {
        const binding = plan.bindings.find((b): b is TextBinding => b.kind === 'text' && b.target === node.id);
        return binding ? exprValue(source, binding.expr, sources, emit) : 'null';
    }
    if (node.kind === 'slot')
    {
        const binding = plan.bindings.find((b): b is ComponentBinding => b.kind === 'component' && b.target === node.id);
        return binding ? emitComponentCall(source, binding, sources, emit) : 'null';
    }
    if (node.kind === 'fragment')
    {
        return `[${ node.children.map(child => emitNode(source, child, plan, sources, emit)).join(', ') }]`;
    }

    // Element -> h('tag', { static attrs + dynamic bindings }, ...children).
    const namespace = node.namespace;
    const explicit = namespace !== undefined && (namespace !== 'html' || hostNamespaceForTag(node.tag) !== 'html');
    const helper = explicit ? emit.namespaceHelper : 'h';
    emit.used.add(explicit ? 'hNS' : 'h');
    const host = explicit ? `${ quoteString(namespace) }, ${ quoteString(node.tag) }` : quoteString(node.tag);
    const group = plan.bindings.filter(b => b.target === node.id && b.kind !== 'text' && b.kind !== 'component');
    const props =
    [
        ...node.attrs.map(a => `${ objectKey(a.name) }: ${ a.value === true ? 'true' : quoteString(a.value) }`),
        ...propEntries(source, group, sources, emit)
    ];
    const model = contentModel(node.tag, node.namespace);
    // A compiled static data block has the same textContent whether a row constructs
    // it eagerly or the browser parses its template. Public h() still takes authored text.
    const logicalChildren = htmlTagOf(node) === 'table'
        ? node.children.flatMap(child => child.kind === 'element' && child.cloneOnlyGroup ? child.children : [child])
        : node.children;
    const childItems = model === 'raw-text' && node.children.length > 0
        ? [quoteString(neutralizeRawText(node.tag, staticChildText(node)))]
        : logicalChildren.map(child => emitNode(source, child, plan, sources, emit));
    // A noscript's content is built only to serialize or hydrate it, so a client render never
    // loads an image or runs a ref or a component inside it.
    if (childItems.length > 0 && model === 'server-only')
    {
        emit.used.add('isStringMode');
        emit.used.add('isHydrating');
        return `${ helper }(${ host }, { ${ props.join(', ') } }, ...(isStringMode() || isHydrating() ? [${ childItems.join(', ') }] : []))`;
    }
    const args = [host, `{ ${ props.join(', ') } }`, ...childItems];
    return `${ helper }(${ args.join(', ') })`;
}

/**
 * Lowers `code`'s nested keywords and rewrites its reactive reads to getter/setter calls - UNLESS
 * we are emitting embedded markup (`emit.raw`), where the enclosing `rewriteExpr` does the single
 * rewrite (the rewrite is not idempotent, so it must run exactly once).
 */
function maybeRewrite(emit: Emit, code: string, sources: ReactiveSources, offset = 0): string
{
    if (emit.raw)
    {
        return code;
    }
    const { code: out, used } = lowerExpression(code, sources, offset);
    for (const name of used)
    {
        emit.used.add(name);
    }
    return out;
}

/**
 * The emitted text of a span that may hold markup - a declaration value, a `with { ... }` clause, an
 * effect's options: the markup is compiled where it stands and the whole span is rewritten once.
 * A declaration value (`valueOnly`) is cut where the TypeScript parser ends the first declarator's
 * initializer, so a terminator, trailing trivia and any second declarator stay out; markup-bearing
 * text the parser cannot read as one expression is kept whole, so it stays loud downstream.
 */
function projectedSpan(source: string, start: number, end: number, sources: ReactiveSources, emit: Emit, valueOnly: boolean): string
{
    const raw = source.slice(start, end);
    const projected = projectMarkup(raw, emit, sources, start);
    if (!valueOnly)
    {
        return maybeRewrite(emit, projected, sources, start);
    }
    const { end: valueEnd, dirty } = parseValueEnd(projected);
    const value = dirty && projected !== raw ? projected.trimEnd() : projected.slice(0, valueEnd);
    return maybeRewrite(emit, value, sources, start);
}

/**
 * One markup expression at `offset`: nested markup compiled, keywords lowered, reads rewritten.
 * Every markup-expression writer goes through here, so the clone and h() paths emit the same text.
 */
function markupRewrite(emit: Emit, code: string, sources: ReactiveSources, offset: number, namespace?: MarkupContext): string
{
    return maybeRewrite(emit, projectMarkup(code, emit, sources, offset, namespace), sources, offset);
}

/** The rewritten source of a binding expression. */
function rewriteExpr(source: string, expr: ReactiveExpr, sources: ReactiveSources, emit: Emit): string
{
    return markupRewrite(emit, source.slice(expr.span.start, expr.span.end), sources, expr.span.start, expr.namespace);
}

/**
 * Rewrites a run of body statements (opaque statements, an effect body): first compiles any markup
 * EMBEDDED in them - e.g. a `const renderRow = () => <li/>` helper - through the unified emitter, then
 * applies the reactive read/write rewrite once over the whole result. This is the statement-level
 * analogue of {@link rewriteExpr}, so markup is compiled wherever it appears in a component, not only
 * in the top-level output.
 */
function rewriteBody(source: string, start: number, end: number, sources: ReactiveSources, emit: Emit): string
{
    const projected = projectMarkup(source.slice(start, end), emit, sources, start, undefined, false);
    if (emit.raw)
    {
        return projected;
    }
    const { code, used } = lowerStatements(projected, sources, start);
    for (const name of used)
    {
        emit.used.add(name);
    }
    return code;
}

/** A reactive binding emits a getter; a static (depless) one emits a value. */
function exprValue(source: string, expr: ReactiveExpr, sources: ReactiveSources, emit: Emit): string
{
    const rewritten = rewriteExpr(source, expr, sources, emit);
    if (emit.raw)
    {
        // Embedded-markup (raw) mode: this hole sits in markup returned from a BLOCK-bodied
        // render callback (or another expression), where the dep analysis can't see which reads
        // are reactive and the reactive read-rewrite runs on the OUTER expression AFTER this. A
        // bare hole would be rewritten to a one-shot `tick()` and never update. Wrap it in a getter
        // so a reactive read stays fine-grained; h() calls the getter either way, so a static read
        // (a row param) is still correct. A function/collection literal is already the right shape.
        const t = rewritten.trim();
        return isLiteralValue(t) ? rewritten : `() => (${ rewritten })`;
    }
    // isReactive covers reads the dep analysis can SEE (component sources) plus the
    // explicit reactive flag. For the rest, fall back to a conservative reactivity heuristic so a
    // computed expression the analysis CAN'T see (a store read like `counter.count()`,
    // an imported signal) is still wrapped reactive - matching how h() handles a
    // dynamic value. A bare getter / fn-literal / collection stays verbatim (bindHole and h()
    // handle a function value reactively).
    return isReactive(expr) ? `() => (${ rewritten })` : wrapDynamic(rewritten, false);
}

/** The bound state read for a `bind:` directive (`state()` after the reactive rewrite). */
function bindValue(source: string, binding: BindBinding, sources: ReactiveSources, emit: Emit): string
{
    return markupRewrite(emit, source.slice(binding.expr.start, binding.expr.end), sources, binding.expr.start);
}

/**
 * The write-back handler for a `bind:` directive: `($event) => state = $event.target.<prop>`. The
 * assignment is run through the reactive rewrite, so it becomes the state's setter call - and a
 * non-writable target (a `derived`) is rejected there with a precise error.
 */
function bindHandler(source: string, binding: BindBinding, sources: ReactiveSources, emit: Emit): string
{
    const target = source.slice(binding.expr.start, binding.expr.end);
    // `value` on a MULTIPLE select is a SET, and `$event.target.value` reports only the first
    // selected option - a user ADDING a selection collapsed the whole set to one entry and
    // corrupted `string[]` state to a string.
    //
    // The discrimination is `selectedOptions`, NOT `multiple`. `multiple` is a real reflected
    // property on `<input type="email">` and `<input type="file">`, where `selectedOptions` does
    // not exist - keying on it made every keystroke in such an input throw
    // "Array.prototype.map called on null or undefined" and left the binding dead. Only
    // HTMLSelectElement has `selectedOptions`, so it is the precise "is this a select" test, and
    // a single select still falls through to `.value`. (It does NOT make `<input type="file">`
    // bind usefully - `.value` there is a fake path the reactive echo cannot write back. That
    // input is not a supported bind:value target.) The check is emitted for every bind:value
    // because the binding does not carry its element's tag.
    //
    // `[].map`, never `Array.prototype.map`: the emitted text is spliced into USER scope and then
    // run through the reactive rewrite, so a component with `state Array` rewrote it to
    // `Array().prototype.map` and a module-scope `import { Array }` silently redirected it. An
    // array literal introduces no name to capture.
    const read = binding.prop === 'value'
        ? '($event.target.selectedOptions && $event.target.multiple'
            + ' ? [].map.call($event.target.selectedOptions, function (o) { return o.value; })'
            + ' : $event.target.value)'
        : `$event.target.${ binding.prop }`;
    return `($event) => ${ markupRewrite(emit, `${ target } = ${ read }`, sources, binding.expr.start) }`;
}

/** The call of an authored handler after a write-back. Like any handler it may be null, undefined or false for none. */
function authoredCall(source: string, span: Span, sources: ReactiveSources, emit: Emit): string
{
    const raw = handlerSource(source, span);
    const handler = markupRewrite(emit, raw, sources, span.start);
    if (isFunctionLiteral(raw))
    {
        return `(${ handler })($event)`;
    }
    const path = raw.includes('/') ? barePath(raw) ?? '' : raw;
    const dot = path.lastIndexOf('.');
    if (dot !== -1 && isBareReference(path))
    {
        // A prop may hold false, which no call allows for. It is read once: a getter may be behind it.
        const object = markupRewrite(emit, path.slice(0, dot), sources, span.start);
        return `{ const $handler = ${ handler }; if ($handler) { $handler.call(${ object }, $event); } }`;
    }
    return isMemberAccess(raw) ? `(${ handler })?.($event)` : `((${ handler }) || (() => {}))($event)`;
}

/**
 * The write-back for a `bind:` directive, with any author handler for the SAME event folded in.
 * `<input bind:value={draft} onInput={announce} />` is an ordinary thing to write - bind the
 * field, and do something else on each keystroke - and both must survive.
 *
 * The write-back runs FIRST so the author's handler observes the state the user just produced,
 * not the previous one.
 */
function composedBindHandler(
    source: string, binding: BindBinding, group: readonly Binding[], sources: ReactiveSources, emit: Emit
): string
{
    const writeBack = bindHandler(source, binding, sources, emit);
    const authored = group.filter((entry): entry is EventBinding =>
        entry.kind === 'event' && entry.event === binding.event);

    if (authored.length === 0)
    {
        return writeBack;
    }

    const calls = authored
        .map(entry => authoredCall(source, entry.handler, sources, emit))
        .join('; ');
    return `($event) => { (${ writeBack })($event); ${ calls }; }`;
}

/**
 * Builds the merged class string for a {@link ClassBinding}:
 * `[<base>, <dynamic>, (<cond>) ? '<name>' : '', ...].filter(Boolean).join(' ')`. The base is a static
 * literal; the dynamic and each toggle condition are run through the reactive rewrite.
 */
function classCombined(source: string, binding: ClassBinding, sources: ReactiveSources, emit: Emit): string
{
    const parts: string[] = [];
    if (binding.base !== null)
    {
        parts.push(quoteString(binding.base));
    }
    if (binding.dynamic !== null)
    {
        parts.push(markupRewrite(emit, source.slice(binding.dynamic.start, binding.dynamic.end), sources, binding.dynamic.start));
    }
    for (const toggle of binding.toggles)
    {
        const cond = markupRewrite(emit, source.slice(toggle.expr.start, toggle.expr.end), sources, toggle.expr.start);
        parts.push(`(${ cond }) ? ${ quoteString(toggle.name) } : ''`);
    }
    // A single toggle is already a plain string expression - the array/filter/
    // join machinery would only re-derive it (and allocate on every run).
    const only = parts[0];
    if (only !== undefined && parts.length === 1 && binding.toggles.length === 1)
    {
        return only;
    }
    return `[${ parts.join(', ') }].filter(Boolean).join(' ')`;
}

/**
 * Builds the merged inline style for a {@link StyleBinding}:
 * `[<base>, <dynamic>, 'prop: ' + (<value>), ...].filter(Boolean).join('; ')`. The base is a static
 * literal; the dynamic and each `style:prop` value are run through the reactive rewrite.
 */
function styleCombined(source: string, binding: StyleBinding, sources: ReactiveSources, emit: Emit): string
{
    const parts: string[] = [];
    if (binding.base !== null)
    {
        parts.push(quoteString(binding.base));
    }
    if (binding.dynamic !== null)
    {
        parts.push(markupRewrite(emit, source.slice(binding.dynamic.start, binding.dynamic.end), sources, binding.dynamic.start));
    }
    for (const entry of binding.props)
    {
        const value = markupRewrite(emit, source.slice(entry.expr.start, entry.expr.end), sources, entry.expr.start);
        parts.push(`${ quoteString(`${ entry.name }: `) } + (${ value })`);
    }
    return `[${ parts.join(', ') }].filter(Boolean).join('; ')`;
}

/**
 * Emits an element's bindings as object entries, with any author handler folded into a `bind:`
 * write-back for the same event. Emitting both separately produced a DUPLICATE OBJECT KEY
 * (`{ oninput: writeBack, oninput: authored }`), where JS silently keeps the last one - so
 * `<input bind:value={draft} onInput={announce} />` rendered a field that never updated.
 */
function propEntries(source: string, group: readonly Binding[], sources: ReactiveSources, emit: Emit): string[]
{
    const boundEvents = new Set(group.filter((b): b is BindBinding => b.kind === 'bind').map(b => b.event));

    return group
        .filter(binding => !(binding.kind === 'event' && boundEvents.has(binding.event)))
        .map(binding => binding.kind === 'bind'
            ? `${ objectKey(binding.prop) }: () => (${ bindValue(source, binding, sources, emit) }), `
                + `${ objectKey(canonicalHandlerName(binding.event)) }: ${ composedBindHandler(source, binding, group, sources, emit) }`
            : propEntry(source, binding, sources, emit));
}

/** Emits one element-binding (attr/event/bind/class/style/spread/ref) as a bindProps object entry. */
function propEntry(source: string, binding: Binding, sources: ReactiveSources, emit: Emit): string
{
    if (binding.kind === 'attribute')
    {
        return `${ objectKey(binding.name) }: ${ exprValue(source, binding.expr, sources, emit) }`;
    }
    if (binding.kind === 'property')
    {
        return `${ objectKey(binding.name) }: ${ binding.value === true ? 'true' : quoteString(binding.value) }`;
    }
    if (binding.kind === 'event')
    {
        // The wire format is the language's canonical handler-form key (`onClick:`), never the
        // lowercase spelling - the runtime reserves non-handler-form on* names and refuses them.
        return `${ objectKey(canonicalHandlerName(binding.event)) }: ${ markupRewrite(emit, handlerSource(source, binding.handler), sources, binding.handler.start) }`;
    }
    if (binding.kind === 'bind')
    {
        // The bound value as a reactive getter prop (h() unwraps `() =>`), plus the write-back listener.
        return `${ objectKey(binding.prop) }: () => (${ bindValue(source, binding, sources, emit) }), ${ objectKey(canonicalHandlerName(binding.event)) }: ${ bindHandler(source, binding, sources, emit) }`;
    }
    if (binding.kind === 'class')
    {
        // The merged class as a reactive getter (h() unwraps `() =>`).
        return `class: () => (${ classCombined(source, binding, sources, emit) })`;
    }
    if (binding.kind === 'style')
    {
        // The merged inline style as a reactive getter (h() unwraps `() =>`).
        return `style: () => (${ styleCombined(source, binding, sources, emit) })`;
    }
    if (binding.kind === 'spread')
    {
        return `...${ rewriteExpr(source, binding.expr, sources, emit) }`;
    }
    if (binding.kind === 'ref')
    {
        return `ref: ${ markupRewrite(emit, source.slice(binding.ref.start, binding.ref.end), sources, binding.ref.start) }`;
    }
    return '';
}

/** The variable name for a bound template node. */
function nodeVar(id: number): string
{
    return `_n${ id }`;
}

type CloneStep = number | 'content';

/** A firstChild/nextSibling path expression from the cloned root `_r`. */
function pathExpr(path: CloneStep[]): string
{
    if (path.length === 0)
    {
        return '_r';
    }
    return '_r' + path.map(index => index === 'content' ? '.content' : '.firstChild' + '.nextSibling'.repeat(index)).join('');
}

/**
 * Records every template node's DOM-offset path (for firstChild/nextSibling
 * walking). A hole serializes to TWO comment anchors (`<!--[--><!--]-->`), so it
 * advances the sibling offset by 2 and its own path points at the OPEN anchor
 * (bindHole finds the close anchor as its nextSibling).
 */
function computePaths(node: TemplateNode, path: CloneStep[], into: Map<number, CloneStep[]>): void
{
    into.set(node.id, path);
    if (ownsContent(node))
    {
        return;
    }
    const owner: CloneStep[] = htmlTagOf(node) === 'template' ? [...path, 'content'] : path;
    // An only-child hole has no anchors in the clone - its binding targets what holds it
    // (bindContent drives the content of the element or the template).
    const onlyHole = onlyChildHoleOf(node);
    if (onlyHole !== null)
    {
        into.set(onlyHole.id, owner);
        return;
    }
    if (node.kind === 'element' || node.kind === 'fragment')
    {
        let offset = 0;
        for (const child of node.children)
        {
            computePaths(child, [...owner, offset], into);
            offset += domNodeCount(child);
        }
    }
}

/**
 * The number of DOM nodes a template node serializes to: a hole is two comment
 * anchors (`<!--[--><!--]-->`); an element or text node is one; a fragment is
 * the sum of its children (fragments never reach the clone path today, but the
 * count stays correct if that changes).
 */
function domNodeCount(node: TemplateNode): number
{
    if (node.kind === 'hole')
    {
        // <!--[--><!--]--> - two comment anchors.
        return 2;
    }
    if (node.kind === 'fragment')
    {
        return node.children.reduce((sum, child) => sum + domNodeCount(child), 0);
    }
    // element, text, or slot (a single <!--azc--> placeholder comment).
    return 1;
}

/**
 * Serializes the static template tree to HTML, with a `<!--[--><!--]-->` anchor
 * pair at each hole. The pair is the same reactive-hole marker scheme SSR emits
 * (`<!--[-->value<!--]-->`) and hydration adopts, so clone output is structurally
 * hydratable; in a fresh clone the range starts empty and bindHole drives content
 * between the anchors.
 */
function serialize(node: TemplateNode, displaced: TemplateNode[]): string
{
    if (node.kind === 'text')
    {
        return escapeText(node.value);
    }
    if (node.kind === 'hole')
    {
        return '<!--[--><!--]-->';
    }
    if (node.kind === 'slot')
    {
        // A control-flow / component slot is a single placeholder comment in the
        // clone. bindSlot inserts the component's output (which carries its OWN
        // co-range markers) before this marker, then removes it.
        return '<!--azc-->';
    }
    if (node.kind === 'fragment')
    {
        return node.children.map(child => serialize(child, displaced)).join('');
    }

    let html = `<${ node.tag }`;
    for (const attr of node.attrs)
    {
        html += attr.value === true ? ` ${ attr.name }` : ` ${ attr.name }="${ escapeAttr(attr.value) }"`;
    }
    html += '>';
    if ((node.namespace ?? 'html') === 'html' && VOID_ELEMENTS.has(node.tag))
    {
        return html;
    }
    // HTML raw text and foreign character data cross different HTML tokenizer states.
    // Join first so an element's complete text goes through the same policy as SSR.
    const model = contentModel(node.tag, node.namespace);
    if (model === 'raw-text' || model === 'raw-text-parsed' || model === 'foreign-text')
    {
        const value = staticChildText(node);
        const text = model === 'foreign-text'
            ? escapeCarriageReturns(escapeText(value))
            : neutralizeRawText(node.tag, value);
        return `${ html }${ text }</${ node.tag }>`;
    }
    // `<textarea>`/`<title>` content is one text: static text bakes in, and with a hole the element
    // stays empty for bindText. The parser drops one LF right after `<textarea>`, so one is added.
    if (model === 'escapable-raw-text')
    {
        if (node.children.some(child => child.kind === 'hole'))
        {
            return `${ html }</${ node.tag }>`;
        }
        const text = escapeCarriageReturns(escapeText(staticChildText(node)));
        return `${ html }${ leadingNewlinePad(node.tag, text) }${ text }</${ node.tag }>`;
    }
    if (model === 'server-only')
    {
        return `${ html }</${ node.tag }>`;
    }
    // An only-child hole serializes to NOTHING: the element bounds the content,
    // so bindContent needs no anchor pair (see onlyChildHoleOf).
    if (onlyChildHoleOf(node) === null)
    {
        const mixedTable = htmlTagOf(node) === 'table' && node.children.some(child => child.kind === 'element' && child.cloneOnlyGroup);
        for (const child of node.children)
        {
            // A folded string can move before its table during parsing. Keep its position with a
            // comment, including for an empty or adjacent text node. Fostered elements parse inside
            // an inert template and keep native descendants and form reset defaults when unwrapped.
            if (mixedTable && child.kind === 'text')
            {
                displaced.push(child);
                html += '<!---->';
            }
            else if (mixedTable && child.kind === 'element' && !isTableLiteral(child))
            {
                displaced.push(child);
                html += `<template>${ serialize(child, displaced) }</template>`;
            }
            else
            {
                html += serialize(child, displaced);
            }
        }
    }
    return `${ html }</${ node.tag }>`;
}

/** Content for a text-model element whose children have been validated as static. */
function staticChildText(node: TemplateElement): string
{
    return node.children.map(child => child.kind === 'text' ? child.value : '').join('');
}

/** A fragment has no element root to clone. */
function hasFragment(node: TemplateNode): boolean
{
    if (node.kind === 'fragment')
    {
        return true;
    }
    if (node.kind === 'element')
    {
        return node.children.some(hasFragment);
    }
    return false;
}

/**
 * Replaces markup embedded inside an expression with its compiled value, via the
 * ONE unified emitter: each markup region is lowered to a RenderPlan and emitted
 * by {@link emitNode}. No separate markup->h() emitter.
 */
function projectMarkup(code: string, emit: Emit, sources: ReactiveSources, base = 0, namespace?: MarkupContext, expression = true): string
{
    let out = '';
    let j = 0;
    const search = createMarkupSearch(code, j, code.length, expression);
    for (;;)
    {
        const start = search(j);
        if (start === -1)
        {
            return out + code.slice(j);
        }
        out += code.slice(j, start);
        // `base + start` is absolute only at hole depth 0 (a nested level compiles a slice), which is
        // exactly why the anchor is recorded there and reused by any depth failure further down.
        if (emit.holeDepth === 0)
        {
            emit.regionStart = base + start;
        }
        if (emit.holeDepth >= MAX_MARKUP_DEPTH)
        {
            throw markupDepthError(emit.regionStart);
        }
        let region: { node: MarkupElement | MarkupFragment; end: number };
        try
        {
            region = parseMarkup(code, start, namespace);
        }
        catch (err)
        {
            rethrowParseServerError(err);
            // A generic or comparison may resemble markup. Once an opening tag was
            // recognized, its parse error belongs to this source expression.
            if (err instanceof CompileError && err.depthExceeded)
            {
                throw err;
            }
            if (err instanceof CompileError && err.committed)
            {
                throw new CompileError(err.message, base + err.offset);
            }
            return out + code.slice(start);
        }
        try
        {
            out += emitMarkupExpr(code, region.node, sources, emit);
        }
        catch (err)
        {
            // The emitter refused this markup. Its offset is relative to the region handed in, so it
            // is mapped to module coordinates; the depth failure is already absolute.
            if (err instanceof CompileError && !err.depthExceeded)
            {
                throw new CompileError(err.message, base + err.offset);
            }
            throw err;
        }
        j = region.end;
    }
}

/**
 * Compiles a markup node embedded in an expression: lower it to a RenderPlan and
 * emit it through {@link emitNode}. Runs in `raw` mode so the markup's reads stay
 * unrewritten - the enclosing {@link rewriteExpr} applies the single outer rewrite
 * over the whole projected expression (the rewrite is not idempotent).
 */
function emitMarkupExpr(source: string, node: MarkupElement | MarkupFragment, sources: ReactiveSources, emit: Emit): string
{
    const plan = lowerMarkup(source, node, emit.classes, emit.shadowed);
    const previous = emit.raw;
    emit.raw = true;
    emit.holeDepth++;
    try
    {
        return emitNode(source, plan.template, plan, sources, emit);
    }
    finally
    {
        emit.raw = previous;
        emit.holeDepth--;
    }
}

/**
 * Builds the auto-injected runtime import (skipping names the source imports) plus the
 * contract handshake: a module that consumes the runtime asserts the contract version it
 * was compiled against, once, at load.
 */
function buildImport(source: string, emit: Emit): string
{
    if (emit.used.size === 0)
    {
        return '';
    }
    const withAssert = new Set(emit.used);
    withAssert.add('assertRuntimeContract');
    const aliases = new Map([['renderShow', emit.showHelper], ['hNS', emit.namespaceHelper]]);
    const names = [...withAssert].filter(name => name === 'Show' ? !emit.importsShow : aliases.has(name) || !alreadyImports(source, name))
        .map(name => aliases.has(name) && aliases.get(name) !== name ? `${ name } as ${ aliases.get(name) }` : name);
    const importLine = names.length > 0 ? `import { ${ names.join(', ') } } from '${ RUNTIME_MODULE }';\n` : '';
    // Deliberately NOT `import.meta.url`, though it would name the offending module in the
    // failure: `import.meta` is only legal inside an ES module, and emitting it would make
    // compiled output impossible to evaluate in any other context - including the harnesses that
    // execute a component's real emitted code to test it. `assertRuntimeContract` takes the URL
    // as an optional argument for callers that can supply one.
    return `${ importLine }assertRuntimeContract(${ EMITTED_CONTRACT_VERSION });\n`;
}

/** Escapes text-node content for template HTML. */
function escapeText(text: string): string
{
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Escapes an attribute value for template HTML.
 *
 * Escapes the same four characters as the runtime's `escapeAttr` in reactivity/ssr.ts. Only `"`
 * can close a double-quoted value, so `<` and `>` are not strictly required here and this sees
 * author-written static markup rather than user data - but two functions with one name and
 * different escape sets is a trap waiting for whoever first routes dynamic content through this
 * one. Matching costs nothing: over-escaping inside a quoted value is always safe.
 */
function escapeAttr(value: string): string
{
    return value
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

/** Finds the piece containing an output offset (binary search). */
function findPiece<T extends { outStart: number }>(pieces: T[], outOffset: number): T
{
    let lo = 0;
    let hi = pieces.length - 1;
    while (lo < hi)
    {
        const mid = (lo + hi + 1) >> 1;
        const piece = pieces[mid];
        if (piece !== undefined && piece.outStart <= outOffset)
        {
            lo = mid;
        }
        else
        {
            hi = mid - 1;
        }
    }
    const found = pieces[lo];
    if (found === undefined)
    {
        // The emit loop always produces at least one piece before mapping runs.
        throw new Error('findPiece: the piece table is empty.');
    }
    return found;
}

/** Builds a line-level source map (one segment per generated line). */
function buildSourceMap(code: string, prefixLen: number, pieces: { outStart: number; sourceStart: number; verbatim: boolean }[], source: string, filename: string): SourceMapV3
{
    const sourceLineStarts = buildLineStarts(source);
    const codeLineStarts = buildLineStarts(code);
    const lines: RawSegment[][] = [];

    for (const codeOffset of codeLineStarts)
    {
        if (codeOffset < prefixLen)
        {
            lines.push([{ genColumn: 0, sourceLine: 0, sourceColumn: 0 }]);
            continue;
        }
        const outOffset = codeOffset - prefixLen;
        const piece = findPiece(pieces, outOffset);
        const sourceOffset = piece.verbatim ? piece.sourceStart + (outOffset - piece.outStart) : piece.sourceStart;
        const loc = locationFor(sourceOffset, sourceLineStarts);
        lines.push([{ genColumn: 0, sourceLine: loc.line, sourceColumn: loc.column }]);
    }

    return {
        version: 3,
        sources: [filename],
        sourcesContent: [source],
        names: [],
        mappings: encodeMappings(lines)
    };
}
