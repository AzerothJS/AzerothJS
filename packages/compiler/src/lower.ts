/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * Lowering: markup AST plus ReactiveAnalysis into a {@link RenderPlan}.
 *
 * Walks the component's markup output, builds the static template tree - each node gets an id,
 * and dynamic insertion points become holes or slots - then emits one binding per dynamic
 * point, wiring in the dependency sets analysis computed, looked up by source span:
 *   - host elements -> `element` nodes with static attrs and dynamic attr/event/spread/ref bindings;
 *   - expression holes -> `text` bindings at `hole` nodes;
 *   - components and built-in control-flow -> `component` bindings at `slot` nodes (the co-range
 *     position);
 *   - fragments -> `fragment` nodes.
 *
 * Node ids are unique WITHIN a plan (codegen walks each plan's template independently), so a
 * component's markup children form a self-contained nested plan with its own id space and bindings.
 *
 * A render-function child (`<For>{(i) => ...}</For>`) whose body is a single host element lowers into a
 * CLONABLE sub-plan (renderClone); other render bodies pass through as the arrow expression.
 * Markup nested inside a hole expression (`{cond ? <a/> : <b/>}`, `{list.map(i => <li/>)}`) stays
 * inside that binding's expression and is compiled by codegen (lowerMarkup + emitNode) rather than
 * becoming template structure.
 *
 * NOTE on the analyze<->lower type cycle: analyze imports the VALUE `lowerMarkup` from here (the one
 * shared lowerer = single source of truth for "what dynamic expressions does this markup contain");
 * here we import only TYPES from analyze (erased at runtime). So `madge --circular` reports a cycle in
 * the TYPE graph that does not exist at runtime - intentional, see analyze.ts `projectMarkup`.
 *
 * @see {@link lowerComponent} - lower a full component's output
 * @see {@link lowerMarkup} - lower expression-embedded markup
 * @internal Compiler lowering stage; not part of the package's public API.
 */

import { isReservedWord } from './code-walker.ts';
import { findMarkupStart } from './scanner.ts';
import { parseMarkup, spreadArgument, CompileError } from './markup-parser.ts';
import { hostEventType, bindWriteBack, isBindingAttr, isBranchPosition, isChildResolvedProperty, isTextValueProperty, markupValue, normalizeLineBreaks, CONTENT_PROPERTIES, BUILTIN_SET as BUILTINS, ONE_ELEMENT_COMPONENTS } from 'azerothjs/semantics';
import { attributeMarkupContext, expressionSpan, loneFunctionChild, withoutSpacing } from './markup-util.ts';
import type { MarkupContext, MarkupElement, MarkupFragment, MarkupChild, MarkupAttribute, Span } from './types.ts';
import type { ComponentDecl } from './ast.ts';
// Type-only (erased at runtime), so the runtime module graph stays acyclic even though analyze imports
// the VALUE `lowerMarkup` from here. See the module header for why the type-graph cycle is intentional.
import type { ReactiveAnalysis, ReactiveScope } from './analyze.ts';
import { htmlTagOf, isTableLiteral } from './ir.ts';
import type {
    RenderPlan,
    TemplateNode,
    TemplateElement,
    StaticAttr,
    Binding,
    PropEntry,
    ComponentChildren,
    LetBinding,
    ReactiveExpr
} from './ir.ts';

/** Per-plan mutable lowering state: an id allocator and the binding sink. */
interface Ctx
{
    next: number;
    bindings: Binding[];
}

/**
 * Lowers a component's markup OUTPUT into a {@link RenderPlan}. Where several markup items
 * exist, the LAST is the output.
 *
 * This is the bridge from a parsed and analyzed component to the target-independent IR, which
 * is what separates "what to build and update" from "how to emit it" and lets one IR drive
 * the DOM, SSR and hydration backends alike.
 *
 * `analysis` MUST match this `source` and `component`. Dependency sets are keyed by each
 * analyzed expression's source START, so every binding looks up its deps by span - which
 * keeps the two stages in lock-step. A binding missing its analysis scope is rejected.
 *
 * @param source - The original source.
 * @param component - The declaration from parseModule.
 * @param analysis - From analyzeComponent, over the same source and component.
 * @returns The plan, or null when the component has no markup output.
 * @example
 * const module = parseModule('component C { state n = 0; <p>{n}</p> }');
 * const component = module.items[0] as ComponentDecl;
 *
 * const plan = lowerComponent(source, component, analyzeComponent(source, component));
 * plan!.bindings[0].kind; // 'text'
 *
 * @see {@link lowerMarkup} for markup embedded inside an expression.
 * @internal
 */
export function lowerComponent(source: string, component: ComponentDecl, analysis: ReactiveAnalysis, classes: ClassScope = null, shadowed: ReadonlySet<string> = new Set()): RenderPlan | null
{
    // Last markup body item is the output.
    let output: MarkupElement | MarkupFragment | null = null;
    for (const item of component.body)
    {
        if (item.kind === 'markup')
        {
            output = item.node;
        }
    }
    if (output === null)
    {
        return null;
    }

    // Dependency sets indexed by the analyzed expression's source start.
    const scopeByStart = new Map<number, ReactiveScope>();
    for (const scope of analysis.scopes)
    {
        if (scope.origin === 'text' || scope.origin === 'attribute')
        {
            scopeByStart.set(scope.span.start, scope);
        }
    }

    const ctx: Ctx = { next: 0, bindings: [] };
    const template = createLowerer(source, scopeByStart, classes, shadowed).lowerNode(output, ctx);
    return { template, bindings: ctx.bindings };
}

/**
 * Lowers markup embedded inside an expression - `fallback={<p/>}`, `{cond ? <a/> : <b/>}`,
 * `{items.map(i => <li/>)}` - with no component analysis.
 *
 * Such markup lives inside arbitrary JS, so it can never be a clone template. Routing it
 * through the SAME lowerer and emitter is what keeps the compiler to one markup emitter
 * rather than a second, drifting markup-to-h() path.
 *
 * The resulting bindings carry EMPTY dependency sets, because no component scope was
 * consulted. Reactivity for them is decided by codegen's shape heuristic at emit time, which
 * also means {@link isReactive} is not meaningful on a plan from this function - do not read
 * IR reactivity off one.
 *
 * @param source - The original source.
 * @param node - The embedded element or fragment.
 * @returns A plan whose bindings have empty dependency sets.
 * @see {@link lowerComponent} for a component's top-level output, which wires real deps.
 * @internal
 */
export function lowerMarkup(source: string, node: MarkupElement | MarkupFragment, classes: ClassScope = null, shadowed: ReadonlySet<string> = new Set()): RenderPlan
{
    const ctx: Ctx = { next: 0, bindings: [] };
    const template = createLowerer(source, null, classes, shadowed).lowerNode(node, ctx);
    return { template, bindings: ctx.bindings };
}

/**
 * The module's `style { }` class-name map, or null when it has no section. Only STATIC class
 * names are rewritten - a literal `class="..."` token and a `class:name` directive's name -
 * because those are the two places the compiler can see both the class and the rule that
 * styles it. `class={expr}` and `classList({...})` are TypeScript values and stay untouched.
 */
type ClassScope = Readonly<Record<string, string>> | null;

/** Materialize the row and column groups the HTML parser inserts around bare table children. */
function groupTableRows(children: TemplateNode[], ctx: Ctx): TemplateNode[]
{
    const flat: TemplateNode[] = [];
    const collect = (child: TemplateNode): void =>
    {
        if (child.kind === 'fragment')
        {
            child.children.forEach(collect);
        }
        else
        {
            flat.push(child);
        }
    };
    children.forEach(collect);
    if (!flat.some(child => htmlTagOf(child) === 'tr' || htmlTagOf(child) === 'col'))
    {
        return children;
    }
    // When a range can supply a row or a section, SSR and adoption retain their logical
    // table children. The fresh clone needs concrete groups so its paths survive parsing.
    const cloneOnly = flat.some(child => !isTableLiteral(child));
    const result: TemplateNode[] = [];
    let group: TemplateElement | null = null;
    for (const child of flat)
    {
        const tag = htmlTagOf(child);
        if (tag === 'tr' || tag === 'col')
        {
            const groupTag = tag === 'tr' ? 'tbody' : 'colgroup';
            if (group === null || group.tag !== groupTag)
            {
                group = { kind: 'element', id: ctx.next++, tag: groupTag, namespace: 'html', attrs: [], children: [], ...(cloneOnly && { cloneOnlyGroup: true }) };
                result.push(group);
            }
        }
        else if (tag !== 'template' && !(group?.tag === 'tbody' && (tag === 'script' || tag === 'style'))
            && !(child.kind === 'text' && isTableLiteral(child)))
        {
            group = null;
        }
        const siblings = group?.children ?? result;
        const previous = siblings.at(-1);
        if (child.kind === 'text' && previous?.kind === 'text' && isTableLiteral(child) && isTableLiteral(previous))
        {
            // Adjacent whitespace in transparent fragments parses as one text node.
            siblings[siblings.length - 1] = { ...previous, value: previous.value + child.value };
        }
        else
        {
            siblings.push(child);
        }
    }
    return result;
}

/**
 * Builds the lowering closures bound to a `source`, a dependency-scope map, the style scope and the
 * builtin names the module imports from elsewhere.
 */
function createLowerer(source: string, scopeByStart: Map<number, ReactiveScope> | null, classes: ClassScope, shadowed: ReadonlySet<string>): { lowerNode: (node: MarkupElement | MarkupFragment, ctx: Ctx) => TemplateNode }
{
    /** One class name through the style scope; unknown names (globals, utilities) pass through. */
    const scopeName = (name: string): string => classes?.[name] ?? name;

    /** Every whitespace-separated token of a `class="a b"` value, whitespace preserved. */
    const scopeClassList = (value: string): string =>
        classes === null ? value : value.replace(/\S+/g, scopeName);

    const exprFor = (span: Span, lookupKey: number, namespace?: MarkupContext): ReactiveExpr =>
    {
        const scope = scopeByStart?.get(lookupKey);
        if (scopeByStart !== null && scope === undefined)
        {
            throw new CompileError('Missing analysis scope for a component markup binding.', lookupKey);
        }
        return { span, ...(namespace === undefined ? {} : { namespace }), deps: scope?.deps ?? [], pure: scope?.pure ?? true };
    };

    const lowerNode = (node: MarkupElement | MarkupFragment, ctx: Ctx): TemplateNode =>
    {
        if (node.kind === 'fragment')
        {
            return { kind: 'fragment', id: ctx.next++, children: node.children.map(child => lowerChild(child, ctx)) };
        }
        if (node.isComponent)
        {
            return lowerComponentElement(node, ctx);
        }

        const id = ctx.next++;
        const attrs: StaticAttr[] = [];
        // When any `class:name={cond}` directive is present, all class sources (static `class="..."`,
        // dynamic `class={expr}`, and the toggles) merge into one reactive ClassBinding; otherwise `class`
        // lowers as an ordinary attribute (behaviour unchanged for elements with no class directive).
        const hasClassDirective = node.attributes.some(a => !a.spread && typeof a.name === 'string' && a.name.startsWith('class:'));
        // An own innerHTML is the content owner in every runtime mode. Avoid installing
        // a competing text binding on the clone when both properties are explicit.
        const ownsMarkup = node.attributes.some(a => a.name === 'innerHTML');
        let classBase: string | null = null;
        let classDynamic: Span | null = null;
        const classToggles: { name: string; expr: Span }[] = [];
        // `style:prop={value}` merges the same way as class: static `style="..."` + dynamic `style={}` + props.
        const hasStyleDirective = node.attributes.some(a => !a.spread && typeof a.name === 'string' && a.name.startsWith('style:'));
        let styleBase: string | null = null;
        let styleDynamic: Span | null = null;
        const styleProps: { name: string; expr: Span }[] = [];

        // Lowering assumes VALIDATED markup: duplicate attributes, reserved on* names, and
        // content-property/children collisions are rejected by diagnoseModule, which
        // generateModule runs before any lowering.

        // Once a spread appears, LATER statics may no longer bake into the template: baked
        // attributes exist before bindProps runs, so the spread would win against a static
        // written AFTER it - while the h() path keeps object order. Routing post-spread
        // statics through the binding list restores ONE rule in every mode: source order,
        // later wins - identical to a JS object literal.
        let seenSpread = false;
        // A static textarea value before any spread is the textarea's default text, so it lowers to
        // a text child that every placement bakes or builds the same way.
        let valueText: string | null = null;

        for (const attr of node.attributes)
        {
            if (attr.spread)
            {
                seenSpread = true;
                ctx.bindings.push({ kind: 'spread', target: id, expr: exprFor(attrInnerSpan(source, attr), attr.start) });
                continue;
            }
            // The HTML parser folds this MathML attribute name. Its value also determines
            // the children's namespace, so eager construction must use the same spelling.
            const name = node.namespace === 'math' && node.tag.toLowerCase() === 'annotation-xml' && attr.name?.toLowerCase() === 'encoding'
                ? 'encoding'
                : attr.name as string;
            if (ownsMarkup && name === 'textContent')
            {
                continue;
            }
            if (hasClassDirective && name === 'class')
            {
                if (attr.value.kind === 'static')
                {
                    classBase = scopeClassList(attr.value.value);
                }
                else if (attr.value.kind === 'expression')
                {
                    classDynamic = attrInnerSpan(source, attr);
                }
                continue;
            }
            if (name.startsWith('class:'))
            {
                const cls = scopeName(name.slice(6));
                // `class:name={cond}` toggles by condition; bare `class:name` is unconditional (folds into base).
                if (attr.value.kind === 'expression')
                {
                    classToggles.push({ name: cls, expr: attrInnerSpan(source, attr) });
                }
                else
                {
                    classBase = classBase ? `${ classBase } ${ cls }` : cls;
                }
                continue;
            }
            if (hasStyleDirective && name === 'style')
            {
                if (attr.value.kind === 'static')
                {
                    styleBase = attr.value.value;
                }
                else if (attr.value.kind === 'expression')
                {
                    styleDynamic = attrInnerSpan(source, attr);
                }
                continue;
            }
            if (name.startsWith('style:'))
            {
                if (attr.value.kind === 'expression')
                {
                    styleProps.push({ name: name.slice(6), expr: attrInnerSpan(source, attr) });
                }
                continue;
            }
            if (attr.value.kind === 'static' || attr.value.kind === 'none')
            {
                const written = attr.value.kind !== 'static'
                    ? true
                    : (name === 'class' ? scopeClassList(attr.value.value) : attr.value.value);
                const value = markupValue(name, written, node.tag, node.namespace);
                // A content property has no attribute form (see CONTENT_PROPERTIES), so it goes to the
                // binding list even though its value is a literal; a static AFTER a spread goes there
                // too (the source-order rule above); everything else bakes into the template.
                //
                // A child-resolved property (`<select value>`) joins them for a sharper reason: baked
                // into the template it leaves NO writer at all, and `value` is not a content attribute
                // of <select>, so the clone would carry an inert attribute and show the wrong option.
                // As a binding it becomes a setProp the runtime applies once the options exist.
                // A textarea's `value` has no attribute either, so it is a binding too unless it is
                // the default text, its CR and CRLF read as LF.
                if (attr.value.kind === 'static' && isTextValueProperty(name, node.tag) && !seenSpread)
                {
                    valueText = normalizeLineBreaks(attr.value.value);
                }
                else if (CONTENT_PROPERTIES.has(name) || isChildResolvedProperty(name, node.tag) || isTextValueProperty(name, node.tag) || seenSpread)
                {
                    ctx.bindings.push({ kind: 'property', target: id, name, value });
                }
                else
                {
                    attrs.push({ name, value });
                }
            }
            else if (name === 'ref')
            {
                ctx.bindings.push({ kind: 'ref', target: id, ref: attrInnerSpan(source, attr) });
            }
            else if (hostEventType(name) !== null)
            {
                ctx.bindings.push({ kind: 'event', target: id, event: hostEventType(name) as string, handler: attrInnerSpan(source, attr) });
            }
            else if (name.startsWith('bind:'))
            {
                // `bind:value={state}` / `bind:checked={state}`: two-way binding to a form control. `checked`
                // writes back on `change`; everything else on `input`.
                const prop = name.slice(5);
                ctx.bindings.push({ kind: 'bind', target: id, prop, event: bindWriteBack(prop).event, expr: attrInnerSpan(source, attr) });
            }
            else
            {
                ctx.bindings.push({ kind: 'attribute', target: id, name, expr: exprFor(attrInnerSpan(source, attr), attr.start) });
            }
        }
        if (hasClassDirective)
        {
            ctx.bindings.push({ kind: 'class', target: id, base: classBase, dynamic: classDynamic, toggles: classToggles });
        }
        if (hasStyleDirective)
        {
            ctx.bindings.push({ kind: 'style', target: id, base: styleBase, dynamic: styleDynamic, props: styleProps });
        }

        const children = valueText !== null
            ? [{ kind: 'text' as const, id: ctx.next++, value: valueText }]
            : node.children.map(child => lowerChild(child, ctx));
        const element: TemplateNode = { kind: 'element', id, tag: node.tag, ...(node.namespace === undefined ? {} : { namespace: node.namespace }), attrs, children };
        if (htmlTagOf(element) === 'table')
        {
            element.children = groupTableRows(children, ctx);
        }
        return element;
    };

    const lowerChild = (child: MarkupChild, ctx: Ctx): TemplateNode =>
    {
        if (child.kind === 'text')
        {
            return { kind: 'text', id: ctx.next++, value: child.value };
        }
        if (child.kind === 'expression')
        {
            const id = ctx.next++;
            const span: Span = { start: child.start + 1, end: child.end - 1 };
            ctx.bindings.push({ kind: 'text', target: id, expr: exprFor(span, child.start, child.namespace) });
            return { kind: 'hole', id };
        }
        return lowerNode(child, ctx);
    };

    const lowerComponentElement = (node: MarkupElement, ctx: Ctx): TemplateNode =>
    {
        const id = ctx.next++;
        const props: PropEntry[] = [];
        const lets: LetBinding[] = [];

        // Duplicate emitted keys (including a bind:'s claimed value + write-back callback keys
        // and the markup-children/children= collision) are rejected by diagnoseModule before
        // lowering runs; here every attribute simply becomes its entry.
        for (const attr of node.attributes)
        {
            if (attr.spread)
            {
                props.push({ kind: 'spread', expr: exprFor(attrInnerSpan(source, attr), attr.start, attributeMarkupContext(node, attr)) });
                continue;
            }
            const name = attr.name as string;
            // A binding attribute declares a subtree NAME (part of the builtin's contract,
            // vocabulary-gated by tag) - consumed here, never passed as a prop.
            if (BUILTINS.has(node.tag) && isBindingAttr(node.tag, name) && attr.value.kind === 'expression')
            {
                lets.push({ role: name === 'index' ? 'index' : 'value', span: attrInnerSpan(source, attr) });
                continue;
            }
            if (attr.value.kind === 'static')
            {
                // A literal `class` handed to a component is scoped like any other: the child
                // puts it on an element, and the parent's stylesheet is what has to style it.
                props.push({ kind: 'static', name, value: name === 'class' ? scopeClassList(attr.value.value) : attr.value.value });
            }
            else if (attr.value.kind === 'none')
            {
                props.push({ kind: 'static', name, value: true });
            }
            else if (hostEventType(name) !== null)
            {
                // A component's `on*` prop is a plain callback, NOT a DOM event: the attribute
                // name IS the props key, carried whole - never a fragment a later stage rebuilds.
                props.push({ kind: 'event', name, handler: attrInnerSpan(source, attr) });
            }
            else if (name.startsWith('bind:'))
            {
                // `bind:value={state}` / `bind:checked={state}` on a component: two-way binding sugar. It
                // passes the value prop AND a write-back callback the component invokes with the new value
                // (the key comes from the single-sourced bindWriteBack rule) so a component handler matches
                // its DOM counterpart. The bound component must accept the matching value prop and callback
                // (the same shape an author would pass by hand); a non-writable target (a `derived`) is
                // rejected by the reactive rewrite.
                const prop = name.slice(5);
                props.push({ kind: 'bind', prop, expr: attrInnerSpan(source, attr) });
            }
            else
            {
                props.push({ kind: 'prop', name, expr: exprFor(attrInnerSpan(source, attr), attr.start, attributeMarkupContext(node, attr)) });
            }
        }

        // A one-element builtin drops the same-line spacing beside its lone child. Any other
        // shape, and a module's own component of that name, keeps its children as written.
        const { children: kids, oneElement } = componentChildren(node, shadowed);
        let children = lowerComponentChildren(kids, node.tag);

        // Binding attributes only make sense over markup children: the plan is emitted
        // wrapped in a callback whose parameters are the declared names. Other children
        // shapes with binding attrs are rejected by diagnoseModule before lowering.
        if (lets.length > 0 && children !== null && children.kind === 'markup')
        {
            // A For row whose body is one HOST element rides the CLONE row path - the
            // same per-row template the callback form produced - instead of a per-row
            // h() tree. Component-rooted and multi-child bodies stay on the markup
            // path, mirroring renderClone's eligibility.
            const real = oneElement ? kids : kids.filter(child => !(child.kind === 'text' && child.value.trim() === ''));
            const solo = real[0];
            if (node.tag === 'For' && real.length === 1 && solo !== undefined
                && solo.kind === 'element' && !solo.isComponent)
            {
                const subCtx: Ctx = { next: 0, bindings: [] };
                const template = lowerNode(solo, subCtx);
                children = { kind: 'render', param: null, lets, body: { template, bindings: subCtx.bindings } };
            }
            else
            {
                children = { ...children, lets };
            }
        }

        ctx.bindings.push({
            kind: 'component',
            target: id,
            tag: node.tag,
            builtin: BUILTINS.has(node.tag),
            props,
            children
        });
        // A component/control-flow position is a `slot` (co-range marker), NOT a
        // text `hole` (reactive-hole marker) - the two serialize and adopt
        // differently.
        return { kind: 'slot', id };
    };

    const lowerComponentChildren = (children: MarkupChild[], tag: string): ComponentChildren | null =>
    {
        if (children.length === 0)
        {
            return null;
        }
        const soloChild = children[0];
        if (children.length === 1 && soloChild !== undefined && soloChild.kind === 'expression')
        {
            const child = soloChild;
            const span: Span = { start: child.start + 1, end: child.end - 1 };
            const expr = exprFor(span, child.start, child.namespace);
            if (loneFunctionChild(children) !== undefined)
            {
                const clone = renderClone(source, span, child.namespace);
                if (clone === null)
                {
                    return { kind: 'render', param: null, body: expr };
                }
                const subCtx: Ctx = { next: 0, bindings: [] };
                const template = lowerNode(clone.node, subCtx);
                return { kind: 'render', param: clone.param, body: { template, bindings: subCtx.bindings } };
            }
            // A branch builds its children untracked, so a sole hole there stays a hole.
            if (shadowed.has(tag) || !isBranchPosition(tag, 'children'))
            {
                return { kind: 'dynamic', expr };
            }
        }
        // Markup children: a self-contained nested plan with its own id space.
        const ctx: Ctx = { next: 0, bindings: [] };
        const template: TemplateNode = { kind: 'fragment', id: ctx.next++, children: children.map(child => lowerChild(child, ctx)) };
        return { kind: 'markup', plan: { template, bindings: ctx.bindings } };
    };

    return { lowerNode };
}

/** The same-line whitespace exception applies to a single child of an imported builtin. */
export function componentChildren(node: MarkupElement, shadowed: ReadonlySet<string>): { children: MarkupChild[]; oneElement: boolean }
{
    const oneElement = ONE_ELEMENT_COMPONENTS.has(node.tag) && !shadowed.has(node.tag);
    const alone = oneElement ? withoutSpacing(node.children) : node.children;
    return { children: alone.length === 1 ? alone : node.children, oneElement };
}

/**
 * A directly returned host element can be detached into a clone plan. Keep a
 * complex parameter list with the whole arrow so its patterns, initializers and
 * TypeScript syntax are scoped and rewritten together. What this takes apart is one
 * expression; a parameter named by a reserved word is left for TypeScript to refuse.
 */
export function renderClone(source: string, span: Span, namespace?: MarkupContext): { node: MarkupElement; param: Span } | null
{
    const code = source.slice(span.start, span.end);
    const arrow = /^\s*(\(\s*(?:[A-Za-z_$][\w$]*(?:\s*,\s*[A-Za-z_$][\w$]*)*\s*,?\s*)?\)|[A-Za-z_$][\w$]*)\s*=>\s*(?=<)/.exec(code);
    const header = arrow?.[1];
    if (arrow === null || header === undefined || header.match(/[\w$]+/g)?.some(isReservedWord) === true)
    {
        return null;
    }
    const bodyStart = arrow[0].length;
    if (findMarkupStart(code, bodyStart) !== bodyStart)
    {
        return null; // A returned generic arrow can also start with '<'.
    }
    let parsed: ReturnType<typeof parseMarkup>;
    try
    {
        parsed = parseMarkup(source, span.start + bodyStart, namespace);
    }
    catch (error)
    {
        if (error instanceof CompileError && !error.depthExceeded)
        {
            return null; // A TypeScript angle-bracket assertion may also look like markup.
        }
        throw error;
    }
    if (parsed.end > span.end || parsed.node.kind !== 'element' || parsed.node.isComponent || source.slice(parsed.end, span.end).trim() !== '')
    {
        return null;
    }
    const start = span.start + arrow[0].indexOf(header);
    return { node: parsed.node, param: { start, end: start + header.length } };
}

/** The inner expression span of an attribute's `{ ... }` value (or spread arg). */
export function attrInnerSpan(source: string, attr: MarkupAttribute): Span
{
    const start = source.indexOf('{', attr.start) + 1;
    return expressionSpan(source, attr.spread ? spreadArgument(source, start) : start, attr.end - 1);
}
