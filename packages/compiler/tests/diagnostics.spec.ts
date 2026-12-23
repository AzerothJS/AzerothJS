// @vitest-environment node
//
// Real-execution coverage for diagnoseModule: each semantic diagnostic code -
// constant-derived, inert-effect, self-write-in-effect, handler-not-function -
// plus the deliberate non-finding cases (handler factory with args, reactive
// derived/effect).
import { describe, it, expect } from 'vitest';
import { diagnoseModule, diagnoseUnusedImports } from '@azerothjs/compiler';
import type { AzerothDiagnostic } from '@azerothjs/compiler';
import { generateModule } from '../src/codegen.ts';

function codes(src: string): string[]
{
    return diagnoseModule(src).map(d => d.code);
}

/** Compiles `src` then reports the unused-import names (the diagnostic needs the compiled JS). */
function unused(src: string): string[]
{
    return diagnoseUnusedImports(src, generateModule(src).code).map(d => d.message);
}

function find(src: string, code: string): AzerothDiagnostic | undefined
{
    return diagnoseModule(src).find(d => d.code === code);
}

describe('diagnoseUnusedImports', () =>
{
    it('flags an imported value that is never used', () =>
    {
        const out = unused('import { Show, Unused } from \'azerothjs\';\ncomponent C { state n = 0; <div><Show when={n}><p>x</p></Show></div> }');
        expect(out).toEqual(['`Unused` is imported but never used - remove the import.']);
    });

    it('does NOT flag a type-only import used in a props annotation', () =>
    {
        // The compiled JS drops type usages; the source cross-check keeps it.
        expect(unused('import type { IconNode } from \'lucide\';\ncomponent C(props: { icon: IconNode }) { <p>x</p> }')).toEqual([]);
    });

    it('does NOT flag a component used only in markup', () =>
    {
        expect(unused('import { Spinner } from \'./ui\';\ncomponent C { <div><Spinner /></div> }')).toEqual([]);
    });

    it('does NOT flag a helper used only in an attribute value', () =>
    {
        expect(unused('import { cn } from \'./cn\';\ncomponent C { <div class={cn("a")}>x</div> }')).toEqual([]);
    });

    it('reports the local alias name for an unused aliased import', () =>
    {
        expect(unused('import { foo as bar } from \'./x\';\ncomponent C { <p>hi</p> }')).toEqual(['`bar` is imported but never used - remove the import.']);
    });

    it('it is a warning located at the unused name', () =>
    {
        const src = 'import { Gone } from \'./x\';\ncomponent C { <p>hi</p> }';
        const diag = diagnoseUnusedImports(src, generateModule(src).code);
        expect(diag[0]!.severity).toBe('warning');
        expect(diag[0]!.code).toBe('azeroth/unused-import');
        expect(src.slice(diag[0]!.start, diag[0]!.end)).toBe('Gone');
    });
});

describe('diagnoseModule - constant-derived', () =>
{
    it('flags a derived that reads no reactive source', () =>
    {
        const diag = find('component C { derived d = 1 + 2; <p>{d}</p> }', 'azeroth/constant-derived');
        expect(diag).toBeDefined();
        expect(diag!.severity).toBe('warning');
        expect(diag!.message).toContain('derived d');
    });

    it('does not flag a derived that reads a source', () =>
    {
        expect(codes('component C { state n = 0; derived d = n + 1; <p>{d}</p> }')).not.toContain('azeroth/constant-derived');
    });

    it('does not flag a derived whose initializer contains a call (it may read a store accessor)', () =>
    {
        // `router.location()` is an external reactive source the dependency analysis cannot see;
        // warning here would suggest "use a plain value", which would silently break reactivity.
        expect(codes('component C { derived d = router.location().pathname; <p>{d}</p> }')).not.toContain('azeroth/constant-derived');
    });

    it('does not flag a derived that reads a PROPERTY off an external object', () =>
    {
        // The same argument as the call case, for the access shape the framework's OWN store uses.
        // `createStore` returns a proxy read by plain property access - `store.rows`, no call - so
        // a rule that exempts `router.location()` but flags `store.rows` fires on the idiomatic
        // way to consume the framework's own state container, and its suggested fix ("use a plain
        // value") would silently break reactivity in exactly the case it is most likely to hit.
        expect(codes('component C { derived d = socket.presence.online; <p>{d}</p> }')).not.toContain('azeroth/constant-derived');
        expect(codes('component C { derived d = settings.theme; <p>{d}</p> }')).not.toContain('azeroth/constant-derived');
    });

    it('still flags a provably constant derived built only from literals', () =>
    {
        // The exemption above must not swallow the rule: no external read, nothing to be reactive.
        expect(codes('component C { derived d = 1 + 2; <p>{d}</p> }')).toContain('azeroth/constant-derived');
        expect(codes('component C { derived d = `a${ 1 }b`; <p>{d}</p> }')).toContain('azeroth/constant-derived');
    });
});

describe('diagnoseModule - inert-effect', () =>
{
    it('flags an effect that reads no reactive source and has no calls/side effects', () =>
    {
        const diag = find('component C { effect { const x = 1 + 2; } <p>x</p> }', 'azeroth/inert-effect');
        expect(diag).toBeDefined();
        expect(diag!.severity).toBe('warning');
    });

    it('does not flag an effect that reads a source', () =>
    {
        expect(codes('component C { state n = 0; effect { console.log(n); } <p>{n}</p> }')).not.toContain('azeroth/inert-effect');
    });

    it('does not flag an effect whose body contains a call (it may read a store accessor)', () =>
    {
        // A call may read an external reactive source (e.g. a store) the analysis cannot see, or do
        // legitimate one-time setup (the `effect`-as-onMount idiom) - warning would be a false positive.
        expect(codes('component C { effect { setSeo({ title: "X" }); } <p>x</p> }')).not.toContain('azeroth/inert-effect');
    });
});

describe('diagnoseModule - self-write-in-effect', () =>
{
    it('flags an effect that both reads and assigns the same state', () =>
    {
        const diag = find('component C { state n = 0; effect { n = n + 1; } <p>{n}</p> }', 'azeroth/self-write-in-effect');
        expect(diag).toBeDefined();
        expect(diag!.severity).toBe('warning');
        expect(diag!.message).toContain('`n`');
    });

    it('does not flag an effect that writes a DIFFERENT state than it reads', () =>
    {
        const src = 'component C { state a = 0; state b = 0; effect { b = a + 1; } <p>{b}</p> }';
        expect(codes(src)).not.toContain('azeroth/self-write-in-effect');
    });

    it('flags `++`/`--` and compound self-updates (they read the target before writing)', () =>
    {
        expect(codes('component C { state n = 0; effect { n++; } <p>{n}</p> }')).toContain('azeroth/self-write-in-effect');
        expect(codes('component C { state n = 0; effect { n += 1; } <p>{n}</p> }')).toContain('azeroth/self-write-in-effect');
    });

    it('does NOT flag the clamp idiom: state read only in the GUARD, written from another source', () =>
    {
        // `page = totalPages` writes from a DIFFERENT source; `page` appears only in the condition, so
        // the write converges (stops once page <= totalPages) rather than looping.
        const src = 'component C { state page = 1; derived totalPages = 5; effect { if (page > totalPages) page = totalPages; } <p>{page}</p> }';
        expect(codes(src)).not.toContain('azeroth/self-write-in-effect');
    });
});

