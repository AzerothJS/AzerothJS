// @vitest-environment node
//
// The four FACTORY keywords - resource / stream / store / selector - are declaration sugar for the
// raw create* calls. Unlike state/derived/deferred (read plain, rewritten to a getter call) they return
// an object or a function read EXPLICITLY (user.data(), cart.items(), isActive(key)), so they lower to a
// plain `const NAME = createX(...)` in BOTH codegen and the projection (the projection emits the real
// call so TypeScript infers Resource<T> / Stream<T> / the store / the selector). A `with { source }`
// clause becomes the leading source getter for resource/stream; the rest are the trailing options.
import { describe, it, expect } from 'vitest';
import { generateVirtualCode } from '@azerothjs/compiler';
import { generateModule } from '../src/codegen.ts';

const code = (src: string): string => generateModule(`component A {\n${ src }\n<p>{ok}</p>\n}`).code;
const proj = (src: string): string => generateVirtualCode(`component A {\n${ src }\n<p>{ok}</p>\n}`).code;

describe('resource keyword', () =>
{
    it('source-driven: with { source } becomes the leading source getter', () =>
    {
        const out = code('state id = 1;\nresource user = (n: number) => fetchUser(n) with { source: id };');
        expect(out).toContain('createResource(() => (id()), (n: number) => fetchUser(n))');
        expect(out).toContain('createResource'); // auto-imported
    });

    it('finds the source in a clause whose values hold markup or a keyword', () =>
    {
        const out = code('state id = 1; resource r = load with { equals: (a, b) => { state seen: { readonly n: number } = { n: 1 }; return a === b; }, source: id };');
        expect(out).toContain('createResource(() => (id()), load, { equals: ');
        expect(code('state id = 1; resource r = load with { equals: () => toast(<b>Same</b>, { kind: 1 }), source: id };')).toContain('createResource(() => (id()), load, { equals: ');
        expect(code('state id = 1; resource r = load with { equals: pick(same, { of() { untrack { void id; } return true; } }), source: id };')).toContain('createResource(() => (id()), load, { equals: ');
    });

    it('finds the source however it is written, and leaves a computed name or a method among the options', () =>
    {
        const made = (clause: string): string | undefined => code(`state id = 1; state source = 2; resource r = load with ${ clause };`).match(/createResource\(.*?\);/)?.[0];
        expect(made('{ source }')).toBe('createResource(() => (source()), load);');
        expect(made('{ source, equals: same }')).toBe('createResource(() => (source()), load, { equals: same });');
        expect(made("{ 'source': id }")).toBe('createResource(() => (id()), load);');
        expect(made('{ s\\u006furce: id, name: \'r\' }')).toBe("createResource(() => (id()), load, { name: 'r' });");
        expect(made('{ [source]: id }')).toBe('createResource(load, { [source()]: id() });');
        expect(code('state id = 1; resource r = load with { source() { return id; } };')).toContain('createResource(load, { source() { return id(); } });');
        expect(code("state source = 1; stream s = load with { source, parse: 'text' };")).toContain("createStream(() => (source()), load, { parse: 'text' })");
    });

    it('refuses a clause with a syntax error, and keeps it whole in the checked text', () =>
    {
        // Calling the state in `{ id.page }` would give `{ id: id().page }`, which is valid.
        for (const clause of ['{ equals: same source: id }', '{ source: id; name: 1 }', '{ id.page }', '{ source as any }'])
        {
            const source = `state id = 1; const same = Object.is; resource r = load with ${ clause };`;
            expect(() => code(source), clause).toThrow('azeroth/syntax: Syntax error in the options of `resource`.');
            expect(proj(source), clause).toContain(`createResource(load, ${ clause })`);
        }
    });

    it('takes no source from a name with a mark, which is left for TypeScript to refuse', () =>
    {
        for (const property of ['source = id', 'source?', 'source!', 'async source', 'readonly source', 'source?: id', 'source!: id', 'async source: id'])
        {
            const source = `state id = 1; resource r = load with { ${ property } };`;
            expect(code(source), property).toContain(`createResource(load, { ${ property.replace(/\bid$/, 'id()') } })`);
            expect(proj(source), property).toContain(`createResource(load, { ${ property } })`);
        }
    });

    it('finds the source beside an import type with attributes', () =>
    {
        const equals = (type: string, body: string): string => code(`state id = 1; resource r = load with { equals: (a: ${ type }.T, b) => ${ body }, source: id };`);
        for (const type of ["import('./x', { with: { 'resolution-mode': 'import' } })", 'import( "./x" , { with: { "resolution-mode": "import" } })'])
        {
            expect(equals(type, 'a === b'), type).toContain('createResource(() => (id()), load, { equals: ');
            // The block is no TypeScript, so the clause is read with its braces emptied, all but the type's.
            expect(equals(type, '{ untrack { void id; } return a === b; }'), type).toContain('createResource(() => (id()), load, { equals: ');
        }
    });

    it('passes every option a resource takes', () =>
    {
        const out = code("state id = 1; resource r = load with { source: id, equals: same, initialValue: 1, initialError: null, name: 'r' };");
        expect(out).toContain("createResource(() => (id()), load, { equals: same, initialValue: 1, initialError: null, name: 'r' })");
    });

    it('standalone: no source argument', () =>
    {
        expect(code('resource config = () => fetchConfig();')).toContain('createResource(() => fetchConfig())');
    });

    it('projection types it as the real createResource call (so NAME.data() checks)', () =>
    {
        const out = proj('state id = 1;\nresource user = (n: number) => fetchUser(n) with { source: id };');
        // projection reads the source PLAIN (no getter-call rewrite) and declares the runtime helper
        expect(out).toContain('const user = createResource(() => (id), (n: number) => fetchUser(n))');
        expect(out).toContain("declare const createResource: typeof import('azerothjs').createResource;");
    });
});

describe('stream keyword', () =>
{
    it('splits source from the trailing stream options', () =>
    {
        const out = code('state id = 1;\nstream feed = (n: number) => open(n) with { source: id, parse: "json" };');
        expect(out).toContain('createStream(() => (id()), (n: number) => open(n), { parse: "json" })');
    });
});

describe('store keyword', () =>
{
    it('wraps a bare object literal in a factory', () =>
    {
        expect(code('store cart = { items: [] as number[] };')).toContain('createStore(() => ({ items: [] as number[] }))');
    });

    it('passes an arrow factory through unchanged', () =>
    {
        expect(code('store cart = () => ({ items: [] as number[] });')).toContain('createStore(() => ({ items: [] as number[] }))');
    });
});

describe('selector keyword', () =>
{
    it('the value is the source; the with-clause is the options', () =>
    {
        const out = code('state sel = 0;\nselector isActive = sel with { equals: Object.is };');
        expect(out).toContain('createSelector(() => (sel()), { equals: Object.is })');
    });
});

describe('factory keywords are not reactive sources', () =>
{
    it('a read of a factory name is NOT rewritten to a getter call', () =>
    {
        // `user` is a resource; reading `user.data()` must stay `user.data()`, never `user().data()`.
        const out = code('resource user = () => fetchUser();\nderived label = user.loading() ? "..." : "ok";');
        expect(out).toContain('user.loading()');
        expect(out).not.toContain('user().loading()');
    });
});
