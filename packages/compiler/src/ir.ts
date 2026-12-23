/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * The Render Plan IR: a target-independent description of how a component's output is built and updated. This is the
 * single source of truth: one IR is lowered to the DOM target, to SSR, and to hydration - so the
 * framework never hand-syncs two emitters again.
 *
 * SHAPE:
 *   - `template` is the STATIC skeleton (elements, static text, fragments) with `hole` markers at
 *     every dynamic text insertion point and `slot` markers at every component/control-flow position.
 *     It is structural, NOT an HTML string, so each target serializes it its own way (DOM clones it,
 *     SSR stringifies it, hydrate walks it). Every node carries an `id`; codegen turns ids into DOM
 *     walk paths (firstChild/nextSibling).
 *   - `bindings` are the DYNAMIC operations, each targeting a template node `id`. A binding reads its
 *     expression's dependency set (ReactiveExpr.deps): non-empty -> a targeted effect; empty ->
 *     evaluated once (not reactive), and bakeable into the template when also `pure`. The explicit
 *     ReactiveExpr.reactive flag can override this choice (see {@link isReactive}).
 *
 * Control-flow (Show/For/...) and user components are `component` bindings (builtin:true for the
 * runtime built-ins) that target a `slot` template node - their co-range position in
 * the static skeleton. They remain runtime components; compiling them away is future work that slots
 * in as new binding kinds without disturbing this contract.
 *
 * Pure DATA - no `typescript` import - so this module can feed every layer (compiler output, SSR,
 * tooling) without dragging the compiler into their graphs.
 *
 * @see {@link RenderPlan} - the top-level build-and-update plan
 * @see {@link TemplateNode} - the static skeleton node union
 * @see {@link Binding} - the dynamic-operation union
 * @internal Compiler IR; not part of the package's public API.
 */

import type { HostNamespace } from 'azerothjs/semantics';
import type { MarkupContext, Span } from './types.ts';
import type { Dep } from './dep.ts';

/**
 * An expression to evaluate, with the reactivity facts analysis computed. `deps`
 * empty means the value never changes after setup (no effect needed);
 * `pure` (conservative) means it has no side effects, so a depless+pure value
 * can be baked straight into the template.
 */
export interface ReactiveExpr
{
    /** Source span of the expression (codegen emits this slice, projecting nested markup). */
    span: Span;
    /** Placement for markup embedded in this expression. */
    namespace?: MarkupContext;
    /** Reactive sources read; empty => not reactive. */
    deps: Dep[];
    /** Conservative purity (may be refined later). */
    pure: boolean;
    /**
     * Explicit reactivity overrides the dependency-derived default when supplied.
     */
    reactive?: boolean;
}

// --- Template (static skeleton) ---

/** A node in the static template. */
export type TemplateNode = TemplateElement | TemplateText | TemplateFragment | TemplateHole | TemplateSlot;

/** A static attribute baked into the template. `value: true` is a boolean attribute. */
export interface StaticAttr
{
    name: string;
    value: string | true;
}

/** A static host element. */
export interface TemplateElement
{
    kind: 'element';
    id: number;
    tag: string;
    namespace?: HostNamespace;
    /** A parser-stable group for a mixed table's fresh clone. SSR/adoption see its logical children. */
    cloneOnlyGroup?: true;
    attrs: StaticAttr[];
    children: TemplateNode[];
}

/** The HTML local name of a host, or null for foreign elements and non-element nodes. */
export function htmlTagOf(node: TemplateNode): string | null
{
    return node.kind === 'element' && (node.namespace ?? 'html') === 'html' ? node.tag.toLowerCase() : null;
}

const TABLE_LITERALS = new Set(['caption', 'colgroup', 'col', 'thead', 'tbody', 'tfoot', 'tr', 'script', 'style', 'template']);

/** Static children accepted by the table parser without foster-parenting. */
export function isTableLiteral(node: TemplateNode): boolean
{
    return node.kind === 'text' ? !/[^\t\n\f\r ]/.test(node.value) : TABLE_LITERALS.has(htmlTagOf(node) ?? '');
}

/** Static text content. */
export interface TemplateText
{
    kind: 'text';
    id: number;
    value: string;
}

