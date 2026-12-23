// @vitest-environment node
/**
 * The type-checking layer, over a real TypeScript program.
 *
 * These tests exercise the GENUINE checker: each case is projected to virtual TypeScript, run
 * through a real TypeScript program and its checker, and the resulting diagnostics are mapped back to
 * `.azeroth` spans. There is no heuristic/syntactic type inference under test here - a rejection
 * means the real TypeScript checker found the type error, and an acceptance means it did not.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { failedContract } from '../src/project.ts';
import { createIncrementalChecker, typeCheckModuleTS } from '../src/typecheck-ts.ts';

// A real path inside the compiler package so a bare `azerothjs` import resolves through the
// workspace node_modules - which is what activates real-type checking of the built-in components.
const REPO_FILE = fileURLToPath(new URL('../src/__typecheck_probe__.azeroth', import.meta.url));

describe('typeCheckModuleTS - handler type checking (TypeScript program)', () =>
{
    it('rejects a number-typed state as an event handler', () =>
    {
        const source = `component Counter {
    state count = 0;
    <button onClick={count}>tick</button>
}`;
        const diagnostics = typeCheckModuleTS(source);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]!.code).toBe('azeroth/handler-type');
        expect(diagnostics[0]!.severity).toBe('error');
        // The message carries the real TypeScript wording (a `satisfies` failure).
        expect(diagnostics[0]!.message).toContain('satisfy');
    });

    it('reports a generator in a handler that delegates to an iterator it cannot drive, as one that yields a wrong value', () =>
    {
        // TypeScript 7 reports both with the same member-level message, where TypeScript 6 headed the first 2766, which
        // the build ignored.
        const pre = 'interface Cell { label: string; value: string }\ndeclare const inner: Generator<number, void, Cell>;\ndeclare const cells: Generator<{}, void, unknown>;\n';
        const handler = (body: string): string => `${ pre }component C {\n    <button onClick={() => { function* g()${ body } void g; }}>x</button>\n}`;
        for (const [body, operand] of [[': Generator<number, void, {}> { yield* inner; }', 'inner'], [': Generator<Cell, void, unknown> { yield* cells; }', 'cells']])
        {
            const source = handler(body!);
            const diagnostics = typeCheckModuleTS(source);
            expect(diagnostics.map((d) => [d.code, source.slice(d.start, d.end)]), operand).toEqual([['azeroth/prop-type', operand]]);
            expect(diagnostics[0]!.message).toContain("Type '{}' is missing the following properties from type 'Cell': label, value");
        }
        expect(typeCheckModuleTS(handler(': Generator<number, void, Cell> { yield* inner; }'))).toEqual([]);
    });

    it('locates the error on the offending handler value', () =>
    {
        const source = `component Counter {
    state count = 0;
    <button onClick={count}>tick</button>
}`;
        const { start, end } = typeCheckModuleTS(source)[0]!;
        expect(source.slice(start, end)).toBe('count');
    });

    it('accepts a handler typed with a specific event (MouseEvent), not just Event', () =>
    {
        // The handler check must accept the correct, more-specific event signatures developers write
        // - a precise `(event: Event) => void` target would reject these via contravariance.
        const source = `component C {
    <button onClick={(e: MouseEvent) => e.preventDefault()}>x</button>
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('accepts a conditional handler - null/undefined/false mean "no handler" (GRAMMAR)', () =>
    {
        // The value rule the GRAMMAR documents and attachEvent enforces: `onClick={ open && fn }`
        // needs no ternary. The ambient type must encode the SAME rule, or the gate rejects a
        // program the specification blesses.
        expect(typeCheckModuleTS('component C(props: { on: boolean }) { <button onClick={ props.on && (() => 1) }>x</button> }'))
            .toHaveLength(0);
        expect(typeCheckModuleTS('component C(props: { fn: (() => void) | null }) { <button onClick={ props.fn }>x</button> }'))
            .toHaveLength(0);
    });

    it('still rejects true and other non-functions - the exact set attachEvent throws on', () =>
    {
        expect(typeCheckModuleTS('component C(props: { on: boolean }) { <button onClick={ props.on }>x</button> }').length)
            .toBeGreaterThan(0);
    });

    it('accepts an arrow-function handler that mutates state', () =>
    {
        const source = `component Counter {
    state count = 0;
    <button onClick={() => count++}>tick</button>
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it.each(['batch', 'untrack', 'effect', 'cleanup'])('checks a block of %s in a handler as part of the handler', (block) =>
    {
        const handler = (body: string): string => `declare function save(id: string): void;\ncomponent C { <button onClick={ () => { ${ block } { ${ body } } } }>x</button> }`;
        const source = handler('save(5);');
        expect(typeCheckModuleTS(source).map((d) => [d.code, source.slice(d.start, d.end)])).toEqual([['azeroth/prop-type', '5']]);
        expect(typeCheckModuleTS(handler("save('a');"))).toEqual([]);
        // The same block in the component's body is left to azeroth check.
        expect(typeCheckModuleTS(`declare function save(id: string): void;\ncomponent C { ${ block } { save(5); } <p>x</p> }`)).toEqual([]);
    });

    it('accepts a locally-declared function as a handler', () =>
    {
        const source = `component Counter {
    state count = 0;
    const onTick = () => { count++; };
    <button onClick={onTick}>tick</button>
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('rejects a string-typed derived as a handler', () =>
    {
        const source = `component Label {
    state name = "world";
    derived greeting = "hello " + name;
    <button onClick={greeting}>go</button>
}`;
        const diagnostics = typeCheckModuleTS(source);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]!.code).toBe('azeroth/handler-type');
    });

    it('uses props types: a number prop is rejected, a function prop is accepted', () =>
    {
        const bad = `component Row(props: { onSelect: number }) {
    <button onClick={props.onSelect}>pick</button>
}`;
        expect(typeCheckModuleTS(bad)).toHaveLength(1);

        const good = `component Row(props: { onSelect: (event: Event) => void }) {
    <button onClick={props.onSelect}>pick</button>
}`;
        expect(typeCheckModuleTS(good)).toHaveLength(0);
    });

    it('checks every component in a module independently', () =>
    {
        const source = `component A {
    state n = 1;
    <button onClick={n}>a</button>
}
component B {
    state f = () => {};
    <button onClick={f}>b</button>
}`;
        const diagnostics = typeCheckModuleTS(source);
        // Only A's handler is a non-function; B's is fine.
        expect(diagnostics).toHaveLength(1);
        expect(source.slice(diagnostics[0]!.start, diagnostics[0]!.end)).toBe('n');
    });

    it('checks no module without a component', () =>
    {
        expect(typeCheckModuleTS('export const v: string = (;\n')).toEqual([]);
    });

    it('returns nothing for a component with no handlers', () =>
    {
        const source = `component Static {
    state count = 0;
    <p>{count}</p>
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('does NOT flag a valid handler over stylistic-only diagnostics (soundness)', () =>
    {
        // `() => (read, count++)` is a valid function; TypeScript emits only a stylistic
        // "left side of comma is unused" (2695) here, which must NOT fail the build.
        const source = `component C {
    state count = 0;
    const read = 1;
    <button onClick={() => (read, count++)}>x</button>
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });
});

describe('typeCheckModuleTS - a satisfies expression an author writes', () =>
{
    const PRE = `interface Route { path: string }
declare const port: { path: number };
component Menu(props: { first: unknown }) { <p>{ String(props.first) }</p> }
`;

    it.each([
        ['a module initializer', 'const home = port satisfies Route;\nexport component App { <p>{ String(home) }</p> }'],
        ['a function', 'export function home() { return port satisfies Route; }\nexport component App { <p>x</p> }'],
        ['a component body', 'export component App { const home = 5 satisfies Route; <p>{ String(home) }</p> }'],
        ['an expression between tags', 'export component App { <p>{ String(port satisfies Route) }</p> }'],
        ['an expression between the tags of markup in an attribute', 'export component App { <Menu first={ <p>{ String(port satisfies Route) }</p> } /> }'],
        ['a with clause', 'export component App { state q = 1; selector is = q with { equals: () => !(port satisfies Route) }; <p>{ String(is) }</p> }']
    ])('is left to azeroth check in %s', (_, code) =>
    {
        expect(typeCheckModuleTS(`${ PRE }${ code }`)).toEqual([]);
    });

    it('fails the check inside an attribute, as a prop type error where TypeScript reports it', () =>
    {
        for (const markup of ['<Menu first={ port satisfies Route } />', '<button onClick={ () => { void (port satisfies Route); } }>x</button>'])
        {
            const source = `${ PRE }export component App { ${ markup } }`;
            const diagnostics = typeCheckModuleTS(source);
            expect(diagnostics.map((each) => [each.code, source.slice(each.start, each.end)]), markup).toEqual([['azeroth/prop-type', 'satisfies']]);
            expect(diagnostics[0]!.message).toContain("does not satisfy the expected type 'Route'");
        }
    });

    it('is told from the two contracts of a host element by the type it names', () =>
    {
        const named = (type: string): string | null => failedContract(`Type '5' does not satisfy the expected type '${ type }'.`);
        expect(['AzerothHandler<"onClick">', 'AzerothRef<"p", "html">'].map(named)).toEqual(['handler', 'ref']);
        // Whatever language and quotes TypeScript words the message in.
        expect(failedContract('Der Typ "5" erf\u00fcllt den erwarteten Typ "AzerothRef<"p", "html">" nicht.')).toBe('ref');
        expect(failedContract('Typ 5 nevyhovuje typu AzerothHandler<"onClick">.')).toBe('handler');
        for (const type of ['AzerothHandlerMap', 'AzerothRefMap', 'MyAzerothHandler<string>', 'MyAzerothRef<string>', 'Anchor'])
        {
            expect(named(type), type).toBeNull();
        }
    });

    it('leaves the handler and ref contracts of a host element as they are', () =>
    {
        const source = `${ PRE }export component App { <button ref={ 5 } onClick={ 7 }>x</button> }`;
        expect(typeCheckModuleTS(source).map((each) => [each.code, source.slice(each.start, each.end).trim()])).toEqual([['azeroth/ref-type', '5'], ['azeroth/handler-type', '7']]);
    });
});

describe('typeCheckModuleTS - component prop type checking (TypeScript program)', () =>
{
    const CHILD = `component Child(props: { count: number }) {
    <p>{props.count}</p>
}
`;

    it('rejects a wrong-typed prop and locates it', () =>
    {
        const source = CHILD + `component Parent {
    <Child count={"hello"} />
}`;
        const diagnostics = typeCheckModuleTS(source);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]!.code).toBe('azeroth/prop-type');
        expect(source.slice(diagnostics[0]!.start, diagnostics[0]!.end)).toBe('count');
    });

    it('accepts a correctly-typed prop fed from state', () =>
    {
        const source = CHILD + `component Parent {
    state n = 0;
    <Child count={n} />
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('reports a missing required prop', () =>
    {
        const source = CHILD + `component Parent {
    <Child />
}`;
        const diagnostics = typeCheckModuleTS(source);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]!.code).toBe('azeroth/prop-missing');
    });

    it('reports a misspelled prop name, which TypeScript answers with a correction', () =>
    {
        const source = CHILD + `component Parent {
    <Child cuont={1} />
}`;
        const diagnostics = typeCheckModuleTS(source);
        expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(['azeroth/prop-type']);
        expect(source.slice(diagnostics[0]!.start, diagnostics[0]!.end)).toBe('cuont');
        expect(diagnostics[0]!.message).toContain("Did you mean to write 'count'?");
    });

    it('reports a misspelled literal value, which TypeScript answers with a correction', () =>
    {
        const source = `component Card(props: { size: 'small' | 'large' }) {
    <p>{props.size}</p>
}
component Parent {
    <Card size="smal" />
}`;
        const diagnostics = typeCheckModuleTS(source);
        expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(['azeroth/prop-type']);
        expect(source.slice(diagnostics[0]!.start, diagnostics[0]!.end)).toBe('size');
        expect(diagnostics[0]!.message).toContain('Did you mean \'"small"\'?');
    });

    it('treats on* on a COMPONENT as a component-typed prop, not a DOM Event handler', () =>
    {
        const base = `component Child(props: { onPick: (id: number) => void }) {
    <button onClick={() => props.onPick(1)}>x</button>
}
`;
        const good = base + `component Parent {
    const pick = (id: number) => {};
    <Child onPick={pick} />
}`;
        expect(typeCheckModuleTS(good)).toHaveLength(0);

        const bad = base + `component Parent {
    <Child onPick={5} />
}`;
        const diagnostics = typeCheckModuleTS(bad);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]!.code).toBe('azeroth/prop-type');
    });
});

describe('typeCheckModuleTS - the with clause of a store, a selector, a resource or a stream', () =>
{
    it.each([
        ['a reactive block', '{ untrack { void 0; } return true; }'],
        ['markup', '{ const mark = <b>1</b>; void mark; return true; }'],
        ['markup beside an object over several lines', '{ const pair = [<b>1</b>, {\n    n: 1\n}]; void pair; return true; }']
    ])('accepts %s in it', (_, body) =>
    {
        for (const declaration of [`selector made = q with { equals: () => ${ body } };`, `store made = { n: 1 } with { name: String((() => ${ body })()) };`,
            `resource made = async () => 1 with { equals: () => ${ body }, source: q };`, `stream made = async () => new Response('') with { equals: () => ${ body }, source: q };`])
        {
            expect(typeCheckModuleTS(`component C { state q = 1; ${ declaration } <p>{ String(made) }</p> }`), declaration).toEqual([]);
        }
    });
});

describe('typeCheckModuleTS - form keyword (TypeScript program)', () =>
{
    it('accepts a well-typed form (createForm infers the field shape from initial)', () =>
    {
        const source = `import { createForm, required, email, combine } from 'azerothjs';
component SignIn {
    form login = { email: '', password: '' } with {
        validate: { email: combine(required(), email()), password: required() },
        onSubmit: async (values) => { console.log(values.email, values.password); }
    };
    <form onSubmit={login.handleSubmit}>
        <input value={login.values().email} />
        <p>{login.errors().email}</p>
        <button disabled={login.submitting()}>Go</button>
    </form>
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('accepts a form with no with-clause', () =>
    {
        const source = `import { createForm } from 'azerothjs';
component C {
    form f = { name: '', age: 0 };
    <p>{f.values().name}{f.values().age}</p>
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('accepts field-sugar access and bind:value={form.field} (typed via the FormApi<T> & T projection)', () =>
    {
        const source = `import { createForm } from 'azerothjs';
component C {
    form f = { name: '', count: 0 };
    <form onSubmit={f.handleSubmit}>
        <input bind:value={f.name} />
        <p>{f.name}{f.count}</p>
        <button disabled={f.submitting()}>Go</button>
    </form>
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });
});

describe('typeCheckModuleTS - component bind: directive (TypeScript program)', () =>
{
    const FIELD = `component Field(props: { value: string; onInput?: (v: string) => void }) {
    <input value={props.value} onInput={(e) => props.onInput?.((e.target as HTMLInputElement).value)} />
}
`;

    it('accepts bind:value to a component that declares value + a matching onInput', () =>
    {
        const source = FIELD + `component Parent {
    state name = "";
    <Field bind:value={name} />
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('rejects bind:value when the bound state type does not match the prop type', () =>
    {
        const source = FIELD + `component Parent {
    state count = 0;
    <Field bind:value={count} />
}`;
        const diagnostics = typeCheckModuleTS(source);
        expect(diagnostics.length).toBeGreaterThanOrEqual(1);
    });
});

describe('typeCheckModuleTS - cross-FILE resolution (TypeScript module resolution)', () =>
{
    const CHILD = `export component Child(props: { count: number }) {
    <p>{props.count}</p>
}`;
    const fs = (): ((path: string) => string | undefined) =>
    {
        const files = new Map([['/proj/child.azeroth', CHILD]]);
        return (path: string): string | undefined => files.get(path);
    };

    it('rejects a wrong-typed prop on a component imported from another .azeroth file', () =>
    {
        const parent = `import { Child } from './child.azeroth';
component Parent {
    <Child count={"oops"} />
}`;
        const diagnostics = typeCheckModuleTS(parent, { fileName: '/proj/parent.azeroth', readFile: fs() });
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]!.code).toBe('azeroth/prop-type');
        expect(parent.slice(diagnostics[0]!.start, diagnostics[0]!.end)).toBe('count');
    });

    it('accepts a correctly-typed cross-file prop', () =>
    {
        const parent = `import { Child } from './child.azeroth';
component Parent {
    state n = 0;
    <Child count={n} />
}`;
        expect(typeCheckModuleTS(parent, { fileName: '/proj/parent.azeroth', readFile: fs() })).toHaveLength(0);
    });

    it('resolves an extensionless import to the sibling .azeroth file', () =>
    {
        const parent = `import { Child } from './child';
component Parent {
    <Child count={"x"} />
}`;
        expect(typeCheckModuleTS(parent, { fileName: '/proj/parent.azeroth', readFile: fs() })).toHaveLength(1);
    });

    it('degrades to no error (not a false positive) when an import cannot be resolved', () =>
    {
        const parent = `import { Ghost } from './nope.azeroth';
component Parent {
    <Ghost count={"x"} />
}`;
        expect(typeCheckModuleTS(parent, { fileName: '/proj/parent.azeroth', readFile: fs() })).toHaveLength(0);
    });
});

describe('typeCheckModuleTS - soundness: no false positives on children / control-flow', () =>
{
    it('does not flag control-flow built-ins with children (For)', () =>
    {
        const source = 'component C { state list = [1, 2, 3]; <ul><For each={list}>{(i) => <li>{i}</li>}</For></ul> }';
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('types the For row param as the VALUE: member reads, optional members included', () =>
    {
        // The row must not surface as the runtime getter (`() => T`): a getter-typed param
        // makes every member read a TS2339 - which whole-value holes (`<li>{i}</li>`) can
        // never detect, since a function child is legal there.
        const source = `component C {
    state options: Array<{ id: string; label: string; icon?: string }> = [];
    <ul><For each={options} key={(option) => option.id}>{(option, index) =>
        <li>{ option.icon !== undefined ? option.icon : option.label }{ index }</li>
    }</For></ul>
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('types the row as the VALUE in a COMPONENT-rooted row body', () =>
    {
        const source = `component Chip(props: { label: string; icon?: string }) {
    <span>{props.label}</span>
}
component C {
    state options: Array<{ id: string; label: string; icon?: string }> = [];
    <For each={options} key={(option) => option.id}>{(option) =>
        <Chip label={ option.label } icon={ option.icon ?? '-' } />
    }</For>
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('types a derived find() result as the VALUE: optional chaining + guarded reads', () =>
    {
        const source = `component C {
    state value = 'a';
    state options: Array<{ id: string; label: string; icon?: string }> = [];
    derived selected = options.find((option) => option.id === value);
    <div>
        <Show when={ selected !== undefined && selected.icon !== undefined }>
            <p>{ selected?.icon ?? '-' }</p>
        </Show>
        <span>{ selected?.label ?? 'none' }</span>
    </div>
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('does not flag control-flow built-ins with children (Show)', () =>
    {
        const source = 'component C { state on = true; <Show when={on}><p>hi</p></Show> }';
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('does not flag a user component that takes its children as markup', () =>
    {
        const source = `component Card(props: { title: string }) {
    <div>{props.title}</div>
}
component App {
    <Card title={"x"}>hello</Card>
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('does not flag a child-bearing component over a required `children` prop', () =>
    {
        const source = `component Box(props: { children: unknown }) {
    <div>x</div>
}
component App {
    <Box>hi</Box>
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('does not flag markup children against a render-function `children` type', () =>
    {
        // The children placeholder must satisfy ANY declared `children` type (a render function, a
        // node, a string) without checking its value - never a false "missing prop".
        const source = `component List(props: { rows: number[]; children: (n: number) => unknown }) {
    <ul>x</ul>
}
component App {
    state rows = [1, 2, 3];
    <List rows={rows}>{(n) => <li>{n}</li>}</List>
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('does not flag markup children against a non-function `children` type', () =>
    {
        const source = `component Card(props: { children: string }) {
    <div>x</div>
}
component App {
    <Card>hello</Card>
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });
});

describe('typeCheckModuleTS - missing required props (TypeScript program)', () =>
{
    const CARD = `component Card(props: { title: string }) {
    <div>{props.title}</div>
}
`;

    it('reports a missing required prop on a self-closing component, located on the tag', () =>
    {
        const source = CARD + `component App {
    <Card />
}`;
        const diagnostics = typeCheckModuleTS(source);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]!.code).toBe('azeroth/prop-missing');
        expect(source.slice(diagnostics[0]!.start, diagnostics[0]!.end)).toBe('<Card');
    });

    it('still reports a missing required prop even when children are provided', () =>
    {
        const source = CARD + `component App {
    <Card>hello</Card>
}`;
        const diagnostics = typeCheckModuleTS(source);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]!.code).toBe('azeroth/prop-missing');
    });

    it('reports a missing required `children` when none are given', () =>
    {
        const source = `component Box(props: { children: unknown }) {
    <div>x</div>
}
component App {
    <Box />
}`;
        const diagnostics = typeCheckModuleTS(source);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]!.code).toBe('azeroth/prop-missing');
    });

    it('reports a missing required prop across a .azeroth file boundary', () =>
    {
        const exported = `export ${ CARD }`;
        const files = new Map([['/proj/card.azeroth', exported]]);
        const source = `import { Card } from './card.azeroth';
component App {
    <Card />
}`;
        const diagnostics = typeCheckModuleTS(source, { fileName: '/proj/app.azeroth', readFile: (p) => files.get(p) });
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]!.code).toBe('azeroth/prop-missing');
    });
});

describe('typeCheckModuleTS - false-positive guards (soundness audit)', () =>
{
    it('accepts a spread that supplies the required props', () =>
    {
        const source = `component Child(props: { a: number; b: string }) {
    <p>{props.a}</p>
}
component App {
    state rest = { a: 1, b: "x" };
    <Child {...rest} />
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('accepts an omitted optional prop', () =>
    {
        const source = `component Child(props: { a?: number }) {
    <p>x</p>
}
component App {
    <Child />
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('accepts a static string attribute against a string prop', () =>
    {
        const source = `component Child(props: { label: string }) {
    <p>{props.label}</p>
}
component App {
    <Child label="hi" />
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('accepts a bare boolean attribute against a boolean prop', () =>
    {
        const source = `component Child(props: { disabled?: boolean }) {
    <p>x</p>
}
component App {
    <Child disabled />
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('accepts a valid union-member attribute', () =>
    {
        const source = `component Child(props: { size: "sm" | "lg" }) {
    <p>x</p>
}
component App {
    <Child size="sm" />
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('still rejects a static string against a number prop', () =>
    {
        const source = `component Child(props: { count: number }) {
    <p>{props.count}</p>
}
component App {
    <Child count="5" />
}`;
        const diagnostics = typeCheckModuleTS(source);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]!.code).toBe('azeroth/prop-type');
    });

    it('still rejects a wrong union member', () =>
    {
        const source = `component Child(props: { size: "sm" | "lg" }) {
    <p>x</p>
}
component App {
    <Child size="xl" />
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(1);
    });

    it('accepts a markup-valued prop (e.g. a fallback element) without a false error', () =>
    {
        const source = `component Child(props: { slot: unknown }) {
    <p>x</p>
}
component App {
    <Child slot={<b>hi</b>} />
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('accepts a handler whose body embeds markup without a false error', () =>
    {
        const source = 'component C { <button onClick={() => render(<span>x</span>)}>go</button> }';
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('keeps a markup-valued prop present while still catching a sibling missing prop', () =>
    {
        const source = `component Child(props: { title: string; slot: unknown }) {
    <p>x</p>
}
component App {
    <Child slot={<b>hi</b>} />
}`;
        const diagnostics = typeCheckModuleTS(source);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]!.code).toBe('azeroth/prop-missing');
    });
});

describe('typeCheckModuleTS - built-in control-flow components (real types via azerothjs)', () =>
{
    it('accepts a well-formed <For> (each + key + render children)', () =>
    {
        const source = `component C {
    state list = [1, 2, 3];
    <ul><For each={list} key={(i: number) => i}>{(i: number) => <li>{i}</li>}</For></ul>
}`;
        expect(typeCheckModuleTS(source, { fileName: REPO_FILE })).toHaveLength(0);
    });

    it('rejects a <For> missing its required `key` (a runtime crash)', () =>
    {
        const source = `component C {
    state list = [1, 2, 3];
    <ul><For each={list}>{(i: number) => <li>{i}</li>}</For></ul>
}`;
        const diagnostics = typeCheckModuleTS(source, { fileName: REPO_FILE });
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]!.code).toBe('azeroth/prop-missing');
    });

    it('rejects a <For> whose `each` is not iterable', () =>
    {
        const source = `component C {
    <ul><For each={5} key={(i: number) => i}>{(i: number) => <li>{i}</li>}</For></ul>
}`;
        const diagnostics = typeCheckModuleTS(source, { fileName: REPO_FILE });
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]!.code).toBe('azeroth/prop-type');
    });

    it('rejects a <Show> missing its required `when`', () =>
    {
        const source = `component C {
    <Show><p>hi</p></Show>
}`;
        const diagnostics = typeCheckModuleTS(source, { fileName: REPO_FILE });
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]!.code).toBe('azeroth/prop-missing');
    });

    it('accepts a factory prop (`fallback`) given the inner value (codegen wraps it in a thunk)', () =>
    {
        const source = `component C {
    state on = true;
    <Show when={on} fallback={document.createElement("p")}><span>hi</span></Show>
}`;
        expect(typeCheckModuleTS(source, { fileName: REPO_FILE })).toHaveLength(0);
    });

    it('rejects a factory prop (`fallback`) whose inner value is the wrong type', () =>
    {
        const source = `component C {
    state on = true;
    <Show when={on} fallback={new Date(0)}><span>hi</span></Show>
}`;
        const diagnostics = typeCheckModuleTS(source, { fileName: REPO_FILE });
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]!.code).toBe('azeroth/prop-type');
    });

    it('does not treat a user component named like a built-in as the built-in', () =>
    {
        const source = `component For(props: { each: number }) {
    <p>{props.each}</p>
}
component C {
    <For each={1} />
}`;
        expect(typeCheckModuleTS(source, { fileName: REPO_FILE })).toHaveLength(0);
    });

    it('degrades to no built-in check when azerothjs cannot be resolved', () =>
    {
        // No file path -> the bare `azerothjs` import does not resolve -> built-ins fall back
        // to `any`, so even an obviously wrong `each` produces no error (sound: never a false error).
        const source = `component C {
    <ul><For each={5} key={(i: number) => i}>{(i: number) => <li>{i}</li>}</For></ul>
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });
});

describe('typeCheckModuleTS - cross-region resolution (TypeScript program)', () =>
{
    it('resolves a module-level helper used in a handler', () =>
    {
        const source = `function makeHandler() { return () => {}; }
component C {
    <button onClick={makeHandler()}>x</button>
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('rejects a module-level non-function constant used as a handler', () =>
    {
        const source = `const NOT_FN = 5;
component C {
    <button onClick={NOT_FN}>x</button>
}`;
        const diagnostics = typeCheckModuleTS(source);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]!.code).toBe('azeroth/handler-type');
    });
});

describe('typeCheckModuleTS - function-style signature props (interface + generics)', () =>
{
    it('checks props declared via an interface signature `component Card(props: CardProps)`', () =>
    {
        const base = `interface CardProps { title: string }
component Card(props: CardProps) { <h1>{props.title}</h1> }
`;
        expect(typeCheckModuleTS(base + 'component App { <Card title={"hi"} /> }')).toHaveLength(0);

        const bad = typeCheckModuleTS(base + 'component App { <Card title={5} /> }');
        expect(bad).toHaveLength(1);
        expect(bad[0]!.code).toBe('azeroth/prop-type');
    });

    it('reports a missing required prop with an interface signature', () =>
    {
        const source = `interface CardProps { title: string }
component Card(props: CardProps) { <h1>{props.title}</h1> }
component App { <Card /> }`;
        const diagnostics = typeCheckModuleTS(source);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]!.code).toBe('azeroth/prop-missing');
    });

    it('type-checks a generic component signature', () =>
    {
        const base = `interface BoxProps<T> { value: T; render: (v: T) => string }
component Box<T>(props: BoxProps<T>) { <p>{props.render(props.value)}</p> }
`;
        // render expects (v) => string; passing a number for value is fine, but a non-function render is not.
        const bad = typeCheckModuleTS(base + 'component App { <Box value={1} render={"nope"} /> }');
        expect(bad.length).toBeGreaterThanOrEqual(1);
        expect(bad.some((d) => d.code === 'azeroth/prop-type')).toBe(true);
    });
});

describe('typeCheckModuleTS - factory props keep contextual typing (TypeScript program)', () =>
{
    it('types ErrorBoundary fallback params from the prop signature (no implicit any)', () =>
    {
        const source = `import { ErrorBoundary } from 'azerothjs';
component App {
    <ErrorBoundary fallback={(error, reset) => <button onClick={() => reset()}>retry</button>}>
        <p>content</p>
    </ErrorBoundary>
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('accepts the function form of Show fallback unchanged', () =>
    {
        const source = `import { Show } from 'azerothjs';
component App {
    <Show when={true} fallback={() => <p>no</p>}>
        <b>yes</b>
    </Show>
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });
});

describe('typeCheckModuleTS - a project\'s own declarations', () =>
{
    // A custom element whose tag and event the project declares globally, in a file no module imports. azeroth-tsc
    // reads that file through tsconfig and reports nothing; this check sees only the module and its imports, so the
    // element reads as HTMLElement here, six members short (TypeScript's 2740), and must not fail the build.
    const dir = fileURLToPath(new URL('./.tmp-custom-element', import.meta.url));
    const SIX = 'a = 1; b = 2; c = 3; d = 4; e = 5; f = 6;';

    beforeAll(() =>
    {
        mkdirSync(join(dir, 'elements'), { recursive: true });
        writeFileSync(join(dir, 'elements', 'x-widget.ts'), `export class XWidget extends HTMLElement { ${ SIX } }\nexport class XChangeEvent extends Event { ${ SIX } }\n`);
        writeFileSync(join(dir, 'custom-elements.d.ts'), "import type { XWidget, XChangeEvent } from './elements/x-widget';\ndeclare global\n{\n    interface HTMLElementTagNameMap { 'x-widget': XWidget }\n    interface GlobalEventHandlersEventMap { 'xchange': XChangeEvent }\n}\n");
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it('fails no build over a custom element the project declares globally', () =>
    {
        const modules: [string, string][] = [
            ['Ref.azeroth', "import { XWidget } from './elements/x-widget';\ncomponent Ref {\n    let widget: XWidget | undefined;\n    <x-widget ref={ (el) => (widget = el) }></x-widget>\n}"],
            ['Prop.azeroth', "import type { XWidget } from './elements/x-widget';\ncomponent Panel(props: { widget: XWidget }) {\n    <p>x</p>\n}\ncomponent Prop {\n    const found = document.querySelector('x-widget')!;\n    <Panel widget={ found } />\n}"],
            ['Change.azeroth', "import type { XChangeEvent } from './elements/x-widget';\ncomponent Change {\n    let last: XChangeEvent | undefined;\n    <x-widget onXchange={ (e) => (last = e) }></x-widget>\n}"]
        ];
        for (const [name, source] of modules)
        {
            expect(typeCheckModuleTS(source, { fileName: join(dir, name) }), name).toEqual([]);
        }
    });
});

describe('createIncrementalChecker - disk dependency invalidation', () =>
{
    // Inside the compiler package so `azerothjs` resolves through the workspace, same as REPO_FILE; one folder per run,
    // so two runs never share it.
    let dir: string;

    beforeAll(() =>
    {
        dir = mkdtempSync(fileURLToPath(new URL('./.tmp-invalidate-', import.meta.url)));
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it('re-reads a plain .ts dependency after invalidate(); stays pinned without it', () =>
    {
        const depPath = join(dir, 'dep.ts');
        writeFileSync(depPath, 'export type T = string;\n');

        // A prop typed from the dependency: T=string makes `value="hello"` valid; T=number
        // makes it a real azeroth/prop-type mismatch - mapDiagnostics only surfaces errors
        // anchored to a JSX attribute, so the probe must be a prop, not a plain statement.
        const source = `import type { T } from './dep';

component Child(props: { value: T }) {
    <p>{ props.value }</p>
}

component View {
    <Child value="hello" />
}`;
        const file = join(dir, 'view.azeroth');
        const checker = createIncrementalChecker();
        expect(checker.check(file, source)).toHaveLength(0);

        // The dependency changes incompatibly ON DISK. The checker holds the session-long
        // snapshot, so without an invalidation notice it must still (wrongly, but by
        // design of the cache) report an edited module clean - the dev-server bug this API fixes.
        writeFileSync(depPath, 'export type T = number;\n');
        expect(checker.check(file, `${ source }\n`)).toHaveLength(0);

        checker.invalidate(depPath);
        const diagnostics = checker.check(file, source);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]!.code).toBe('azeroth/prop-type');
    });
});

describe('children are an accepted FALSE NEGATIVE (the documented soundness trade)', () =>
{
    // typecheck-ts.ts "KNOWN FALSE NEGATIVE": markup children reach a component through the
    // any-typed `...__children` spread, so a wrong-shaped child never errors - the price of
    // the checker's no-false-positive guarantee. This test PINS the trade: if children
    // checking is ever implemented, delete this test KNOWINGLY (and update the docs at
    // typecheck-ts.ts, project.ts childrenSpread, and the README soundness paragraph).
    it('a child that violates the declared children type is (deliberately) not reported', () =>
    {
        const source = `component Card(props: { children: (row: number) => string }) {
    <div>{props.children(1)}</div>
}
component App {
    <Card><p>static markup, not a render callback</p></Card>
}`;
        expect(typeCheckModuleTS(source)).toHaveLength(0);
    });

    it('while a WRONG PROP beside those children still errors (the sound half stays sound)', () =>
    {
        const source = `component Card(props: { title: string; children?: unknown }) {
    <div>{props.title}</div>
}
component App {
    <Card title={42}><p>hi</p></Card>
}`;
        const diagnostics = typeCheckModuleTS(source);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]!.code).toBe('azeroth/prop-type');
    });
});