describe('diagnoseModule - handler-not-function', () =>
{
    it('flags a zero-arg call handler that runs at setup', () =>
    {
        const diag = find('component C { <button onClick={save()}>x</button> }', 'azeroth/handler-not-function');
        expect(diag).toBeDefined();
        expect(diag!.severity).toBe('error');
        expect(diag!.message).toContain('must be a function');
    });

    it('flags an assignment handler', () =>
    {
        expect(codes('component C { state n = 0; <button onClick={n = 1}>x</button> }')).toContain('azeroth/handler-not-function');
    });

    it('flags a ++/-- handler', () =>
    {
        expect(codes('component C { state n = 0; <button onClick={n++}>x</button> }')).toContain('azeroth/handler-not-function');
    });

    it('does NOT flag a handler-factory call WITH arguments', () =>
    {
        // onClick={makeHandler(id)} is the factory idiom - intentionally allowed.
        expect(codes('component C { <button onClick={makeHandler(id)}>x</button> }')).not.toContain('azeroth/handler-not-function');
    });

    it('does NOT flag a bare function-reference handler', () =>
    {
        expect(codes('component C { <button onClick={save}>x</button> }')).not.toContain('azeroth/handler-not-function');
    });

    it('does NOT flag an arrow-function handler', () =>
    {
        expect(codes('component C { state n = 0; <button onClick={() => n++}>x</button> }')).not.toContain('azeroth/handler-not-function');
    });
});

describe('diagnoseModule - multiple-roots', () =>
{
    it('flags every top-level markup region except the last (only the last is returned)', () =>
    {
        // Regression: without this diagnostic a component with <section> + <Show> silently
        // renders only the <Show> - the first root vanishes with no error.
        const src = 'component C { state on = false; <section>main</section> <Show when={on}>{() => <p>bar</p>}</Show> }';
        const diagnostic = find(src, 'azeroth/multiple-roots');
        expect(diagnostic).toBeDefined();
        expect(diagnostic?.severity).toBe('error');
        expect(diagnostic?.message).toContain('fragment');
        // The span points at the DISCARDED region (the first one).
        expect(src.slice(diagnostic!.start, diagnostic!.end)).toContain('<section>');
    });

    it('a single root - element, fragment, or control flow - is not flagged', () =>
    {
        expect(codes('component A { <section>one</section> }')).not.toContain('azeroth/multiple-roots');
        expect(codes('component B { state n = 0; <><p>{n}</p><p>two</p></> }')).not.toContain('azeroth/multiple-roots');
    });
});

describe('diagnoseModule - module-level', () =>
{
    it('returns an empty array for a module with no component', () =>
    {
        expect(diagnoseModule('const x = 1;')).toEqual([]);
    });

    it('every diagnostic carries a source span within the source', () =>
    {
        const src = 'component C { derived d = 1 + 2; <p>{d}</p> }';
        for (const diag of diagnoseModule(src))
        {
            expect(diag.start).toBeGreaterThanOrEqual(0);
            expect(diag.end).toBeGreaterThan(diag.start);
            expect(diag.end).toBeLessThanOrEqual(src.length);
        }
    });
});

describe('diagnoseModule - keyword-shadow (the STABILITY.md capture clause)', () =>
{
    it('a body-local named like a capture-guarded keyword warns with a span on the name', () =>
    {
        const src = 'component C { const mount = makeMount(); <p>x</p> }';
        const diags = diagnoseModule(src).filter((d) => d.code === 'azeroth/keyword-shadow');
        expect(diags).toHaveLength(1);
        expect(diags[0]!.severity).toBe('warning');
        expect(src.slice(diags[0]!.start, diags[0]!.end)).toBe('mount');
    });

    it('function declarations count; other names and the ORIGINAL keyword set do not', () =>
    {
        expect(diagnoseModule('component C { function mount() { return 1; } <p>x</p> }')
            .filter((d) => d.code === 'azeroth/keyword-shadow')).toHaveLength(1);

        // `mounted`, member access, and pre-1.0 keyword names stay quiet.
        const quiet = 'component C { const mounted = 1; const batch = 2; app.mount(); <p>{mounted + batch}</p> }';
        expect(diagnoseModule(quiet).filter((d) => d.code === 'azeroth/keyword-shadow')).toEqual([]);
    });
});

describe('diagnoseModule - malformed-component (the vanished-component diagnostic)', () =>
{
    const codesOf = (src: string): string[] =>
        diagnoseModule(src).filter((d) => d.code === 'azeroth/malformed-component').map((d) => d.message);

    it('a missing name, unbalanced generics, and a missing body brace each name their failure', () =>
    {
        expect(codesOf('component { <p>x</p> }')[0]).toContain('name is missing');
        expect(codesOf('component Foo<T { <p>x</p> }')[0]).toContain('type-parameter list never closes');
        expect(codesOf('component Foo(props: P) <p>x</p>')[0]).toContain('body `{` is missing');
    });

    it('the diagnostic spans the `component` keyword itself', () =>
    {
        const src = 'const a = 1;\ncomponent Broken(props: P) nope';
        const diag = diagnoseModule(src).find((d) => d.code === 'azeroth/malformed-component')!;
        expect(src.slice(diag.start, diag.end)).toBe('component');
    });

    it('ordinary identifiers named component never trigger: member access, annotation, assignment, strings, comments', () =>
    {
        const quiet = [
            'const component = 5; use(component);',
            'obj.component.render();',
            'interface X { component: string }',
            'const s = "component Foo {"; // component Bar {',
            '/* component Baz { */ const t = 1;'
        ];
        for (const src of quiet)
        {
            expect(codesOf(src)).toEqual([]);
        }
    });

    it('a VALID component is not flagged (and neither is code around it)', () =>
    {
        expect(codesOf('const x = 1;\ncomponent Fine { <p>{x}</p> }\nconst y = 2;')).toEqual([]);
    });
});