/** A wrapperless children list (`<>...</>` or a component's children). */
export interface TemplateFragment
{
    kind: 'fragment';
    id: number;
    children: TemplateNode[];
}

/**
 * A reactive text/child insertion point. A `text` binding targets this `id` to
 * supply the live content; the serializer leaves the reactive-hole markers here
 * (`<!--[--><!--]-->` for DOM/clone, `<!--[-->value<!--]-->` for SSR). Component
 * and control-flow positions use a {@link TemplateSlot} instead.
 */
export interface TemplateHole
{
    kind: 'hole';
    id: number;
}

/**
 * A control-flow / component slot (`<Show>`, `<For>`, `<Switch>`, `<Dynamic>`, a
 * user component) in the static skeleton. The `component` binding targeting this
 * `id` drives its content. Serializes to the CO-RANGE marker
 * (`<!--azc:type--><!--/azc-->`), distinct from a {@link TemplateHole}'s
 * reactive-hole markers, so the unified backends adopt each correctly.
 * Distinguishing a component slot from a text hole is what lets
 * a component containing a `<For>` lower as a clonable host skeleton with a slot,
 * instead of falling back to the h() pipeline wholesale.
 */
export interface TemplateSlot
{
    kind: 'slot';
    id: number;
}

// --- Bindings (dynamic operations on template nodes) ---

/** A dynamic operation attached to a template node by `target` id. */
export type Binding =
    | TextBinding
    | AttributeBinding
    | PropertyBinding
    | EventBinding
    | BindBinding
    | ClassBinding
    | StyleBinding
    | SpreadBinding
    | RefBinding
    | ComponentBinding;

/** Reactive child/text content at a `hole`. */
export interface TextBinding
{
    kind: 'text';
    target: number;
    expr: ReactiveExpr;
}

/**
 * A reactive attribute on an element. The attribute-vs-DOM-property routing is the
 * runtime's decision (the semantics table ATTRIBUTES, applied inside setProp), so the IR
 * carries only the name - a compiler-side copy of that classification would be a second
 * owner that could drift.
 */
export interface AttributeBinding
{
    kind: 'attribute';
    target: number;
    name: string;
    expr: ReactiveExpr;
}

/**
 * A CONSTANT DOM-property write (`innerHTML="<b>x</b>"`, `textContent="hi"`). It carries a literal
 * value, not an expression, because it comes from a STATIC attribute - one that cannot be baked into
 * the template: a content property written as an HTML attribute is inert in the clone, while the h()
 * path writes the element's content, so one artifact would render two different DOMs. Routing it here
 * puts both render modes on the same property write.
 */
export interface PropertyBinding
{
    kind: 'property';
    target: number;
    name: string;
    value: string | true;
}

/** An event handler on an element. Handlers are values, never reactive. */
export interface EventBinding
{
    kind: 'event';
    target: number;
    /** DOM event name (lower-cased, e.g. `click`). */
    event: string;
    /** Source span of the handler expression. */
    handler: Span;
}

/**
 * A two-way binding from a `bind:value` / `bind:checked` directive on a form control. It lowers to BOTH a
 * reactive write of the DOM `prop` (`el.value = state()`) and a listener on `event` that writes the typed
 * value back to the state (`state = e.target.value`, rewritten to its setter). The bound expression must
 * be a writable `state` - assigning a `derived` is rejected by the reactive rewrite.
 */
export interface BindBinding
{
    kind: 'bind';
    target: number;
    /** The DOM property bound in both directions (`value` | `checked`). */
    prop: string;
    /** The DOM event that writes back (`input` for value, `change` for checked). */
    event: string;
    /** Source span of the bound state expression (the `{state}` interior). */
    expr: Span;
}

/**
 * The combined class of an element that uses at least one `class:name={cond}` directive. It merges a
 * static `class="..."` (base), a dynamic `class={expr}` (dynamic), and each `class:name={cond}` toggle
 * into ONE reactive class string: `[base, dynamic, cond && 'name', ...].filter(Boolean).join(' ')`. Only
 * emitted when a `class:` directive is present; otherwise `class` lowers as an ordinary attribute.
 */
export interface ClassBinding
{
    kind: 'class';
    target: number;
    /** A static `class="..."` value to prepend, or null. */
    base: string | null;
    /** A dynamic `class={expr}` span to merge, or null. */
    dynamic: Span | null;
    /** Each `class:name={cond}` directive: the class name and its condition span. */
    toggles: { name: string; expr: Span }[];
}

