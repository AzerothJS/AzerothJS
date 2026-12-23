/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * The single Azeroth to TypeScript projection.
 *
 * This is the one and only place a parsed `.azeroth` module is lowered to TypeScript. Every tool that
 * needs to see a `.azeroth` file as TypeScript goes through {@link generateVirtualCode}, the build's
 * type check ({@link typeCheckModuleTS}) and the azeroth-tsc project checker among them. There is
 * deliberately no second implementation of this lowering: a new language feature is taught here once
 * and immediately works in every tool.
 *
 * WHAT IT PRODUCES: a virtual TypeScript module plus a {@link CodeMapping} back to the source. Each
 * component becomes a typed function (`component Name { ... }` -> `function Name(props: P) { ... }`); the
 * reactive keywords are rewritten to their type-equivalent forms (`state`->`let`, `derived`/`deferred`->
 * `const`, `effect`/wrappers->block, `watch (deps)`->`on([...getters...], ...)`) at ANY nesting depth (a
 * composable, a render callback, an effect body); markup becomes `h(...)` / component-call expressions with
 * the same reactive wrapping the runtime codegen uses; and the rendered markup is `return`ed so a
 * component's inferred type is that of its root (`HTMLElement` for element roots, `MountNode` for
 * control-flow roots), whatever the root is given or renders. Every user-authored span is copied
 * byte-for-byte and registered as a mapping segment; generated scaffolding is emitted unmapped.
 *
 * SELF-CONTAINED: the runtime bindings the projection references (`h`, `on`, the built-in control-flow
 * components) and the `AzerothHandler` event-typing helper are appended as ambient declarations, so the
 * virtual module type-checks in any `ts.Program` without external setup.
 */

import * as ts from 'typescript/ast';

import type { ComponentDecl, BodyItem } from './ast.ts';
import type { MarkupElement, MarkupFragment, MarkupChild, MarkupAttribute, Span } from './types.ts';

import { isReservedWord } from './code-walker.ts';
import { createMarkupSearch, skipTrivia } from './scanner.ts';
import { CompileError, parseMarkup, spreadArgument, MAX_MARKUP_DEPTH, markupDepthError } from './markup-parser.ts';
import {
    barePath,
    expressionSpan,
    attributeMarkupContext,
    walkComponentTags,
    isFunctionLiteral,
    isUncomputed,
    isRenderCallback,
    objectKey,
    quoteString,
    alreadyImports
} from './markup-util.ts';
import { hostEventType, isBindingAttr, isFactoryProp, bindWriteBack, BUILTIN_SET, canonicalForeignTag, isTagName, type MarkupContext } from 'azerothjs/semantics';
import { parseModule } from './parser.ts';
import { moduleBindScope } from './diagnostics.ts';
import { findConstructs, splitTopLevelCommaSpans } from './lower-reactive.ts';
import { parseDeclarationSlice, firstBindingEnd, factoryPlan, parseComponentParam } from './ts-slice.ts';
import { componentPropNames } from './prop-aliases.ts';
import { RUNTIME_FN, RUNTIME_FN_FIELD_ARRAY } from './keyword-spec.ts';
import { CodeMapping, type MappingSegment, type MappingKind, type StandIn } from './mapping.ts';
import { nodeStart, rethrowParseServerError } from './ts-parser.ts';

/** Module the auto-injected runtime bindings point at (matches the compiler's codegen). */
const RUNTIME_MODULE = 'azerothjs';

/** The contracts' type names, which the decls below declare. */
const HANDLER_TYPE_NAME = 'AzerothHandler';
const REF_TYPE_NAME = 'AzerothRef';

/** Either contract in a message, whatever its language: the type's whole name with its arguments. */
const CONTRACT = new RegExp(`(?<![\\w$.])(${ HANDLER_TYPE_NAME }|${ REF_TYPE_NAME })<`);

/**
 * `AzerothHandler<'onClick'>` encodes the handler contract: the VALUE rule (a function, or
 * null/undefined/false for "no handler" - attachEvent's exact accepted set, as GRAMMAR
 * documents it) and the EVENT type, mapping a camelCase event prop to the right DOM event (via lib.dom's
 * GlobalEventHandlersEventMap), so a host handler `<button onClick={(e) => ...}>` infers `e: MouseEvent`
 * without imposing strict attribute checking the permissive `h()` runtime doesn't.
 */
const AZEROTH_HANDLER_DECL: string =
    `type ${ HANDLER_TYPE_NAME }<N extends string> = (N extends \`on\${infer E}\``
    + ' ? (event: Lowercase<E> extends keyof GlobalEventHandlersEventMap'
    + ' ? GlobalEventHandlersEventMap[Lowercase<E>] : Event) => unknown'
    + ' : (event: Event) => unknown) | null | undefined | false;';

/**
 * `AzerothRef<'input'>` types a host `ref` value the way {@link AZEROTH_HANDLER_DECL} types a
 * handler: the VALUE rule is the runtime's (a callback, a createRef box, or null/undefined/false
 * for "no ref" - applyRef's exact accepted set), and the ELEMENT follows the tag AND its markup
 * namespace. The HTML branch lowercases (HTML tag names are case-insensitive) and falls back to
 * HTMLElement (createElement of ANY name - custom elements included - yields an HTMLElement
 * subclass); the SVG branch is exact-case (`textPath`) and falls back to SVGElement; the MathML
 * branch lowercases (the parser does) and falls back to MathMLElement. Which branch applies is
 * the emitter's namespace context, mirroring the HTML parser's rule.
 */
const AZEROTH_REF_DECL: string =
    "type AzerothRefElement<T extends string, NS> = NS extends 'svg'"
    + ' ? (T extends keyof SVGElementTagNameMap ? SVGElementTagNameMap[T] : SVGElement)'
    + " : NS extends 'math'"
    + ' ? (Lowercase<T> extends keyof MathMLElementTagNameMap ? MathMLElementTagNameMap[Lowercase<T>] : MathMLElement)'
    + ' : (Lowercase<T> extends keyof HTMLElementTagNameMap ? HTMLElementTagNameMap[Lowercase<T>] : HTMLElement);'
    + `type ${ REF_TYPE_NAME }<T extends string, NS extends 'html' | 'svg' | 'math' = 'html'> =`
    + ' ((element: AzerothRefElement<T, NS>) => unknown)'
    + ' | { current: AzerothRefElement<T, NS> | null }'
    + ' | null | undefined | false;';

/**
 * `AzerothBox<'button', 'html', typeof box>` is the box when a `<button>` fits in it, as in one for any
 * HTML element, and never when not, or not in each of several. TypeScript compares a property only the
 * other way round.
 */
const AZEROTH_BOX_DECL: string =
    'type AzerothBox<T extends string, NS, Box> = false extends (Box extends { current: infer C } ? AzerothRefElement<T, NS> extends C ? true : false : true)'
    + ' ? never : Extract<Box, { current: unknown }>;';

/**
 * Which of the two contracts the projection writes with `satisfies` a TS 1360 reports, by the
 * type it names: a host element's event handler or its ref. Null for a `satisfies` the author
 * wrote. The build's type check and azeroth-tsc take the diagnostic's label and anchor from this -
 * keyed here, beside the decls that own the names, so they can never drift from them.
 */
export function failedContract(flattenedMessage: string): 'handler' | 'ref' | null
{
    const named = CONTRACT.exec(flattenedMessage);
    if (named === null)
    {
        return null;
    }
    return named[1] === REF_TYPE_NAME ? 'ref' : 'handler';
}

/** A key TypeScript looks for in no component's props. It fits over any name the projection writes in quotes. */
export const UNCHECKED_KEY = '[__az]';