describe('declaration slips (silent-corruption traps)', () =>
{
    it('flags a missing semicolon that absorbs the next declaration', () =>
    {
        const diag = find('component A { state a = 1\n  state b = 2; <p>{a}</p> }', 'azeroth/unterminated-declaration');
        expect(diag).toBeDefined();
        expect(diag?.severity).toBe('error');
        // Points at the swallowed `state` keyword.
        expect(diag && 'component A { state a = 1\n  state b = 2; <p>{a}</p> }'.slice(diag.start, diag.end)).toBe('state');
    });

    it('flags a non-ASCII character in a declaration name', () =>
    {
        const diag = find('component A { state café = 1; <p>{a}</p> }', 'azeroth/non-ascii-name');
        expect(diag).toBeDefined();
        expect(diag?.severity).toBe('error');
    });

    it('does NOT flag correctly-terminated declarations', () =>
    {
        expect(codes('component A { state a = 1; state b = 2; <p>{a}</p> }')).not.toContain('azeroth/unterminated-declaration');
    });

    it('does NOT flag a keyword used as a member access or a value', () =>
    {
        expect(codes('component A(props: { state: boolean }) { derived x = props.state ? 1 : 2; <p>{x}</p> }'))
            .not.toContain('azeroth/unterminated-declaration');
        expect(codes('component A { store s = { state: 1 }; <p>{s.state}</p> }'))
            .not.toContain('azeroth/unterminated-declaration');
    });

    it('flags a missing semicolon that absorbs the RETURN MARKUP (decl -> markup)', () =>
    {
        // `state count = 0` with no `;`, then `<div>…`: the value runs to the body end and
        // swallows the markup (which vanishes). Undiagnosed, this compiles to garbage with 0 errors.
        const src = 'component App { state count = 0\n  <div>Count: {count()}</div> }';
        const diag = find(src, 'azeroth/unterminated-declaration');
        expect(diag).toBeDefined();
        expect(diag?.severity).toBe('error');
        expect(diag && src.slice(diag.start, diag.end)).toBe('state count');
    });

    it('flags markup placed directly as a declaration value', () =>
    {
        const src = 'component App { derived x = <div/>;\n  <p>ok</p> }';
        const diag = find(src, 'azeroth/unterminated-declaration');
        expect(diag).toBeDefined();
        expect(diag && src.slice(diag.start, diag.end)).toBe('<div');
    });

    it('does NOT flag a `<` comparison in a declaration value', () =>
    {
        expect(codes('component A { derived x = a() < b() ? 1 : 2; <p>{x}</p> }'))
            .not.toContain('azeroth/unterminated-declaration');
    });
});

describe('azeroth/for-row-shape - a For row is exactly one host element', () =>
{
    // The list reconciler tracks and moves rows by ELEMENT IDENTITY. A row rooted at a
    // component or at control flow returns a DocumentFragment, which empties itself into
    // the DOM on first insert; every later reconcile then diffs against an empty detached
    // node and the list blanks itself. First paint looks right, so this shipped in two
    // apps unnoticed - it is rejected here rather than left to fail silently at run time.
    const row = (body: string): string =>
        `component C { state items = []; <ul><For each={ items } key={ (r) => r.id } let={ row }>${ body }</For></ul> }`;

    it('rejects a control-flow-rooted row, naming the tag', () =>
    {
        const diag = find(row('<Show when={ row.ok }><li>x</li></Show>'), 'azeroth/for-row-shape');
        expect(diag?.severity).toBe('error');
        expect(diag?.message).toContain('<Show>');
        expect(diag?.message).toContain('wrap the row in an element');
    });

    it('rejects a component-rooted row and a multi-element row', () =>
    {
        expect(codes(row('<Card item={ row } />'))).toContain('azeroth/for-row-shape');
        expect(codes(row('<li>a</li><li>b</li>'))).toContain('azeroth/for-row-shape');
    });

    it.each([
        ['as it is written', '<Card item={ row } />', '<li><Card item={ row } /></li>'],
        ['short, when it is long', `<Card item={ row } title={ '${ 'x'.repeat(60) }' } />`, '<li><Card ... /></li>'],
        ['short, over several lines', '<Card\n    item={ row } />', '<li><Card ... /></li>']
    ])('shows a row that is a component inside an element, %s', (_how, body, wrapped) =>
    {
        const { message } = find(row(body), 'azeroth/for-row-shape')!;
        expect(message).toContain('a component may render any number of nodes');
        expect(message).toContain(`\`${ wrapped }\``);
    });

    it('accepts one host element, including the wrapper that fixes the rejected shapes', () =>
    {
        expect(codes(row('<li>{ row.name }</li>'))).not.toContain('azeroth/for-row-shape');
        expect(codes(row('<li><Show when={ row.ok }><span>x</span></Show></li>'))).not.toContain('azeroth/for-row-shape');
        expect(codes(row('<g><Dynamic component={ row.tag } /></g>'))).not.toContain('azeroth/for-row-shape');
    });

    it('leaves Show/Match rows alone - only For reconciles by identity', () =>
    {
        const src = 'component C { state on = true; <div><Show when={ on } let={ v }><p>a</p><p>b</p></Show></div> }';
        expect(codes(src)).not.toContain('azeroth/for-row-shape');
    });
});

describe('diagnoseModule - azeroth/bind-target-not-reactive', () =>
{
    // GRAMMAR requires a writable REACTIVE lvalue. The codegen rewrite already rejects the
    // non-writable half (a `derived` target); this rule is the other half. A plain local passed
    // both gates and compiled to a HALF-dead binding: typing updated the variable, but nothing
    // could update the input, because the value effect closed over a non-reactive local.
    it('flags a bind: target declared as a plain let', () =>
    {
        expect(codes('component C { let name = "a"; <input bind:value={name} /> }'))
            .toContain('azeroth/bind-target-not-reactive');
    });

    it('flags a const target, which additionally throws on the first keystroke', () =>
    {
        expect(codes('component C { const name = "a"; <input bind:value={name} /> }'))
            .toContain('azeroth/bind-target-not-reactive');
    });

    it('names the variable and prescribes state', () =>
    {
        const found = find('component C { let name = "a"; <input bind:value={name} /> }', 'azeroth/bind-target-not-reactive');
        expect(found?.severity).toBe('error');
        expect(found?.message).toContain('`name`');
        expect(found?.message).toContain('state name');
    });

    it('anchors the span at the bind attribute, not the component', () =>
    {
        const src = 'component C { let name = "a"; <input bind:value={name} /> }';
        const found = find(src, 'azeroth/bind-target-not-reactive');
        expect(src.slice(found?.start ?? 0, found?.end ?? 0)).toContain('bind:value');
    });

    // The false-positive half. Every case below is code that must keep compiling - the shipped
    // examples depend on the form-field and store-path shapes, and rejecting them would be worse
    // than the defect this rule closes.
    it('does NOT flag a state target', () =>
    {
        expect(codes('component C { state name = "a"; <input bind:value={name} /> }'))
            .not.toContain('azeroth/bind-target-not-reactive');
    });

    it('does NOT flag a form field - a member expression, and form is not a source kind', () =>
    {
        expect(codes('component C { form login = { email: "" }; <input bind:value={login.email} /> }'))
            .not.toContain('azeroth/bind-target-not-reactive');
    });

    it('flags a store path: the handle is a function, and no rewrite exists for paths through it', () =>
    {
        // An earlier version of this test pinned the store path as NOT flagged - a diagnostics-only
        // blessing of a spelling that crashes at mount (`s.a` reads a property off the useStore
        // FUNCTION). The first executed probe overturned it.
        const found = find('component C { store s = () => ({ a: 1 }); <input bind:value={s.a} /> }',
            'azeroth/bind-target-not-reactive');
        expect(found?.message).toContain('store');
        expect(found?.message).toContain('s()');
    });

    it('flags a props path and an import, which are read-only, and leaves undeclared names alone', () =>
    {
        // Both compiled to silently broken write-backs: `props.v = ...` on a getter-only props
        // object throws per keystroke, and an assignment to an import is a TypeError. A name the
        // module never declares is left alone - it may be anything.
        expect(find('component C(props: { v: string }) { <input bind:value={props.v} /> }',
            'azeroth/bind-target-not-reactive')?.message).toContain('prop');
        expect(find('import { external } from "./x"; component C { <input bind:value={external} /> }',
            'azeroth/bind-target-not-reactive')?.message).toContain('import');
        expect(codes('component C { <input bind:value={somethingAmbient} /> }'))
            .not.toContain('azeroth/bind-target-not-reactive');
    });

    it('does NOT flag a plain local that is never bound', () =>
    {
        expect(codes('component C { let helper = 1; state v = "a"; <input bind:value={v} /> }'))
            .not.toContain('azeroth/bind-target-not-reactive');
    });

    it('reports a derived bind as read-only, so every surface sees it before codegen throws', () =>
    {
        // The rewrite guard only fires during CODEGEN, which azeroth-tsc never runs - so
        // `bind:value={derived}` passed the check and then failed the build.
        // The coded rule reports it first; the guard stays as the backstop for plain assignments.
        const found = find('component C { state a = 1; derived d = a + 1; <input bind:value={d} /> }',
            'azeroth/bind-target-not-reactive');
        expect(found?.message).toContain('`derived` value');
        expect(found?.message).toContain('read-only');
    });
});