/**
 * The combined inline style of an element that uses at least one `style:prop={value}` directive. It
 * merges a static `style="..."` (base), a dynamic `style={expr}` (dynamic), and each `style:prop={value}`
 * into ONE reactive style string: `[base, dynamic, 'prop: ' + value, ...].filter(Boolean).join('; ')`.
 * Only emitted when a `style:` directive is present; otherwise `style` lowers as an ordinary attribute.
 */
export interface StyleBinding
{
    kind: 'style';
    target: number;
    /** A static `style="..."` value to prepend, or null. */
    base: string | null;
    /** A dynamic `style={expr}` span to merge, or null. */
    dynamic: Span | null;
    /** Each `style:prop={value}` directive: the CSS property and its value span. */
    props: { name: string; expr: Span }[];
}

/** A `{...spread}` props application on an element. */
export interface SpreadBinding
{
    kind: 'spread';
    target: number;
    expr: ReactiveExpr;
}

/** A `ref` on an element. */
export interface RefBinding
{
    kind: 'ref';
    target: number;
    /** Source span of the ref expression. */
    ref: Span;
}

/** A component (or built-in control-flow) invocation filling a `hole`. */
export interface ComponentBinding
{
    kind: 'component';
    target: number;
    /** Tag as written (`Counter`, `Foo.Bar`, `Show`, `For`). */
    tag: string;
    /** True for runtime built-ins (`Show`/`For`/...) the compiler auto-imports. */
    builtin: boolean;
    props: PropEntry[];
    children: ComponentChildren | null;
}

/**
 * One entry in a component's props. An `event` entry is a CALLBACK PROP, not a DOM event:
 * `name` is the exact props key the component receives (`onSideChange`, verbatim from the
 * author) - carried whole so no later stage re-derives it. Only `bind` stores a DOM-style
 * event tail (`input`/`change`), because its write-back callback is compiler-synthesized.
 */
export type PropEntry =
    | { kind: 'static'; name: string; value: string | true }
    | { kind: 'prop'; name: string; expr: ReactiveExpr }
    | { kind: 'event'; name: string; handler: Span }
    | { kind: 'bind'; prop: string; expr: Span }
    | { kind: 'spread'; expr: ReactiveExpr };

/** How a component receives its children. */
export type ComponentChildren =
    /**
     * Markup children -> a nested plan (which may itself carry bindings). `lets` carries
     * the subtree names declared by binding attributes (`let={item}` / `index={i}`);
     * emission wraps the plan in a callback with those names as parameters and joins
     * them to the bare-read rewrite set, so a declared name reads like state.
     */
    | { kind: 'markup'; plan: RenderPlan; lets?: LetBinding[] }
    /**
     * A render-function child. `param` carries a source arrow's parameter span (user
     * components' render props); `lets` carries binding-attribute names instead when the
     * row was declared with `let=`/`index=` - the two are exclusive. Body is markup
     * (a clonable row plan) or an expression (pass-through).
     */
    | { kind: 'render'; param: Span | null; lets?: LetBinding[]; body: RenderPlan | ReactiveExpr }
    /** A dynamic `{expr}` children value. */
    | { kind: 'dynamic'; expr: ReactiveExpr };

/** A subtree name declared by a binding attribute: the bare identifier's source span and its role. */
export interface LetBinding
{
    /** `value` for `let=`; `index` for For's `index=`. */
    role: 'value' | 'index';
    /** Span of the identifier inside the attribute's braces (`let={ item }` -> `item`). */
    span: Span;
}

// --- The plan ---

/** A component's (or a nested branch's) build-and-update plan. */
export interface RenderPlan
{
    template: TemplateNode;
    bindings: Binding[];
}

/**
 * True when a binding's expression actually changes after setup (needs an
 * effect). The explicit {@link ReactiveExpr.reactive} flag wins when set; otherwise it is derived from
 * the dependency set.
 *
 * @param expr - The binding expression to classify.
 * @returns True if codegen must wrap it in a reactive effect; false to evaluate once.
 * @internal
 */
export function isReactive(expr: ReactiveExpr): boolean
{
    return expr.reactive ?? expr.deps.length > 0;
}