/** What declares it, at the end of the module that has it. */
const UNCHECKED_KEY_DECL = '\ndeclare const __az: symbol;\n';

/**
 * Whether an error only says that a component does not declare an attribute with a hyphen in its name, such as
 * `data-id` (TS 2353, and TS 2769 for a component with overloads). Neither checker reports it: the language allows such
 * an attribute, as JSX does.
 */
function isUndeclaredName(standIn: StandIn | null, code: number, message: string): boolean
{
    return standIn?.kind === 'name' && (code === 2353 || (code === 2769 && message.includes('Object literal may only specify known properties, and ')));
}

/**
 * A projection to check again, or null when that is not needed. TypeScript stops at the first name a component does not
 * declare, which would hide a missing or a misspelled prop behind a name the language allows ({@link isUndeclaredName}):
 * the module is checked again without those, once for each a tag has, every position in it where it was.
 */
export function withoutUndeclaredNames(code: string, mapping: CodeMapping, errors: readonly { start: number; length: number; code: number; messageText: string }[]): string | null
{
    const undeclared = errors.filter((error) => isUndeclaredName(mapping.standInAt(error.start, error.start + error.length), error.code, error.messageText));
    if (undeclared.length === 0)
    {
        return null;
    }
    const text = undeclared.reduce((all, { start, length }) =>
    {
        const key = UNCHECKED_KEY.padEnd(length);
        return `${ all.slice(0, start) }${ key }${ all.slice(start + key.length) }`;
    }, code);
    return text.endsWith(UNCHECKED_KEY_DECL) ? text : text + UNCHECKED_KEY_DECL;
}

/** Offset fields a {@link BodyItem} can carry; shifted in bulk when re-basing a nested-scan result. */
const OFFSET_FIELDS =
[
    'start', 'end', 'nameStart', 'nameEnd', 'valueEnd', 'bodyStart', 'bodyEnd',
    'depsStart', 'depsEnd', 'paramsStart', 'paramsEnd', 'optionsStart', 'optionsEnd',
    'membersStart', 'membersEnd'
] as const;

/** The virtual TS module plus its mapping back to the `.azeroth` source. */
export interface VirtualCode
{
    /** Compiled TypeScript the consumer type-checks. */
    code: string;

    /** Bidirectional offset mapping (original <-> generated). */
    mapping: CodeMapping;
}

/**
 * Accumulates the virtual module while tracking which slices came verbatim from the source.
 *
 * @internal
 */
class Builder
{
    public out = '';

    public readonly segments: MappingSegment[] = [];

    public readonly standIns: StandIn[] = [];

    readonly #src: string;

    constructor(src: string)
    {
        this.#src = src;
    }

    /** Appends generated scaffolding that has no original counterpart. */
    public emit(text: string): void
    {
        this.out += text;
    }

    /** Appends what `write` emits as standing for `[start, end)` of the source. */
    public standFor(start: number, end: number, kind: MappingKind, write: () => void): void
    {
        const generatedStart = this.out.length;
        write();
        this.standIns.push({ sourceStart: start, sourceEnd: end, generatedStart, generatedEnd: this.out.length, kind });
    }

    /** Copies `[start, end)` from the source verbatim and records a mapping. */
    public copy(start: number, end: number, kind: MappingKind): void
    {
        if (end <= start)
        {
            return;
        }

        const generatedStart = this.out.length;
        this.out += this.#src.slice(start, end);
        this.segments.push({
            sourceStart: start,
            sourceEnd: end,
            generatedStart,
            generatedEnd: this.out.length,
            kind
        });
    }
}

/** The source itself as the virtual module, for one that cannot be projected: a position in it stays what it is. */
export function asWritten(source: string): VirtualCode
{
    const builder = new Builder(source);
    builder.copy(0, source.length, 'script');
    return { code: builder.out, mapping: new CodeMapping(builder.segments) };
}

/**
 * Projects a `.azeroth` source string into the virtual TS module every tool operates on, plus the
 * mapping needed to translate positions and results in both directions.
 *
 * @example
 * ```ts
 * const { code, mapping } = generateVirtualCode('export default component App { <h1>{name()}</h1> }');
 * // `name()` appears verbatim in `code`; mapping.toOriginal points back at it.
 * ```
 */