describe('diagnoseModule - bind-target scope awareness', () =>
{
    // A first version of the rule matched on the NAME alone, so an unrelated component-level
    // local made a genuinely reactive nested binding fail to build - and renaming that local was
    // the only cure. These pin the scope rules that replaced it.
    it('does NOT flag a nested state that shares a name with an outer plain local', () =>
    {
        const src = 'component Composer { let draft = "seed"; state rows = [1, 2]; '
            + '<div><p>{draft}</p>{rows.map(() => { state draft = ""; return <input bind:value={draft} />; })}</div> }';
        expect(codes(src)).not.toContain('azeroth/bind-target-not-reactive');
    });

    it('does NOT flag a nested state inside a render-function attribute', () =>
    {
        const src = 'component C { let v = ""; state on = false; '
            + '<Show when={on} fallback={() => { state v = ""; return <input bind:value={v} />; }}><p>ok</p></Show> }';
        expect(codes(src)).not.toContain('azeroth/bind-target-not-reactive');
    });

    it('flags a bind: onto a For row binding, which compiles to an assignment to a call', () =>
    {
        // Previously silent: `bind:value={item}` emitted `item() = value`, which parses and then
        // throws ReferenceError on the first keystroke. Same defect class as the plain local.
        const found = find('component C { state items = ["a"]; <For each={items} let={item}><input bind:value={item} /></For> }',
            'azeroth/bind-target-not-reactive');
        expect(found?.severity).toBe('error');
        expect(found?.message).toContain('row binding');
    });

    it('reports the row binding as a row binding even when an outer local shares its name', () =>
    {
        // The name resolves to the row, so "declare it as state" would be wrong advice.
        const src = 'component C { let item = "helper"; state items = ["a"]; '
            + '<For each={items} let={item}><input bind:value={item} /></For> }';
        const found = find(src, 'azeroth/bind-target-not-reactive');
        expect(found?.message).toContain('row binding');
        expect(found?.message).not.toContain('plain variable');
    });
});

describe('diagnoseModule - bind-target row scan uses the semantics gate', () =>
{
    // `let`/`index` only DECLARE a subtree name on a built-in that binds them. Treating the
    // attribute as a row binding on any element let an ordinary author attribute shadow a real
    // component source, so a valid `state` binding was rejected and a program that built at HEAD
    // stopped building - with no way to suppress it.
    it('does NOT treat let= on a user component as a row binding', () =>
    {
        const src = 'import Panel from "./Panel.azeroth"; '
            + 'component C { state x = "a"; <Panel let={x}><input bind:value={x} /></Panel> }';
        expect(codes(src)).not.toContain('azeroth/bind-target-not-reactive');
    });

    it('does NOT treat a static let="x" on a host element as a row binding', () =>
    {
        const src = 'component C { state x = "a"; <div let="x"><input bind:value={x} /></div> }';
        expect(codes(src)).not.toContain('azeroth/bind-target-not-reactive');
    });

    it('still recognises a real For row binding', () =>
    {
        const src = 'component C { state items = ["a"]; <For each={items} let={item}><input bind:value={item} /></For> }';
        expect(find(src, 'azeroth/bind-target-not-reactive')?.message).toContain('row binding');
    });

    it('still reports a plain local as a plain variable, not as a row binding', () =>
    {
        const src = 'component C { let x = "a"; <input bind:value={x} /> }';
        expect(find(src, 'azeroth/bind-target-not-reactive')?.message).toContain('plain variable');
    });
});

describe('diagnoseModule - azeroth/for-missing-key', () =>
{
    // `<For>` declares `key` non-optional and calls `props.key(item, i)` unconditionally on both
    // the reconcile and hydrate paths. Keyless, the page SERVED and then threw on mount - the
    // worst shape of failure, since SSR looked healthy. The type already forbade it; the compiler
    // now says so too, rather than shipping an index fallback that would break row identity.
    it('rejects a <For> with no key', () =>
    {
        const found = find('component C { state items = [1]; <For each={items} let={i}><li>{i}</li></For> }',
            'azeroth/for-missing-key');
        expect(found?.severity).toBe('error');
        expect(found?.message).toContain('key={(item) => item.id}');
    });

    it('accepts a keyed <For>, and stays silent when key arrives through a spread', () =>
    {
        expect(codes('component C { state items = [1]; <For each={items} key={(i) => i} let={i}><li>{i}</li></For> }'))
            .not.toContain('azeroth/for-missing-key');
        // A spread is opaque - the language cannot see its keys, so it must not be second-guessed.
        expect(codes('component C { state items = [1]; <For each={items} {...rest} let={i}><li>{i}</li></For> }'))
            .not.toContain('azeroth/for-missing-key');
    });

    it('rejects a keyless <For> in every position the emitter compiles one', () =>
    {
        const shapes = [
            'component C { state items = [1]; state c = true; <div>{ c ? <For each={items} let={i}><li>{i}</li></For> : null }</div> }',
            'component C { state items = [1]; const frag = <For each={items} let={i}><li>{i}</li></For>; <div>{frag}</div> }'
        ];
        for (const src of shapes)
        {
            expect(codes(src)).toContain('azeroth/for-missing-key');
        }
    });
});

