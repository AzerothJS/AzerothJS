/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * The AST for one markup region.
 *
 * The compiler transforms markup embedded in a JS/TS module into runtime calls; these types describe
 * what the markup parser produces. Everything OUTSIDE markup is left as opaque source text (the
 * scanner only carves out markup regions), so the compiler never needs a full JS grammar.
 *
 * Every node carries start/end byte offsets into the original source ({@link Span}), so codegen can
 * emit source maps and errors can point at the right place.
 *
 * @see {@link MarkupElement}
 * @see {@link MarkupChild}
 */

import type { HostNamespace, MarkupContext } from 'azerothjs/semantics';
export type { MarkupContext } from 'azerothjs/semantics';

/** Offsets into the original source string. */
export interface Span
{
    /** Inclusive start offset. */
    start: number;
    /** Exclusive end offset. */
    end: number;
}

/**
 * A markup element: `<div class="x">...</div>`, `<Counter n={1} />`, or a
 * component. `isComponent` is true when the tag starts with an uppercase
 * letter or contains a dot (`<Foo.Bar/>`) - those compile to component calls
 * rather than `h('tag', ...)`.
 */
export interface MarkupElement extends Span
{
    kind: 'element';
    /** Tag name as written, e.g. `div`, `Counter`, `Foo.Bar`. */
    tag: string;
    /** True for components (capitalised / dotted tag). */
    isComponent: boolean;
    /** A host's namespace, or the incoming render context for a component's children. */
    namespace?: HostNamespace;
    /** MathML integration context inherited by renderable component props and callbacks. */
    context?: MarkupContext;
    attributes: MarkupAttribute[];
    children: MarkupChild[];
}

/** A `<>...</>` fragment: a children list with no wrapper element. */
export interface MarkupFragment extends Span
{
    kind: 'fragment';
    children: MarkupChild[];
}

/** Literal text between tags. The parser drops spaces that stand alone and hold a line break. */
export interface MarkupText extends Span
{
    kind: 'text';
    value: string;
    /** Set on the ' ' the parser keeps for a same-line run of space, tab, FF or VT. */
    spacing?: true;
}

/**
 * A `{ ... }` expression hole in element-child or attribute position. `code`
 * is the verbatim JS between the braces; any nested markup inside it is left
 * untouched here and expanded later by codegen.
 */
export interface MarkupExpression extends Span
{
    kind: 'expression';
    /** Context for markup nested inside this child expression. */
    namespace?: MarkupContext;
    /** Raw JS source inside the braces, with nested markup left in place. */
    code: string;
}

/** Any node that can appear as a child of an element/fragment. */
export type MarkupChild = MarkupElement | MarkupFragment | MarkupText | MarkupExpression;

/** The value side of an attribute. */
export type MarkupAttributeValue =
    /** `name="literal"`: a plain string. */
    | { kind: 'static'; value: string }
    /** `name={expr}`: a JS expression. */
    | { kind: 'expression'; code: string }
    /** Bare `name`: a boolean-true attribute. */
    | { kind: 'none' };

/**
 * A single attribute on an element. A spread (`{...props}`) is
 * represented with `name === null` and an expression value holding
 * the spread argument.
 */
export interface MarkupAttribute extends Span
{
    kind: 'attribute';
    /** Attribute name, or `null` for a spread (`{...expr}`). */
    name: string | null;
    value: MarkupAttributeValue;
    /** True when this is a `{...spread}`. */
    spread: boolean;
}