export function generateVirtualCode(source: string): VirtualCode
{
    let module: ReturnType<typeof parseModule>;
    try
    {
        module = parseModule(source);
    }
    catch (error)
    {
        // A committed parse failure is an ordinary state for a file being written (`component App
        // { <div>` before the close). generateVirtualCode is the single lowering behind every type
        // check, so a throw here would not just break this file, it would take down the whole
        // project's check. Degrade to a verbatim identity projection instead: TS reports errors on
        // the raw text (correct for an incomplete component), every tool keeps working, and the
        // mapping stays 1:1 so positions still resolve.
        if (error instanceof CompileError)
        {
            return asWritten(source);
        }
        throw error;
    }
    const builder = new Builder(source);
    const usedRuntime = new Set<string>();
    let usedHandler = false;
    let usedRef = false;
    let usedBox = false;
    let usedChildren = false;
    let usedRender = false;
    let usedRow = false;
    let usedNarrow = false;
    let usedForNames = false;
    let usedAny = false;
    let usedGiven = false;
    let usedField = false;
    let usedReturned = false;
    let usedShown = false;
    let scope: ReturnType<typeof moduleBindScope> | undefined;
    const moduleScope = (): ReturnType<typeof moduleBindScope> => (scope ??= moduleBindScope(source, module.items));
    /** Parser context for embedded markup and the current host's ref type. */
    let markupNamespace: MarkupContext | undefined;
    /** Expression-hole nesting depth of the markup walk, and the offset of the region it is inside. */
    let holeDepth = 0;
    let lastMarkupStart = 0;

    const collect = (node: MarkupElement | MarkupFragment): void =>
        walkComponentTags(node, (tag) =>
        {
            if (BUILTIN_SET.has(tag))
            {
                usedRuntime.add(tag);
            }
        });

    /**
     * Emits a region of user CODE: rewrites every reactive keyword construct in it (at this nesting
     * level) to its type-equivalent TS, and copies the gaps between them - expanding any markup they
     * contain - verbatim. Recurses into each construct's body, so nested keywords (composables, render
     * callbacks, effect bodies) lower exactly like top-level ones. This is the single entry every body,
     * initializer, hole, and opaque region flows through. `statements` marks a statement span (an
     * effect, wrapper or watch body, opaque statements); other spans start in expression position.
     */
    const emitCode = (start: number, end: number, kind: MappingKind = 'script', statements = false): void =>
    {
        const found = findConstructs(source.slice(start, end), !statements, start).map((c) => shiftConstruct(c, start));
        // Keep only the constructs at THIS level; ones nested inside another are emitted by the recursive
        // emitCode over that construct's body.
        const top = found.filter((c) => !found.some((o) => o !== c && o.start <= c.start && c.end <= o.end));

        let pos = start;
        for (const c of top)
        {
            emitMarkup(pos, c.start, kind, !statements && pos === start);
            emitConstruct(c, kind);
            pos = c.end;
        }
        emitMarkup(pos, end, kind, !statements && pos === start);
    };

    /** Emits user code in parentheses, which stand for it: TypeScript places an error of the whole value on them. */
    const emitWrapped = (start: number, end: number, kind: MappingKind): void =>
    {
        builder.standFor(start, end, kind, () =>
        {
            builder.emit('(');
            emitCode(start, end, kind);
            builder.emit(')');
        });
    };

    /**
     * Emits a slice that contains no reactive constructs: copies it verbatim, expanding any markup region
     * into `h()` / component-call expressions (the same recursion the runtime codegen performs).
     */
    const emitMarkup = (start: number, end: number, kind: MappingKind, expression: boolean): void =>
    {
        let j = start;
        const search = createMarkupSearch(source, start, end, expression);
        for (;;)
        {
            const m = search(j);
            if (m === -1 || m >= end)
            {
                builder.copy(j, end, kind);
                break;
            }
            builder.copy(j, m, kind);
            // The parser's cap is per parseMarkup call and every hole re-enters it at depth 0, so
            // markup nested THROUGH holes is bounded here or nowhere. Unbounded, this mutual recursion
            // (emitMarkup -> emitNode -> emitChild -> emitDynamic -> emitCode) overflows the stack, and
            // an unlocated RangeError out of the ONE projection takes down every tool that runs it.
            lastMarkupStart = m;
            if (holeDepth >= MAX_MARKUP_DEPTH)
            {
                throw markupDepthError(m);
            }
            let parsed: { node: MarkupElement | MarkupFragment; end: number };
            try
            {
                parsed = parseMarkup(source, m, markupNamespace);
            }
            catch (error)
            {
                rethrowParseServerError(error);
                if (error instanceof CompileError && error.depthExceeded)
                {
                    throw error;
                }
                // Incomplete markup mid-edit: copy the remainder verbatim so the rest of the module stays
                // analysable (azeroth-tsc reports the parser's markup error separately).
                builder.copy(m, end, kind);
                break;
            }
            collect(parsed.node);
            holeDepth++;
            emitNode(parsed.node);
            holeDepth--;
            j = parsed.end;
        }
    };

    /** Emits a dynamic `{expr}`, mirroring the codegen's getter-wrapping of a computed value. */
    const emitDynamic = (span: Span, isEventHandler: boolean): void =>
    {
        const code = source.slice(span.start, span.end).trim();
        if (isEventHandler || isUncomputed(code))
        {
            // A spread must stay bare (`(...x)` is not an expression). Everything else is emitted in
            // GENERATED parens; computed-literal-bindings.spec.ts pins that shape.
            if (code.startsWith('...'))
            {
                emitCode(span.start, span.end);
                return;
            }
            builder.emit('(');
            emitCode(span.start, span.end);
            builder.emit(')');
            return;
        }
        builder.emit('() => (');
        emitCode(span.start, span.end);
        builder.emit(')');
    };

    /**
     * Emits what a component's callback does for a `bind:`: it stores the value it is given in the bound one. The two types
     * have to overlap and no more, as for a type assertion: a list may give back text for one of the names it was given.
     */
    const emitWriteBack = (bind: MarkupAttribute): void =>
    {
        const target = attrExprSpan(source, bind);
        const name = barePath(source.slice(target.start, target.end));
        builder.emit('($event): any => ((');
        emitCode(target.start, target.end, 'attribute');
        builder.emit(') = ');
        // The only member a `bind:` may name is a form's field.
        const field = name?.includes('.') === true;
        if (name === null || (!field && startsUntyped(source, name)))
        {
            // Nothing else can be bound, which has a finding of its own; and an untyped state may hold any value.
            builder.emit('$event)');
            return;
        }
        usedField ||= field;
        builder.standFor(target.start, target.end, 'attribute', () => builder.emit(`$event as ${ field ? `__AzField<typeof ${ name }>` : `typeof ${ name }` }`));
        builder.emit(field ? ` as typeof ${ name })` : ')');
    };

    const emitAttribute = (attr: MarkupAttribute, node: MarkupElement): void =>
    {
        const isHost = !node.isComponent;
        const tag = node.tag;
        if (attr.spread)
        {
            const span = spreadSpan(source, attr);
            builder.standFor(span.start, span.end, 'attribute', () =>
            {
                builder.emit('...');
                emitCode(span.start, span.end, 'attribute');
            });
            return;
        }

        const name = attr.name as string;
        // A `bind:value={state}` on a COMPONENT projects to the two props it lowers to: the value prop and
        // the write-back callback (`onInput` for value, `onChange` for checked - the native event name).
        // This both type-checks the bound value against the prop type and requires the component to declare
        // a compatible callback; the `state = $event` assignment also rejects a non-writable target. Host
        // elements keep the permissive attribute projection below (the runtime applies `bind:` directly),
        // so this is component-only.
        if (!isHost && name.startsWith('bind:'))
        {
            const bindSpan = attrExprSpan(source, attr);
            const prop = name.slice(5);
            const nameEnd = attr.start + name.length;
            const { callback } = bindWriteBack(prop);
            builder.standFor(attr.start, nameEnd, 'attribute', () => builder.emit(objectKey(prop)));
            builder.emit(': (');
            emitCode(bindSpan.start, bindSpan.end, 'attribute');
            builder.emit(')');
            if (!node.attributes.some((other) => other.name === callback))
            {
                builder.emit(', ');
                builder.standFor(attr.start, nameEnd, 'attribute', () => builder.emit(callback));
                builder.emit(': ');
                emitWriteBack(attr);
            }
            return;
        }
        const key = objectKey(name);
        if (key === name)
        {
            // Copy the attribute name (mapped) so a prop-level diagnostic - e.g. an unknown prop on a
            // typed component tag - maps back to the original attribute instead of unmapped scaffolding.
            builder.copy(attr.start, attr.start + name.length, 'attribute');
            builder.emit(': ');
        }
        else
        {
            // Hyphenated/colon names (host attrs like `data-x`) can't be a bare key; emit a quoted key.
            builder.standFor(attr.start, attr.start + name.length, name.includes('-') ? 'name' : 'attribute', () => builder.emit(key));
            builder.emit(`${ ' '.repeat(Math.max(0, UNCHECKED_KEY.length - key.length)) }: `);
        }

        if (attr.value.kind === 'none')
        {
            builder.emit('true');
            return;
        }
        if (attr.value.kind === 'static')
        {
            builder.emit(quoteString(attr.value.value));
            return;
        }

        const span = attrExprSpan(source, attr);
        // Host event handlers: check the value IS a function via `satisfies AzerothHandler<'onX'>`, which
        // also contextually types an inline handler so `(e) => ...` infers the right DOM event. Applied to
        // every handler value (inline OR reference), so a non-function handler is rejected either way.
        // A host `ref` receives the real element, so the callback's parameter takes its type from
        // the tag rather than falling to implicit any.
        if (isHost && name === 'ref')
        {
            usedRef = true;
            builder.emit('(');
            emitCode(span.start, span.end, 'attribute');
            const namespace = node.namespace ?? 'html';
            const ns = namespace === 'html' ? '' : ", '" + namespace + "'";
            const localName = namespace === 'html' ? tag : canonicalForeignTag(tag, namespace);
            builder.emit(`) satisfies ${ REF_TYPE_NAME }<'${ localName }'${ ns }>`);
            const box = barePath(source.slice(span.start, span.end));
            if (box !== null && !isReservedWord(box.split('.')[0]!))
            {
                usedBox = true;
                builder.emit(` | AzerothBox<'${ localName }', '${ namespace }', typeof ${ box }>`);
            }
            return;
        }
        if (isHost && hostEventType(name) !== null)
        {
            usedHandler = true;
            builder.emit('(');
            emitCode(span.start, span.end, 'attribute');
            builder.emit(`) satisfies ${ HANDLER_TYPE_NAME }<'${ name }'>`);
            return;
        }
        // A handler of the callback a `bind:` writes back through is composed with it: the prop has to take both.
        const bind = node.attributes.find((other) => other.name?.startsWith('bind:') && bindWriteBack(other.name.slice(5)).callback === name);
        if (bind !== undefined)
        {
            usedAny = true;
            usedGiven = true;
            builder.emit('__azAny ? __azGiven(');
            emitCode(span.start, span.end, 'attribute');
            builder.emit(') : (');
            emitWriteBack(bind);
            builder.emit(')');
            return;
        }
        // A lazy-factory prop (e.g. `fallback`) is wrapped by codegen in `() => (value)`, so the author
        // supplies the INNER value; mirror the wrapping so it checks against the factory's return type. A
        // component's other props are auto-reactive via the runtime's getter, so the AUTHOR passes the
        // VALUE - the prop is checked against its value type directly (no getter wrap), which is what makes
        // a double-wrapped `prop={() => x}` (passing a function to a value prop) correctly surface.
        if (!isHost && isFactoryProp(tag, name))
        {
            // A function LITERAL is the factory itself: pass it through unwrapped so its
            // parameters take contextual types from the prop's declared signature (e.g.
            // ErrorBoundary's `fallback={ (error, reset) => ... }` - inside a `() => (...)`
            // wrap the arrow sits in return position and its params fall to implicit any).
            // The runtime tolerates either shape (resolveReactive unwraps thunks two deep).
            const written = source.slice(span.start, span.end);
            const literal = isFunctionLiteral(written);
            // Any other fallback but markup may be the function itself, by name, or what it would answer.
            const shown = name === 'fallback' && !literal && written[skipTrivia(written, 0)] !== '<';
            usedShown ||= shown;
            builder.emit(literal ? '(' : shown ? '__azShown(' : '() => (');
            emitCode(span.start, span.end, 'attribute');
            builder.emit(')');
            return;
        }
        emitCode(span.start, span.end, 'attribute');
    };

    const emitProps = (attrs: MarkupAttribute[], childrenEntry: (() => void) | null, node: MarkupElement): void =>
    {
        builder.emit('{ ');
        attrs.forEach((attr, index) =>
        {
            if (index > 0)
            {
                builder.emit(', ');
            }
            const saved = markupNamespace;
            markupNamespace = attributeMarkupContext(node, attr);
            emitAttribute(attr, node);
            markupNamespace = saved;
        });
        if (childrenEntry)
        {
            if (attrs.length > 0)
            {
                builder.emit(', ');
            }
            childrenEntry();
        }
        builder.emit(' }');
    };

    const emitChild = (child: MarkupChild): void =>
    {
        if (child.kind === 'text')
        {
            builder.emit(quoteString(child.value));
            return;
        }
        if (child.kind === 'expression')
        {
            const saved = markupNamespace;
            markupNamespace = child.namespace;
            emitDynamic({ start: child.start + 1, end: child.end - 1 }, false);
            markupNamespace = saved;
            return;
        }
        emitNode(child);
    };

    // A component's `children` prop is satisfied by the `any`-typed `...__children` spread: spread (not a
    // literal `children:` key) never trips excess-property checks on a component that doesn't declare
    // `children`, and `any` satisfies a specific `children` type without a mismatch - matching the runtime,
    // where children are always supplied and ignored if unused.
    //
    // THE TRADE (documented, deliberate): this makes markup children a KNOWN FALSE NEGATIVE of the
    // type-checking layer - a wrong-shaped child never errors - in exchange for the checker's
    // no-false-positive guarantee (see typecheck-ts.ts "KNOWN FALSE NEGATIVE"). Render-callback
    // children do NOT take this path; emitNode passes them as the real typed `children:` prop.
    const childrenSpread = (): void =>
    {
        usedChildren = true;
        builder.emit('...__children');
    };

    /**
     * Emits a component's MARKUP children as a function VALUE (a slot's content thunk, a `Show`/`Match` body)
     * handed to the type-neutral `__azRender(...)`. This is NOT the `children` prop (that is the sound
     * `...__children` spread); its purpose is to PROJECT the child markup - so imports used only inside
     * children count as used and the child's own expressions are checked - without checking it against the parent's
     * `children` type. A RENDER-CALLBACK child does not come here at all: `emitNode` passes it as the real
     * typed `children:` prop so its parameters infer from the component's signature (e.g. `For`'s
     * `(item, index)`). So the only values `__azRender` receives are no-arg markup thunks (`() => unknown`).
     */
    // When `guard` is set (a `Show`/`Match` `when` span), the children value is emitted under
    // `(<when>) ? (<children>) : null` so TypeScript NARROWS the guarded expression inside the children -
    // e.g. `<Show when={user}>{user.name}</Show>` checks with `user` narrowed to non-null, removing the
    // need for a `!` assertion. The same `when` is also emitted as the `when:` prop; both map to the one
    // source span. A render-callback child opts out (the guard cannot wrap a parameter binding).
    const emitChildrenRender = (children: MarkupChild[], guard: Span | null = null): void =>
    {
        const guardOpen = (): void =>
        {
            if (guard)
            {
                // `!!(...)` (not a bare `(...)`) so truthiness still narrows a value-typed `when`, while a
                // FUNCTION-typed `when` (the legitimate `when={thunk}` form, since `when` accepts
                // `boolean | (() => boolean)`) does NOT trip TS2774 "this condition is always true".
                builder.emit('!!(');
                emitCode(guard.start, guard.end);
                builder.emit(') ? (');
            }
        };
        const guardClose = (): void =>
        {
            if (guard)
            {
                builder.emit(') : null');
            }
        };

        const only = children[0];
        if (children.length === 1 && only !== undefined)
        {
            if (only.kind === 'expression')
            {
                // A single non-callback child (a value, a no-arg thunk, an IIFE `(() => ...)()`) is wrapped
                // in `() => (...)` so `__azRender` always receives a FUNCTION (a bare IIFE would otherwise
                // pass its element RESULT). A render-callback child never reaches here - `emitNode` passes it
                // as the typed `children:` prop instead.
                const span = { start: only.start + 1, end: only.end - 1 };
                builder.emit('() => (');
                guardOpen();
                emitCode(span.start, span.end);
                guardClose();
                builder.emit(')');
                return;
            }
            builder.emit('() => ');
            guardOpen();
            emitChild(only);
            guardClose();
            return;
        }
        builder.emit('() => ');
        guardOpen();
        builder.emit('[');
        children.forEach((child, index) =>
        {
            if (index > 0)
            {
                builder.emit(', ');
            }
            emitChild(child);
        });
        builder.emit(']');
        guardClose();
    };

    // The children VALUE for a binding-attr subtree: a single child or an array, with no
    // thunk prefix and no `when` guard - the adapter's parameter carries the narrowing.
    const emitChildrenValue = (children: MarkupChild[]): void =>
    {
        const only = children[0];
        if (children.length === 1 && only !== undefined)
        {
            if (only.kind === 'expression')
            {
                builder.emit('(');
                emitCode(only.start + 1, only.end - 1);
                builder.emit(')');
                return;
            }
            emitChild(only);
            return;
        }
        builder.emit('[');
        children.forEach((child, index) =>
        {
            if (index > 0)
            {
                builder.emit(', ');
            }
            emitChild(child);
        });
        builder.emit(']');
    };

    // A component whose ONLY child is a render callback (`{(item, i) => ...}`, e.g. `<For>`): returns the
    // callback's source span so it can be passed as the REAL typed `children:` prop. Returns null otherwise
    // (markup children, multiple children, a value/thunk), which stay on the type-neutral __azRender path.
    const onlyRenderCallback = (children: MarkupChild[]): Span | null =>
    {
        if (children.length !== 1)
        {
            return null;
        }
        const only = children[0];
        if (only === undefined || only.kind !== 'expression')
        {
            return null;
        }
        const span = { start: only.start + 1, end: only.end - 1 };
        return isRenderCallback(source.slice(span.start, span.end).trim()) ? span : null;
    };

    // The narrowing condition for a control-flow tag whose children type-check under it: the `when` span of
    // `Show`/`Match`. Returns null for any other tag or a `when` without an expression value, so ordinary
    // components project their children unguarded as before.
    const narrowingGuard = (node: MarkupElement): Span | null =>
    {
        if (node.tag !== 'Show' && node.tag !== 'Match')
        {
            return null;
        }
        const when = node.attributes.find(a => !a.spread && a.name === 'when' && a.value.kind === 'expression');
        return when ? attrExprSpan(source, when) : null;
    };

    /** Whether a component's children are checked beside its call, not as a prop of it. */
    const rendersBeside = (node: MarkupElement): boolean => node.isComponent && node.children.length > 0 && onlyRenderCallback(node.children) === null;

    /** Emits one node as an expression, or, for a component that renders beside, as two statements: `start` begins its call's. */
    function emitNode(node: MarkupElement | MarkupFragment, start: string | null = null): void
    {
        const saved = markupNamespace;
        if (node.kind === 'element')
        {
            markupNamespace = node.context ?? node.namespace;
        }
        emitNodeContents(node, start);
        markupNamespace = saved;
    }

    function emitNodeContents(node: MarkupElement | MarkupFragment, start: string | null): void
    {
        if (node.kind === 'fragment')
        {
            builder.emit('[');
            node.children.forEach((child, index) =>
            {
                if (index > 0)
                {
                    builder.emit(', ');
                }
                emitChild(child);
            });
            builder.emit(']');
            return;
        }

        if (node.isComponent)
        {
            const hasChildren = node.children.length > 0;
            const emitTag = (): void =>
            {
                // Copy the tag identifier verbatim so TypeScript resolves the component symbol at the
                // span the author wrote, where its diagnostics anchor.
                if (isTagName(node.tag, true))
                {
                    builder.copy(node.start + 1, node.start + 1 + node.tag.length, 'tag');
                    return;
                }
                // A tag that names no component has a finding of its own. Any value stands for what it renders, and the
                // first name in it is read, so that TypeScript does not call it unused.
                builder.emit(`(${ /^[\w$]+/.exec(node.tag)?.[0] } as any)`);
            };

            // A single render-callback child is passed as the REAL `children:` prop so TypeScript contextually
            // types its parameters from the component's declared children signature (e.g. `For`'s
            // `(item: T, index) => HTMLElement`), instead of the type-neutral __azRender projection that widens
            // them to `any`. The callback BODY is still projected (imports register, its code is checked) since
            // it is emitted in place. A component that does not declare a callable `children` correctly rejects
            // a render-callback child. Markup children stay on the loose path below.
            const renderChild = hasChildren ? onlyRenderCallback(node.children) : null;
            if (renderChild)
            {
                // <For>'s runtime children receives GETTERS ((item: () => T, index: () => number)),
                // but markup reads the params as VALUES (codegen appends the calls). __azRow is the
                // typed adapter that keeps the author's arrow value-typed while satisfying the
                // getter-typed children prop - the row var types as T, not () => T. The `each`
                // expression is passed THROUGH the adapter so T infers from a value argument
                // (contextual-return inference through an adapter is not reliable); re-emitting a
                // source span is precedented by the form initial's doubled emission.
                const eachAttr = node.tag === 'For'
                    ? node.attributes.find(a => !a.spread && a.name === 'each' && a.value.kind === 'expression')
                    : undefined;
                const isForRow = node.tag === 'For';
                usedRow = usedRow || isForRow;
                emitTag();
                builder.emit('(');
                emitProps(node.attributes, () =>
                {
                    // A callback the component does not take, or one of another type, is reported over it.
                    const rendered = expressionSpan(source, renderChild.start, renderChild.end);
                    builder.standFor(rendered.start, rendered.end, 'attribute', () => builder.emit('children'));
                    if (isForRow)
                    {
                        builder.emit(': __azRow(');
                        if (eachAttr !== undefined)
                        {
                            const span = attrExprSpan(source, eachAttr);
                            emitCode(span.start, span.end);
                        }
                        else
                        {
                            builder.emit('undefined');
                        }
                        builder.emit(', ');
                        emitCode(renderChild.start, renderChild.end);
                        builder.emit(')');
                        return;
                    }
                    builder.emit(': ');
                    emitCode(renderChild.start, renderChild.end);
                }, node);
                builder.emit(')');
                return;
            }

            // Binding attributes (`let=` / `index=`, vocabulary-gated by tag) declare subtree
            // names. They are NOT props: their identifiers become the parameters of a typed
            // adapter so the name INFERS its narrowed type from `when`/`each` - the same
            // pass-the-source-through-a-value-argument device as `__azRow`.
            const letAttr = node.attributes.find(a => !a.spread && a.name === 'let'
                && isBindingAttr(node.tag, 'let') && a.value.kind === 'expression');
            const indexAttr = node.attributes.find(a => !a.spread && a.name === 'index'
                && isBindingAttr(node.tag, 'index') && a.value.kind === 'expression');
            const propAttrs = letAttr !== undefined || indexAttr !== undefined
                ? node.attributes.filter(a => a !== letAttr && a !== indexAttr)
                : node.attributes;

            if (hasChildren && (letAttr !== undefined || indexAttr !== undefined))
            {
                const sourceAttrName = node.tag === 'For' ? 'each' : 'when';
                const sourceAttr = node.attributes.find(a => !a.spread && a.name === sourceAttrName && a.value.kind === 'expression');

                usedRender = true;
                if (node.tag === 'For')
                {
                    usedForNames = true;
                }
                else
                {
                    usedNarrow = true;
                }

                builder.emit(`${ start === null ? '(' : ';' }__azRender(() => ${ node.tag === 'For' ? '__azForNames' : '__azNarrow' }(`);
                if (sourceAttr !== undefined)
                {
                    const span = attrExprSpan(source, sourceAttr);
                    emitCode(span.start, span.end);
                }
                else
                {
                    builder.emit('undefined');
                }
                builder.emit(', (');
                if (letAttr !== undefined)
                {
                    const span = attrExprSpan(source, letAttr);
                    emitCode(span.start, span.end);
                }
                else
                {
                    // Index-only For: the value slot is occupied but unnamed.
                    builder.emit('_v');
                }
                if (indexAttr !== undefined)
                {
                    builder.emit(', ');
                    const span = attrExprSpan(source, indexAttr);
                    emitCode(span.start, span.end);
                }
                builder.emit(') => ');
                emitChildrenValue(node.children);
                builder.emit(start === null ? ')), ' : `));\n${ start }(`);
                emitTag();
                builder.emit('(');
                emitProps(propAttrs, childrenSpread, node);
                builder.emit('))');
                return;
            }

            // Otherwise project the children through a type-neutral `__azRender(...)`, then the comma operator
            // keeps the component CALL as the expression's value: `(__azRender(<children>), Comp({ ... }))`.
            // For `Show`/`Match`, the `when` condition is threaded in as a NARROWING guard so the children
            // type-check with it narrowed (e.g. a `T | null` `when` is non-null inside).
            if (hasChildren)
            {
                usedRender = true;
                builder.emit(start === null ? '(__azRender(' : ';__azRender(');
                emitChildrenRender(node.children, narrowingGuard(node));
                builder.emit(start === null ? '), ' : `);\n${ start }(`);
            }
            emitTag();
            // Always a `Name({ ... })` call (never `Name()`), so a component with a REQUIRED props type is
            // checked: `<Card/>` -> `Card({})` surfaces the missing prop.
            builder.emit('(');
            emitProps(propAttrs, hasChildren ? childrenSpread : null, node);
            builder.emit(')');
            if (hasChildren)
            {
                builder.emit(')');
            }
            return;
        }

        usedRuntime.add('h');
        builder.emit(`h(${ quoteString(node.tag) }, `);
        emitProps(node.attributes, null, node);
        for (const child of node.children)
        {
            builder.emit(', ');
            emitChild(child);
        }
        builder.emit(')');
    }

    /**
     * Rewrites one reactive keyword construct (top-level OR nested) to its type-equivalent TS form. `kind` maps its
     * code as the code around it is mapped, so a block inside an attribute is checked as part of the attribute.
     */
    const emitConstruct = (c: BodyItem, kind: MappingKind): void =>
    {
        switch (c.kind)
        {
            case 'state':
            {
                const parsed = parseDeclarationSlice(source, c);
                const first = parsed?.initializer;
                builder.emit('let ');
                // A type can start with `<`, as markup does.
                const typeEnd = first === undefined || parsed?.type === undefined ? c.nameStart : parsed.mapPos(parsed.type.getEnd());
                builder.copy(c.nameStart, typeEnd, kind);
                emitCode(typeEnd, c.valueEnd, kind);
                builder.emit(';\n');
                // TypeScript narrows a variable to what it was last given, so a read in markup would see the initial value's
                // type alone, while the state may hold any value of its type by then. An assignment of `any` gives the
                // declared type back. Without a type only true, false and a member of an enum need it.
                if (first !== undefined && (typeEnd !== c.nameStart || first.kind === ts.SyntaxKind.TrueKeyword || first.kind === ts.SyntaxKind.FalseKeyword || ts.isPropertyAccessExpression(first)))
                {
                    usedAny = true;
                    builder.emit(`${ c.name } = __azAny;\n`);
                }
                return;
            }
            case 'derived':
            case 'deferred':
                builder.emit('const ');
                emitCode(c.nameStart, c.valueEnd, kind);
                builder.emit(';\n');
                return;
            case 'form':
            {
                // `form NAME = { ...initial } [with { validate, onSubmit }]` projects to
                // `Object.assign(createForm({ initial: { ...initial }, ...with }), { ...initial })`, typed
                // `FormApi<T> & T`. The `createForm` half gives the API (`NAME.errors()`, `NAME.handleSubmit`,
                // `NAME.submitting()`); the `& T` half (the initial object again) makes FIELD access
                // (`NAME.field`, and the `bind:` write `NAME.field = v`) type-check directly - the same
                // shape codegen produces by rewriting field reads/writes to values()/setValue. The projection
                // is type-check-only, so the doubled initial costs nothing at runtime.
                const parsed = parseDeclarationSlice(source, c);
                const initStart = parsed?.initializer ? parsed.mapPos(nodeStart(parsed.initializer, parsed.sourceFile)) : null;
                const initEnd = parsed?.initializer ? firstBindingEnd(source, c, parsed) : null;
                const emitInitial = (): void =>
                {
                    if (initStart !== null && initEnd !== null)
                    {
                        emitCode(initStart, initEnd, kind);
                    }
                    else
                    {
                        builder.emit('{}');
                    }
                };
                if (c.isArray)
                {
                    // `form NAME[] = { ...blankRow } [with { ... }]` projects to
                    // `createFieldArray({ blank: () => ( ...blankRow ), <with-interior> })`, typed
                    // `FieldArrayApi<T>`. Like a factory it reads explicitly (NAME.rows()/NAME.append()),
                    // so there is no `& T` field-sugar half; row field access is sugared on the <For> row
                    // variable instead.
                    usedRuntime.add(RUNTIME_FN_FIELD_ARRAY);
                    builder.emit('const ');
                    builder.copy(c.nameStart, c.nameEnd, kind);
                    // Wrap with __azRowForm (declared in finalize) so `NAME.rows()` types each row as
                    // `FieldArrayRow<R> & R`. Because a `<For>` render-callback child is contextually typed
                    // from `ForProps<FieldArrayRow<R> & R>`, that `& R` half is what types the row variable's
                    // field access (`row.field`, `bind:value={row.field}`) - mirroring the runtime rewrite to
                    // `row.form.values().field`. The createFieldArray config still type-checks (it is wrapped).
                    builder.emit(` = __azRowForm(${ RUNTIME_FN_FIELD_ARRAY }({ blank: () => (`);
                    emitInitial();
                    builder.emit(')');
                    if (c.optionsStart !== null && c.optionsEnd !== null)
                    {
                        builder.emit(', ');
                        emitCode(c.optionsStart + 1, c.optionsEnd - 1, kind);
                    }
                    builder.emit(' }));\n');
                    return;
                }
                usedRuntime.add(RUNTIME_FN.form);
                builder.emit('const ');
                builder.copy(c.nameStart, c.nameEnd, kind);
                builder.emit(` = Object.assign(${ RUNTIME_FN.form }({ `);
                builder.standFor(initStart ?? c.nameStart, initEnd ?? c.nameEnd, kind, () => builder.emit('initial'));
                builder.emit(': (');
                emitInitial();
                builder.emit(')');
                if (c.optionsStart !== null && c.optionsEnd !== null)
                {
                    // INLINE the with-clause interior as direct config properties (not a `...spread` of a
                    // separately-typed object) so `onSubmit`/`validate` get their `values` param contextually
                    // typed as the inferred field shape `T` from `FormConfig<T>`.
                    builder.emit(', ');
                    emitCode(c.optionsStart + 1, c.optionsEnd - 1, kind);
                }
                builder.emit(' }), (');
                emitInitial();
                builder.emit('));\n');
                return;
            }
            case 'resource':
            case 'stream':
            case 'store':
            case 'selector':
            {
                // A factory reads explicitly (NAME.data() / NAME(key)), so it must be typed as what the
                // runtime returns - project the REAL createX(...) call so TypeScript infers Resource<T> /
                // Stream<T> / the store / the selector. (state/derived above instead type the VALUE,
                // because they read plain.) factoryPlan supplies the source and option ranges moved into
                // separate arguments, so TypeScript can report errors at their original positions.
                const parsed = parseDeclarationSlice(source, c);
                const optsText = c.optionsStart !== null && c.optionsEnd !== null ? source.slice(c.optionsStart, c.optionsEnd) : null;
                const plan = factoryPlan(c.kind, optsText, parsed?.initializer);
                usedRuntime.add(plan.fn);

                const valueStart = parsed?.initializer ? parsed.mapPos(nodeStart(parsed.initializer, parsed.sourceFile)) : c.nameEnd;
                const valueEnd = parsed?.initializer ? firstBindingEnd(source, c, parsed) : c.valueEnd;

                builder.emit('const ');
                builder.copy(c.nameStart, c.nameEnd, kind);
                builder.emit(` = ${ plan.fn }(`);
                if (plan.spans?.source && c.optionsStart !== null)
                {
                    builder.emit('() => ');
                    emitWrapped(c.optionsStart + plan.spans.source.start, c.optionsStart + plan.spans.source.end, kind);
                    builder.emit(', ');
                }
                if (plan.wrapValue)
                {
                    builder.emit('() => ');
                    emitWrapped(valueStart, valueEnd, kind);
                }
                else
                {
                    emitCode(valueStart, valueEnd, kind);
                }
                if ((plan.rest !== null || plan.opts !== null) && c.optionsStart !== null && c.optionsEnd !== null)
                {
                    builder.emit(', ');
                    if (plan.spans)
                    {
                        builder.emit('{ ');
                        for (const [index, prop] of plan.spans.rest.entries())
                        {
                            if (index > 0)
                            {
                                builder.emit(', ');
                            }
                            emitCode(c.optionsStart + prop.start, c.optionsStart + prop.end, kind);
                        }
                        builder.emit(' }');
                    }
                    else
                    {
                        emitCode(c.optionsStart, c.optionsEnd, kind);
                    }
                }
                builder.emit(');\n');
                return;
            }
            case 'effect':
            case 'wrapper':
                // A reactive body (effect, or a batch/untrack/cleanup/dispose wrapper) type-checks its
                // statements in component scope. It is wrapped in an ARROW (not a bare block) so a `return`
                // inside - an early-return guard, or an effect's cleanup `return () => ...` - is scoped to the
                // callback exactly as the runtime wraps it (`createEffect(() => {...})`), and never leaks into
                // the component function's own return type.
                builder.emit('void (() => {');
                emitCode(c.bodyStart, c.bodyEnd, kind, true);
                builder.emit('});\n');
                return;
            case 'watch':
            {
                // `watch (deps) [(params)] { body }` -> `on([() => (dep), ...], (params) => { body })`, so the
                // dependency types flow into `values`/`prev` exactly as the runtime `on` infers them.
                usedRuntime.add(RUNTIME_FN.watch);
                builder.emit(`;${ RUNTIME_FN.watch }([`);
                const deps = splitTopLevelCommaSpans(source, c.depsStart, c.depsEnd);
                deps.forEach((dep, index) =>
                {
                    if (index > 0)
                    {
                        builder.emit(', ');
                    }
                    builder.emit('() => (');
                    emitCode(dep.start, dep.end, kind);
                    builder.emit(')');
                });
                builder.emit('], (');
                if (c.paramsStart !== null && c.paramsEnd !== null)
                {
                    builder.copy(c.paramsStart, c.paramsEnd, kind);
                }
                builder.emit(') => {');
                emitCode(c.bodyStart, c.bodyEnd, kind, true);
                builder.emit('});\n');
                return;
            }
            default:
                // props / markup / opaque-statements are never produced by findConstructs.
                return;
        }
    };

    /** Emits an element or a component's call as a statement that begins with `start`. */
    const emitCall = (node: MarkupElement, start: string): void =>
    {
        const beside = rendersBeside(node);
        if (!beside)
        {
            builder.emit(start);
        }
        emitNode(node, beside ? start : null);
        builder.emit(';\n');
    };

    let roots = 0;

    /**
     * Emits the calls a component's root makes, as statements, and answers an expression of their type. Were they part of the
     * expression, TypeScript would infer the component's type from all they are given, and give up where that renders the
     * component again or reads a route that loads it. An element or a built-in returns one type for every call. Any other
     * component goes to a variable without a type, which TypeScript gives what the function returns without a look at the
     * arguments.
     */
    const emitRoot = (node: MarkupChild | MarkupFragment): string =>
    {
        if (node.kind === 'text')
        {
            return quoteString(node.value);
        }
        if (node.kind === 'fragment')
        {
            return `[${ node.children.map(emitRoot).join(', ') }]`;
        }
        const name = `__azRoot${ roots++ }`;
        if (node.kind === 'expression')
        {
            builder.emit(`const ${ name } = `);
            emitChild(node);
            builder.emit(';\n');
            return name;
        }
        const called = node.isComponent ? BUILTIN_SET.has(node.tag) && !moduleScope().shadowed.has(node.tag) ? node.tag : null : 'h';
        if (called === null)
        {
            emitCall(node, `let ${ name }; ${ name } = `);
            return name;
        }
        usedReturned = true;
        emitCall(node, ';');
        return `null as unknown as __AzReturned<typeof ${ called }>`;
    };

    /** Projects one component to a typed TS function with its reactive body rewritten and markup returned. */
    const projectComponent = (component: ComponentDecl): void =>
    {
        builder.emit('function ');
        builder.copy(component.nameStart, component.nameEnd, 'script');
        if (component.typeParams)
        {
            builder.copy(component.typeParams.start, component.typeParams.end, 'script');
        }

        // Props parameter: the type comes from the component's parameter annotation (a named interface or
        // an inline object type - both land in `param.typeSpan` identically). A prop-less component takes
        // no parameter (so `App()` / `<App/>` call with zero arguments). `props` is given a DEFAULT
        // (`= undefined as unknown as P`), which makes the parameter optional - a `.ts` caller of a
        // prop-less component can write `App()`, and `App` is assignable to a zero/one-arg component type -
        // WITHOUT typing `props` as `P | undefined` (so `props.x` reads in the body still type-check). A
        // required prop is still enforced because a `<Card/>` projects to `Card({})` and `{}` is checked
        // against the (required-membered) props type.
        const param = component.propsParam
            ? parseComponentParam(source.slice(component.propsParam.start, component.propsParam.end), component.propsParam.start)
            : { typeSpan: null, patternSpan: null };
        let propsTypeText: string;
        const receiver = param.patternSpan ? componentPropNames(source, component).propReceiver : 'props';
        builder.emit(`(${ receiver }: `);
        if (param.typeSpan)
        {
            builder.copy(param.typeSpan.start, param.typeSpan.end, 'script');
            propsTypeText = source.slice(param.typeSpan.start, param.typeSpan.end);
        }
        else
        {
            builder.emit('{}');
            propsTypeText = '{}';
        }
        builder.emit(' = (undefined as unknown as ' + propsTypeText + ')) {\n');

        // Destructured props are readonly aliases. Type their defaults in parameter scope and keep
        // the original binding span, where their diagnostics anchor. The body needs its own function scope:
        // even its var and function declarations cannot shadow a name used by a parameter default.
        if (param.patternSpan)
        {
            builder.emit('const ');
            builder.copy(param.patternSpan.start, param.patternSpan.end, 'script');
            builder.emit(` = ${ receiver };\nreturn (() => {\n`);
        }

        let lastMarkup = -1;
        component.body.forEach((item, index) =>
        {
            if (item.kind === 'markup')
            {
                lastMarkup = index;
            }
        });

        component.body.forEach((item, index) =>
        {
            if (item.kind === 'opaque-statements')
            {
                emitCode(item.start, item.end, 'script', true);
                builder.emit('\n');
                return;
            }
            if (item.kind === 'markup')
            {
                // The rendered output. The last markup is the component's return value, so its inferred
                // type IS the component's real return type (`h()` returns HTMLElement; a control-flow
                // root returns MountNode).
                collect(item.node);
                if (index !== lastMarkup)
                {
                    builder.emit(';(');
                    emitNode(item.node);
                    builder.emit(');\n');
                }
                else if (item.node.kind === 'element' && item.node.tag === component.name)
                {
                    // Of a call of the function itself TypeScript takes no type for what it returns.
                    emitCall(item.node, 'return ');
                }
                else
                {
                    builder.emit(`return (${ emitRoot(item.node) });\n`);
                }
                return;
            }
            emitConstruct(item, 'script');
        });
        if (param.patternSpan)
        {
            builder.emit('})();\n');
        }
        builder.emit('}\n');
    };

    // Top-level transform: opaque regions are emitted as code (nested constructs lowered, markup within
    // them expanded); components are projected to functions; the style section is dropped. The leading
    // `export` / `export default` lives in the preceding opaque region, so it glues onto the emitted
    // `function Name` and the export form carries through.
    try
    {
        for (const item of module.items)
        {
            // The style section projects to NOTHING, so its offsets carry no mapping. That is what
            // makes the checker correct without knowing the section exists: its rule for an
            // unmapped region is already "drop it", so TypeScript never sees CSS and no diagnostic
            // can land inside it.
            if (item.kind === 'style')
            {
                continue;
            }
            if (item.kind === 'opaque')
            {
                emitCode(item.start, item.end, 'script', true);
            }
            else
            {
                projectComponent(item);
            }
        }
    }
    catch (error)
    {
        // Last line of defence for the recursion depth: every walker this projection drives is
        // depth-capped, but a RangeError carries no position, and raw it escapes as an internal crash
        // out of the ONE lowering every type check runs. Report it where the deepest region started.
        if (error instanceof RangeError)
        {
            throw markupDepthError(lastMarkupStart);
        }
        throw error;
    }

    if (usedRuntime.has('Show'))
    {
        // A module binding already gives TypeScript the tag's type. Redeclaring it as
        // the framework Show would hide a local factory or conflict with a default import.
        const { imports, shadowed } = moduleScope();
        if (imports.has('Show') || shadowed.has('Show'))
        {
            usedRuntime.delete('Show');
        }
    }
    return finalize(builder, source, usedRuntime, usedHandler, usedRef, usedBox, usedChildren, usedRender, usedRow, usedNarrow, usedForNames, usedAny, usedGiven, usedField, usedReturned, usedShown);
}