describe('diagnoseModule - a <For> row must be an element, not any expression', () =>
{
    // The row-shape exemption admitted ANY expression child, which let through two shapes the
    // runtime cannot render - the same serve-then-die split as a keyless <For>.
    it('rejects a function REFERENCE row, which SSR renders and the client throws on', () =>
    {
        expect(codes('component C { state x = [1]; <For each={x} key={(i) => i}>{renderRow}</For> }'))
            .toContain('azeroth/for-row-shape');
    });

    it('rejects a bare hole row, which throws in BOTH modes', () =>
    {
        // `let=` binds a row name for a row ELEMENT; a bare hole never receives it.
        expect(codes('component C { state x = [{ n: 1 }]; <For each={x} key={(i) => i} let={item}>{ item.n }</For> }'))
            .toContain('azeroth/for-row-shape');
    });

    it('still defers a function LITERAL child to the callback-children rule', () =>
    {
        // Not double-reported: callback children were removed from the language, and that rule
        // has the message that names the replacement.
        const found = codes('component C { state x = [{ n: 1 }]; <For each={x} key={(i) => i}>{(item) => <li>{item().n}</li>}</For> }');
        expect(found).toContain('azeroth/callback-children-removed');
        expect(found).not.toContain('azeroth/for-row-shape');
    });

    it('judges a function child padded on the same line like the unpadded one', () =>
    {
        // The spacing is dropped before the row is judged and lowered.
        const shapes = [
            '<For each={x} key={(i) => i.n} let={row}> { () => <li>{row.n}</li> } </For>',
            '<For each={x} key={(i) => i.n} index={i}> { () => <li>{i}</li> } </For>',
            '<For each={x} key={(i) => i.n}> { (r) => <li>{r.n}</li> } </For>'
        ];
        for (const shape of shapes)
        {
            const src = `component C { state x = [{ n: 1 }]; <ul>${ shape }</ul> }`;
            const found = diagnoseModule(src).map(d => [d.code, src.slice(d.start, d.end)]);
            expect(found).toEqual([['azeroth/callback-children-removed', expect.stringMatching(/^\{ .*=> <li>.* \}$/)]]);
        }
        // The thunk row is accepted, so only the dropped spacing is reported.
        const thunk = diagnoseModule('component C { state x = [{ n: 1 }]; <ul><For each={x} key={(i) => i.n}> { () => <li>x</li> } </For></ul> }');
        expect(thunk.map(d => [d.code, d.severity])).toEqual([['azeroth/for-row-shape', 'warning']]);
    });

    it('rejects a character reference beside a function child as text in the row', () =>
    {
        const src = 'component C { state x = [{ n: 1 }]; <ul><For each={x} key={(i) => i.n} let={row}>&nbsp;{ () => <li>{row.n}</li> }</For></ul> }';
        const found = diagnoseModule(src).map(d => [d.code, src.slice(d.start, d.end)]);
        expect(found).toEqual([['azeroth/for-row-shape', '&nbsp;']]);
    });

    it('accepts the element row', () =>
    {
        expect(codes('component C { state x = [{ n: 1 }]; <For each={x} key={(i) => i} let={item}><li>{item.n}</li></For> }'))
            .toEqual([]);
    });
});

describe('diagnoseModule - azeroth/markup-value-reused', () =>
{
    // A markup value is a NODE. `const frag = <b/>; <p>{frag}{frag}</p>` serializes TWO copies on
    // the server and mounts ONE on the client, because appending the same node twice moves it -
    // measured, not assumed: ssr `<p><b>X</b><b>X</b></p>` against a client with one <b>. GRAMMAR
    // makes mode equivalence unconditional for accepted programs, so the language refuses this
    // rather than picking a winner; making it equivalent would mean markup values were
    // re-renderable templates, which is a different language.
    it('rejects a markup value placed twice, pointing at the placement that vanishes', () =>
    {
        const src = 'component C { const frag = <b>X</b>; <p>{frag}{frag}</p> }';
        const found = find(src, 'azeroth/markup-value-reused');
        // A warning: the divergence is real, but the rule decides it from syntax alone, and a
        // build-stopping rule has to be right every time.
        expect(found?.severity).toBe('warning');
        // The SECOND placement is the one the client discards, so that is what is flagged.
        expect(src.slice(found?.start ?? 0, found?.end ?? 0)).toBe('frag');
        expect(found?.start).toBeGreaterThan(src.indexOf('{frag}') + 1);
    });

    it('reports every extra placement, not just the first', () =>
    {
        const all = diagnoseModule('component C { const f = <b>X</b>; <p>{f}{f}{f}</p> }')
            .filter(d => d.code === 'azeroth/markup-value-reused');
        expect(all).toHaveLength(2);
    });

    it('accepts a markup value used once, and two values used once each', () =>
    {
        expect(codes('component C { const frag = <b>X</b>; <p>{frag}</p> }')).toEqual([]);
        expect(codes('component C { const a = <b>A</b>; const z = <i>Z</i>; <p>{a}{z}</p> }')).toEqual([]);
    });

    it('accepts a markup value named twice in ONE placement (a ternary picks one)', () =>
    {
        // The first version of this test named TWO DIFFERENT values, each once - so it passed with
        // no ternary handling at all and could not fail for the case its own title describes. The
        // rule did reject this shape, contradicting the CHANGELOG, and the test could not see it.
        expect(codes('component C { state c = true; const frag = <b>X</b>; <p>{ c ? frag : frag }</p> }'))
            .toEqual([]);
        expect(codes('component C { state c = true; const a = <b>A</b>; const z = <i>Z</i>; <p>{ c ? a : z }</p> }'))
            .toEqual([]);
    });

    it('counts PLACEMENTS, not reads: a handler, an attribute, or a shadowing binding is not one', () =>
    {
        // Counting every identifier read rejected code that measurably does NOT diverge - a value
        // read in a handler beside one placement, a value never placed at all, and a <For> row
        // parameter that merely shares the name.
        const frag = 'const frag = <b>X</b>;';
        expect(codes(`component C { ${ frag } <div onClick={() => console.log(frag)}>{frag}</div> }`)).toEqual([]);
        expect(codes(`component C { ${ frag } <p data-a={String(frag).length} data-b={String(frag).length}>t</p> }`)).toEqual([]);
        expect(codes(`component C { ${ frag } <p>{[1].map((frag) => frag)}{frag}</p> }`)).toEqual([]);
        // A single reference inside markup embedded in a hole is ONE reference, not two - whether
        // it was flagged used to depend on how TypeScript error-recovered the hole text.
        expect(codes(`component C { ${ frag } <div>{true && <div>{frag}</div>}</div> }`)).toEqual([]);
        // TWO child holes that merely READ the value are still zero placements - the discriminating
        // case for the gate, since counting happens per hole.
        expect(codes(`component C { ${ frag } <p>{String(frag).length}{String(frag).length}</p> }`)).toEqual([]);
    });

    it('says nothing about a non-markup local used twice', () =>
    {
        expect(codes('component C { const n = 5; <p>{n}{n}</p> }')).toEqual([]);
    });
});

describe('diagnoseModule - a row binding shadows a markup local of the same name', () =>
{
    // The placement walk had no scope, so a `<For let={frag}>` row named like a markup local was
    // counted as placing that local - an unsuppressable failure on a program that compiled before,
    // and the exact case this rule's own comment claims is NOT counted.
    it('does not count a For row binding as a placement of the local it shadows', () =>
    {
        expect(codes('component C { state items = ["a"]; const frag = <b>x</b>; void frag;'
            + ' <p><For each={items} key={(i) => i} let={frag}><i>{frag}{frag}</i></For></p> }'))
            .not.toContain('azeroth/markup-value-reused');
    });

    it('does not count a Show row binding either', () =>
    {
        expect(codes('component C { state v = true; const frag = <b>x</b>;'
            + ' <p>{frag}<Show when={v} let={frag}><i>{frag}</i></Show></p> }'))
            .not.toContain('azeroth/markup-value-reused');
    });

    it('still rejects a genuine reuse in the same component', () =>
    {
        expect(codes('component C { state items = ["a"]; const frag = <b>x</b>;'
            + ' <p>{frag}{frag}<For each={items} key={(i) => i} let={row}><i>{row}</i></For></p> }'))
            .toContain('azeroth/markup-value-reused');
    });
});

describe('diagnoseModule - outlet-bare', () =>
{
    // A bare `<Outlet />` lowers to `Outlet()` with no argument, which the runtime deliberately
    // refuses (nothing in that position can reach the layout's children). This rule moves the
    // refusal to compile time; every form that lowers to a props call stays legal.
    it('flags the bare self-closing form, with both working spellings in the message', () =>
    {
        const diag = find('component Shell(props: { children?: unknown }) { <div><Outlet /></div> }', 'azeroth/outlet-bare');
        expect(diag).toBeDefined();
        expect(diag!.severity).toBe('error');
        expect(diag!.message).toContain('<Outlet children={ props.children } />');
        expect(diag!.message).toContain('Outlet({ children: props.children })');
    });

    it('flags the empty open/close and whitespace-only forms identically', () =>
    {
        expect(codes('component Shell { <div><Outlet></Outlet></div> }')).toContain('azeroth/outlet-bare');
        expect(codes('component Shell { <div><Outlet>   </Outlet></div> }')).toContain('azeroth/outlet-bare');
    });

    it('flags a bare Outlet inside an expression hole and in module-scope markup', () =>
    {
        expect(codes('component Shell { <div>{ true ? <Outlet /> : null }</div> }')).toContain('azeroth/outlet-bare');
        expect(codes('export const row = () => <Outlet />;')).toContain('azeroth/outlet-bare');
    });

    it('does not flag any form that lowers to a props call', () =>
    {
        expect(codes('component Shell(props: { children?: unknown }) { <div><Outlet children={ props.children } /></div> }'))
            .not.toContain('azeroth/outlet-bare');
        expect(codes('component Shell { <div><Outlet><p>fallback</p></Outlet></div> }'))
            .not.toContain('azeroth/outlet-bare');
        expect(codes('component Shell(props: { children?: unknown }) { <div><Outlet {...props} /></div> }'))
            .not.toContain('azeroth/outlet-bare');
    });

    it('does not fire on a lowercase or unrelated tag', () =>
    {
        expect(codes('component C { <div><outlet /><Outlets /></div> }')).not.toContain('azeroth/outlet-bare');
    });
});

describe('diagnoseModule - outlet-bare user-override exemption', () =>
{
    // The compiler honors a user import of `Outlet` over the auto-imported builtin, and a
    // user's component may accept a no-props call - so the rule must not fire on it.
    it('exempts a module that imports its own Outlet (named, aliased, or default)', () =>
    {
        expect(codes("import { Outlet } from './my-outlet.ts';\ncomponent Shell { <div><Outlet /></div> }"))
            .not.toContain('azeroth/outlet-bare');
        expect(codes("import { Thing as Outlet } from './x.ts';\ncomponent Shell { <div><Outlet /></div> }"))
            .not.toContain('azeroth/outlet-bare');
        expect(codes("import Outlet from './x.ts';\ncomponent Shell { <div><Outlet /></div> }"))
            .not.toContain('azeroth/outlet-bare');
    });

    it('still flags the builtin: an explicit azerothjs import, and a type-only import of something else', () =>
    {
        expect(codes("import { Outlet } from 'azerothjs';\ncomponent Shell { <div><Outlet /></div> }"))
            .toContain('azeroth/outlet-bare');
        // A type-only import introduces no VALUE binding - the rendered Outlet is the builtin.
        expect(codes("import type { Outlet } from './x.ts';\ncomponent Shell { <div><Outlet /></div> }"))
            .toContain('azeroth/outlet-bare');
    });
});