/** Re-bases every offset field of a {@link BodyItem} returned by a sub-region scan onto the full source. */
function shiftConstruct(c: BodyItem, delta: number): BodyItem
{
    const out = { ...c } as Record<string, unknown>;
    for (const field of OFFSET_FIELDS)
    {
        if (typeof out[field] === 'number')
        {
            out[field] = (out[field]) + delta;
        }
    }
    return out as unknown as BodyItem;
}

/**
 * Appends the ambient declarations the projection references - the `AzerothHandler` event-typing helper
 * (when a host handler used it) and `declare const` bindings for `h` / `on` / the built-in components the
 * markup used - so the virtual module type-checks in any `ts.Program`. They are APPENDED (after all user
 * code) and ambient/module-scoped, so user offsets are unchanged and the segments map 1:1 with no shift.
 */
function finalize(builder: Builder, source: string, usedRuntime: Set<string>, usedHandler: boolean, usedRef: boolean, usedBox: boolean, usedChildren: boolean, usedRender: boolean, usedRow: boolean, usedNarrow: boolean, usedForNames: boolean, usedAny: boolean, usedGiven: boolean, usedField: boolean, usedReturned: boolean, usedShown: boolean): VirtualCode
{
    const parts: string[] = [];
    if (usedHandler)
    {
        parts.push(AZEROTH_HANDLER_DECL);
    }
    if (usedRef)
    {
        parts.push(AZEROTH_REF_DECL);
    }
    if (usedBox)
    {
        parts.push(AZEROTH_BOX_DECL);
    }
    if (usedChildren)
    {
        // Satisfies any declared `children` prop without checking the markup children's value.
        parts.push('declare const __children: { children: any };');
    }
    if (usedRender)
    {
        // Projects a component's MARKUP children (for import usage and their own checks) without type-checking them
        // against the parent's `children` type. A render-callback child does NOT go through here - it is
        // passed as the real typed `children:` prop so its parameters infer from the component's signature -
        // so the only values reaching __azRender are markup thunks / narrowing guards, hence `() => unknown`.
        parts.push('declare function __azRender(render: () => unknown): void;');
    }
    for (const name of usedRuntime)
    {
        if (name === 'Show' || !alreadyImports(source, name))
        {
            parts.push(`declare const ${ name }: typeof import('${ RUNTIME_MODULE }').${ name };`);
        }
    }
    if (usedRuntime.has(RUNTIME_FN_FIELD_ARRAY))
    {
        // Projection-only helper: re-types `NAME.rows()` so each row is `FieldArrayRow<R> & R`. The `& R`
        // half is what makes an array-form `<For>` row variable's field access type-check (mirroring the
        // runtime rewrite of `row.field` to `row.form.values().field`); the rest of FieldArrayApi is kept.
        parts.push(
            `declare function __azRowForm<R extends object>(fa: import('${ RUNTIME_MODULE }').FieldArrayApi<R>): `
            + `Omit<import('${ RUNTIME_MODULE }').FieldArrayApi<R>, 'rows'> `
            + `& { rows: () => Array<import('${ RUNTIME_MODULE }').FieldArrayRow<R> & R> };`
        );
    }
    if (usedRow)
    {
        // Projection-only adapter for <For> render callbacks: the author's arrow keeps VALUE-typed
        // params (`item.name` type-checks against T) while the returned function satisfies the
        // runtime's getter-typed children prop. Mirrors codegen's rewrite of row reads to `item()`.
        // T infers from the passed-through `each` VALUE (argument inference is deterministic where
        // contextual-return inference through an adapter is not); NoInfer keeps the untyped author
        // lambda from polluting it.
        parts.push(
            'declare function __azRow<T, R>(each: readonly T[] | (() => readonly T[]) | undefined, '
            + 'fn: (item: NoInfer<T>, index: number) => R): '
            + '(item: () => T, index: () => number) => R;'
        );
    }
    if (usedNarrow)
    {
        // Types a `let=` binding: the parameter infers NonNullable of `when` from a VALUE
        // argument (the same device as __azRow). The thunk overload first, so the
        // legitimate `when={ () => cond }` form unwraps to the thunk's result.
        parts.push(
            'declare function __azNarrow<T, R>(when: () => T, body: (value: NonNullable<T>) => R): R;\n'
            + 'declare function __azNarrow<T, R>(when: T, body: (value: NonNullable<T>) => R): R;'
        );
    }
    if (usedForNames)
    {
        // Types `<For let= index=>`: item infers from `each`, index is a plain number -
        // matching the language's bare-read semantics for both.
        parts.push(
            'declare function __azForNames<T, R>(each: () => readonly T[] | null | undefined, row: (item: T, index: number) => R): R;\n'
            + 'declare function __azForNames<T, R>(each: readonly T[] | null | undefined, row: (item: T, index: number) => R): R;'
        );
    }
    if (usedAny)
    {
        parts.push('declare const __azAny: any;');
    }
    if (usedGiven)
    {
        // A handler beside a `bind:`, which may be null, undefined or false for none.
        parts.push('declare function __azGiven<T>(handler: T | null | undefined | false): T;');
    }
    if (usedField)
    {
        // What a form's setter may be given for a field: text for a number, which it converts. One that starts as null has
        // no other type to hold a value to.
        parts.push('type __AzField<Held> = [Held] extends [null | undefined] ? any : Held | string;');
    }
    if (usedReturned)
    {
        // ReturnType, by a name no module has.
        parts.push('type __AzReturned<F> = F extends (...args: any) => infer R ? R : any;');
    }
    if (usedShown)
    {
        // What a fallback prop F takes in markup: the function, or what it would answer.
        parts.push(
            'type __AzShown<F> = unknown extends F ? unknown : F extends (...given: any) => infer R ? F | R : never;\n'
            + 'declare function __azShown<F>(value: NoInfer<__AzShown<F>>): F;'
        );
    }
    if (parts.length === 0)
    {
        return { code: builder.out, mapping: new CodeMapping(builder.segments, builder.standIns) };
    }
    return { code: `${ builder.out }\n${ parts.join('\n') }\n`, mapping: new CodeMapping(builder.segments, builder.standIns) };
}

/** Whether a state is declared without a type or a value TypeScript could take one from, as in `state picked = null;`. */
function startsUntyped(source: string, name: string): boolean
{
    return new RegExp(`\\bstate\\s+${ name.replaceAll('$', '\\$') }\\s*(?:=\\s*(?:null|undefined)\\s*)?(?:;|with\\b)`, 'u').test(source);
}

/** Trimmed inner span of an attribute whose value is `{expr}`. */
function attrExprSpan(source: string, attr: MarkupAttribute): Span
{
    return expressionSpan(source, source.indexOf('{', attr.start) + 1, attr.end - 1);
}

/** Trimmed span of the argument of a `{...spread}` attribute. */
function spreadSpan(source: string, attr: MarkupAttribute): Span
{
    return expressionSpan(source, spreadArgument(source, attr.start + 1), attr.end - 1);
}