describe('diagnoseModule - the embedded-markup walks cover every span that compiles markup', () =>
{
    // Markup held in a declaration value, in a `with { ... }` clause or in an effect's options
    // compiles like markup in a hole, so every rule that walks embedded markup reports there
    // with the same code it reports in markup position.
    const src = (body: string, render = '<p>{ d }</p>'): string =>
        'component C(props: { hot: boolean; items: number[]; v: string }) '
        + `{ state n = 0; derived d = n * 2; const frozen = 1; ${ body } ${ render } }`;

    const spans = (markup: string): Array<[string, string]> => [
        ['a declaration value', src(`derived box = (${ markup });`)],
        ['a with-clause', src(`store s = {} with { name: (${ markup }) };`)],
        ['effect options', src(`effect with { name: (${ markup }) } { n; }`)],
        ['effect (deps) options', src(`effect (n) with { name: (${ markup }) } { n; }`)],
        ['markup position', src('', markup)]
    ];

    const rules: Array<[string, string]> = [
        ['azeroth/for-missing-key', '<For each={ props.items } let={ it }><li>{ it }</li></For>'],
        ['azeroth/reserved-event-name', '<button onclick="go()">x</button>'],
        ['azeroth/duplicate-attr', '<b id="a" id="b">x</b>'],
        ['azeroth/handler-not-function', '<button onClick={ save() }>x</button>'],
        ['azeroth/bind-target-not-reactive', '<input bind:value={ frozen } />'],
        ['azeroth/assign-to-derived', '<button onClick={ () => { d = 3; } }>x</button>']
    ];

    for (const [code, markup] of rules)
    {
        it(`reports ${ code } in every span that holds the markup`, () =>
        {
            for (const [where, source] of spans(markup))
            {
                expect(codes(source), where).toContain(code);
            }
        });
    }

    it('reports a setup handler in a statement, an effect body and a module-scope helper', () =>
    {
        expect(codes(src('const box = <button onClick={ save() }>x</button>;')))
            .toContain('azeroth/handler-not-function');
        expect(codes(src('effect { const box = <button onClick={ save() }>x</button>; }')))
            .toContain('azeroth/handler-not-function');
        expect(codes('const row = () => (<button onClick={ save() }>x</button>);\ncomponent C { state n = 0; <p>{ n }</p> }'))
            .toContain('azeroth/handler-not-function');
    });

    it('reports a derived write in an `effect (deps)` body', () =>
    {
        expect(codes(src('effect (n) { d = 7; }'))).toContain('azeroth/assign-to-derived');
    });

    it('reports a derived write nested inside markup at the write\'s own identifier', () =>
    {
        const nested = [
            src('const box = <div>{ props.hot ? <b onClick={ () => { d = 3; } }/> : null }</div>;'),
            src('effect { const box = <div>{ props.hot ? <b onClick={ () => { d = 3; } }/> : null }</div>; }'),
            src('const box = <ul>{ props.items.map((it) => <li onClick={ () => { d = it; } }/>) }</ul>;'),
            src('', '<div>{ props.hot ? <b onClick={ () => { d = 3; } }/> : null }</div>')
        ];
        for (const source of nested)
        {
            const found = find(source, 'azeroth/assign-to-derived');
            expect(found).toBeDefined();
            expect(source.slice(found!.start, found!.end)).toBe('d');
            // The write, not the hole around it and not the declaration of `d` above it.
            expect(found!.start).toBeGreaterThan(source.indexOf('onClick'));
        }
    });

    it('leaves the reused-markup rule on markup position', () =>
    {
        // Its placement counter has no binding model, so widening it would warn on a value
        // placed in two statements, in one declaration value, or under a shadowing parameter.
        const frag = 'const frag = <b/>;';
        for (const source of [
            `component C { ${ frag } const a = (<li>{ frag }</li>); const b = (<li>{ frag }</li>); <p>{ a }{ b }</p> }`,
            `component C { ${ frag } derived two = (<li>{ frag }{ frag }</li>); <p>{ two }</p> }`,
            `component C { ${ frag } derived two = ((frag) => (<li>{ frag }{ frag }</li>)); <p>{ two }</p> }`
        ])
        {
            expect(codes(source)).not.toContain('azeroth/markup-value-reused');
        }
    });

    it('does not read an attribute named like a derived as a write to it', () =>
    {
        for (const source of [
            'component C(props: { rows: number[] }) { derived Row = props.rows[0]; derived first: Row = props.rows[0]; <p>{ first }</p> }',
            'component C { state n = 0; derived disabled = n > 1; derived box = (<button type="button" disabled={ disabled }>x</button>); <p>{ box }</p> }',
            'component C(props: { v: string }) { state n = 0; derived value = n * 2; derived box = (<input type="text" value={ props.v } />); <p>{ box }</p> }'
        ])
        {
            expect(codes(source)).not.toContain('azeroth/assign-to-derived');
            expect(() => generateModule(source, 'probe.azeroth')).not.toThrow();
        }
    });

    it('counts a derived write once per span, and once per markup expression in markup position', () =>
    {
        const writes = (source: string): AzerothDiagnostic[] =>
            diagnoseModule(source).filter((d) => d.code === 'azeroth/assign-to-derived');
        // One statement writing `d` outside markup and inside a hole is one finding.
        expect(writes('component C { state n = 0; derived d = n * 2; const x = (d = 1, <div>{ (d = 2) }</div>); <p>{ x }</p> }'))
            .toHaveLength(1);
        // Two holes of one markup root are two expressions, so two findings.
        expect(writes('component C { state n = 0; derived d = n * 2; <div>{ <b onClick={ () => { d = 1; } }/> }{ <i onClick={ () => { d = 2; } }/> }</div> }'))
            .toHaveLength(2);
    });
});

describe('diagnoseModule - azeroth/unknown-option', () =>
{
    const unknown = (source: string): [string, string][] => diagnoseModule(source)
        .filter((each) => each.code === 'azeroth/unknown-option')
        .map((each) => [source.slice(each.start, each.end), each.message]);
    const component = (body: string, markup = '<p>x</p>'): string => `component C { state q = 1; ${ body } ${ markup } }`;

    it.each([
        ['state', 'state a = 1 with { equls: () => true };', 'equls', 'equals, name'],
        ['derived', 'derived a = q + 1 with { equls: () => true };', 'equls', 'equals, name'],
        ['deferred', 'deferred a = q with { dealy: 3 };', 'dealy', 'delay, name'],
        ['effect', "effect with { nmae: 'x' } { void q; }", 'nmae', 'name'],
        ['effect (...)', 'effect (q) with { skipInitail: true } { void q; }', 'skipInitail', 'skipInitial, name'],
        ['store', "store a = { n: 1 } with { nmae: 'x' };", 'nmae', 'name'],
        ['resource', 'resource a = async () => 1 with { sorce: q };', 'sorce', 'source, equals, initialValue, initialError, name'],
        ['stream', "stream a = async () => new Response('') with { parze: 'text' };", 'parze', 'source, equals, parse, initial, name'],
        ['selector', 'selector a = q with { equls: () => true };', 'equls', 'equals, name'],
        ['form', "form a = { n: '' } with { onSubmitt: () => undefined };", 'onSubmitt', 'validate, schema, validateForm, validateAsync, asyncDebounceMs, onSubmit, initial, name'],
        ['form', "form a = { n: '' } with { validateArray: () => null };", 'validateArray', 'validate, schema, validateForm, validateAsync, asyncDebounceMs, onSubmit, initial, name'],
        ['form[]', "form a[] = { n: '' } with { initail: [] };", 'initail', 'validate, validateForm, validateAsync, asyncDebounceMs, initial, validateArray, name'],
        ['form[]', "form a[] = { n: '' } with { onSubmit: () => undefined };", 'onSubmit', 'validate, validateForm, validateAsync, asyncDebounceMs, initial, validateArray, name'],
        ['form[]', "form a[] = { n: '' } with { schema: rows };", 'schema', 'validate, validateForm, validateAsync, asyncDebounceMs, initial, validateArray, name']
    ])('is an error at an option %s does not take', (keyword, declaration, name, allowed) =>
    {
        const source = component(declaration);
        expect(unknown(source)).toEqual([[name, `Unknown option '${ name }' for \`${ keyword }\`. Allowed: ${ allowed }.`]]);
        expect(diagnoseModule(source).find((each) => each.code === 'azeroth/unknown-option')?.severity).toBe('error');
    });

    it('is found wherever a keyword is lowered', () =>
    {
        const clause = 'effect (q) with { skipInitail: true } { void q; }';
        for (const source of [
            component(`function go() { ${ clause } }`),
            component(`effect { ${ clause } }`),
            component(`selector a = q with { equals: () => { ${ clause } return true; } };`),
            component(`store a = () => { ${ clause } return {}; };`),
            component(`derived a = (() => { ${ clause } return q; })();`),
            component(`resource a = async () => { ${ clause } return 1; };`),
            component(`form a = { n: (() => { ${ clause } return ''; })() };`),
            component('function go() { state a = 1 with { skipInitail: 1 }; }'),
            component('function go() { derived a = q with { skipInitail: 1 }; }'),
            component('function go() { deferred a = q with { skipInitail: 1 }; }'),
            component('effect (q)\n    with\n    {\n        skipInitail: true\n    }\n    { void q; }'),
            component('', `<button onClick={ () => { ${ clause } } }>x</button>`),
            component('', `<p>{ (() => { ${ clause } return 1; })() }</p>`),
            `export function useQ(q: number) { ${ clause } }\ncomponent C { <p>x</p> }`,
            "state cart = 1 with { skipInitail: 'x' };\ncomponent C { <p>x</p> }"
        ])
        {
            expect(unknown(source).map(([name]) => name), source).toEqual(['skipInitail']);
        }
    });

    it('reads every way of writing a name, and only the clause\'s own names', () =>
    {
        const names = (clause: string): string[] => unknown(component(`const equls = () => true; const key = 'x'; const more = {}; state a = 1 with ${ clause };`)).map(([name]) => name);
        expect(names("{ 'equls': () => true }")).toEqual(["'equls'"]);
        expect(names('{ equls }')).toEqual(['equls']);
        expect(names('{ equls() { return true; } }')).toEqual(['equls']);
        expect(names('{ get equls() { return () => true; } }')).toEqual(['equls']);
        expect(names("{ Equals: () => true, nmae: 'a' }")).toEqual(['Equals', 'nmae']);
        expect(names("{ 'equals': () => true, n\\u0061me: 'a' }")).toEqual([]);
        expect(names("{ [key]: 1, ['equls']: 1, ...more }")).toEqual([]);
        expect(names("{ equals: () => ({ nested: { equls: 1 } }) === null, name: 'a' }")).toEqual([]);
        expect(names('{}')).toEqual([]);
    });

    it('reads a clause whose values hold markup or a keyword', () =>
    {
        const names = (clause: string): string[] => unknown(component(`form a = { n: '' } with ${ clause };`)).map(([name]) => name);
        const submit = (body: string, after = ''): string => `{\n    onSubmit: async (values) => {\n        ${ body }\n    }${ after }\n}`;
        const saved = "toast(<b>Saved</b>, {\n                kind: 'ok'\n            });";
        expect(names(submit(`try {\n            await save(values);\n            ${ saved }\n        }\n        catch (error) {\n            hide(error);\n        }`))).toEqual([]);
        expect(names(submit(`if (q > 0) {\n            ${ saved }\n        }\n        else {\n            hide(q);\n        }`, ', nmae: 1'))).toEqual(['nmae']);
        expect(names("{ onSubmit: () => toast(<b>Saved</b>, { action: link(<i>Undo</i>), kind: 'ok' }) }")).toEqual([]);
        expect(names("{ onSubmit: () => { show(<p>it's saved</p>); }, validat: {} }")).toEqual(['validat']);
        expect(names('{ onSubmit: () => show(<p>{ `a${ 1 }` }</p>), validat: {} }')).toEqual(['validat']);
        expect(names("{ validateForm: (v: import('./x', { with: { 'resolution-mode': 'import' } }).T) => null, validat: {} }")).toEqual(['validat']);
        expect(names(submit('state seen: { readonly n: number } = { n: 1 };\n        return seen.n;', ', validat: {}'))).toEqual(['validat']);
    });

    it.each([
        ['state', (clause: string) => `state a = 1 with ${ clause };`],
        ['derived', (clause: string) => `derived a = q with ${ clause };`],
        ['effect', (clause: string) => `effect with ${ clause } { void q; }`],
        ['effect (...)', (clause: string) => `effect (q) with ${ clause } { void q; }`],
        ['resource', (clause: string) => `resource a = async () => 1 with ${ clause };`],
        ['form[]', (clause: string) => `form a[] = { n: '' } with ${ clause };`]
    ])('reports a clause that does not parse at its first error, and names nothing in it, for %s', (keyword, declare) =>
    {
        for (const [clause, at] of [['{ ..more }', 2], ["{ name 'x' }", 7], ["{ equls: 1, name 'x' }", 17], ['{ q.page }', 3]] as const)
        {
            const source = component(declare(clause));
            const from = source.indexOf(clause) + at;
            expect(diagnoseModule(source).filter((each) => /syntax|unknown-option/.test(each.code)), clause).toEqual([
                { code: 'azeroth/syntax', severity: 'error', message: `Syntax error in the options of \`${ keyword }\`.`, start: from, end: from + 1 }
            ]);
        }
    });

    it('takes a resource\'s seeds', () =>
    {
        expect(unknown(component('resource a = async () => 1 with { source: q, initialValue: 1, initialError: null };'))).toEqual([]);
    });
});

describe('diagnoseModule - the absorbed-markup message names both fixes', () =>
{
    const sentence = 'Markup at the top level of a value is not part of the value. If this markup is the '
        + 'component\'s render, end the declaration with `;` before it; if it is the declaration\'s value, '
        + 'wrap it in parentheses.';

    it('carries the two-case sentence at the absorbed tag', () =>
    {
        const shapes: Array<[string, string]> = [
            ['component App { derived x = <div/>;\n  <p>ok</p> }', '<div'],
            ['component App { state f = () => <li/>;\n  <p>ok</p> }', '<li'],
            ['component App { state count = 0\n  <section id="x"><p>hi</p></section> }', '<p'],
            ['component App { state count = 0\n  <div>{ count() }<p>x</p></div> }', '<p'],
            ['component App { state count = 0\n  <div>Ends: <b>now</b></div> }', '<b']
        ];
        for (const [source, tag] of shapes)
        {
            const diag = find(source, 'azeroth/unterminated-declaration');
            expect(diag?.message).toContain(sentence);
            expect(diag && source.slice(diag.start, diag.end)).toBe(tag);
        }
    });

    it('leaves the general missing-semicolon message alone', () =>
    {
        // The character before the `<` is a letter, a digit or `%`, which the scanner reads as
        // an operator position, so these shapes never reach the absorbed-markup branch.
        for (const source of [
            'component App { state count = 0\n  <div>hi</div> }',
            'component App { state count = 0\n  <section id="x">t<p>hi</p></section> }',
            'component App { state count = 0\n  <div>{ count() }t<p>x</p></div> }'
        ])
        {
            const diag = find(source, 'azeroth/unterminated-declaration');
            expect(diag?.message).toContain('is missing its terminating `;`');
            expect(diag?.message).not.toContain('wrap it in parentheses');
            expect(diag && source.slice(diag.start, diag.end)).toBe('state count');
        }
    });
});
