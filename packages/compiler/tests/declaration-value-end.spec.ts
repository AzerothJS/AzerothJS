// @vitest-environment node
//
// Where a declaration's value ends in the text the type checks read. TypeScript cannot read markup, nor a framework
// declaration in a function, so a quote, a comma, a brace or a block there must not end the value: the checks would run
// on a part of it, or refuse a component that builds.
import { describe, it, expect, afterAll, vi } from 'vitest';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { azeroth, createIncrementalChecker, diagnoseModule, generateVirtualCode } from '@azerothjs/compiler';
import { ScriptKind } from 'typescript7/ast';
import { AzerothChecker } from '../src/check/checker.ts';
import { generateModule } from '../src/codegen.ts';
import { hasParseError, parseSource } from '../src/ts-parser.ts';

const VALUES: Record<string, string> = {
    'a comma in its text': '<b>Hello, world</b>',
    'a comma in an attribute': '<b title="a, b">x</b>',
    'an apostrophe in its text': "(<b>it's</b>)",
    'a brace in its text': '(<b>}</b>)',
    'a parenthesis in its text': '(<b>a) b</b>)',
    'a semicolon in its text': '(<b>a; b</b>)',
    'a brace in an attribute': '(<b title="}">x</b>)',
    'a handler with a block': '(<b onClick={ () => { go(); } }>x</b>)',
    'a block in a hole': '(<b>{ (() => { return 1; })() }</b>)',
    'a comma in one of two choices': '(ok ? <b>a, b</b> : <i>c</i>)',
    'a declaration with options in a function': "() => { derived twice = ok with { name: 'twice, }' }; return twice; }",
    'an effect in a function': '() => { effect (ok) { go(); } }'
};

const DECLARATIONS: Record<string, (value: string) => string> = {
    'a state': (value) => `state v = { view: ${ value }, last: 7 };`,
    'a typed state': (value) => `state v: Shape = { view: ${ value }, last: 7 };`,
    'a typed state with options': (value) => `state v: Shape = { view: ${ value }, last: 7 } with { name: 'v' };`,
    'a typed state of a call': (value) => `state v: unknown = pick(${ value.startsWith('<') ? `(${ value })` : value }, 'last: 7');`,
    'a typed state in a function': (value) => `function open() { state v: Shape = { view: ${ value }, last: 7 }; return v; }`,
    'a derived': (value) => `derived v = { view: ${ value }, last: 7 };`,
    'a deferred': (value) => `deferred v = { view: ${ value }, last: 7 };`,
    'a store': (value) => `store v = { view: ${ value }, last: 7 };`,
    'a form': (value) => `form v = { view: ${ value }, last: 7 };`,
    'a form array': (value) => `form v[] = { view: ${ value }, last: 7 };`,
    'a resource with a source': (value) => `resource v = async () => ({ view: ${ value }, last: 7 }) with { source: ok };`,
    'a stream': (value) => `stream v = () => load({ view: ${ value }, last: 7 });`,
    'a selector': (value) => `selector v = pick({ view: ${ value }, last: 7 });`
};

const app = (declaration: string, markup = '<p>x</p>'): string => `interface Shape { view: unknown; last: number }
component Child(props: { label: string }) { <p>{ props.label }</p> }
export component App({ ok, go }: { ok: boolean; go: () => void })
{
    ${ declaration }
    ${ markup }
}
`;

describe.each(Object.entries(DECLARATIONS))('the value of %s', (_kind, declare) =>
{
    it.each(Object.entries(VALUES))('is whole with %s', (_what, value) =>
    {
        const source = app(declare(value));
        expect(diagnoseModule(source).filter(({ severity }) => severity === 'error')).toEqual([]);
        // The compiled module and the checked one hold the member after the markup, and both read as TypeScript.
        for (const text of [generateModule(source, 'App.azeroth').code, generateVirtualCode(source).code])
        {
            expect(text).toContain('last: 7');
            expect(hasParseError(parseSource(text, ScriptKind.TS)), text).toBe(false);
        }
    });
});

describe('a component whose declaration holds such markup', () =>
{
    const checker = createIncrementalChecker();
    afterAll(() => checker.dispose());

    const box = "state box: Shape = { view: (<b onClick={ () => { go(); } }>it's, x</b>), last: 7 };";

    it('passes the build\'s check, which still finds a wrong prop in it', () =>
    {
        expect(checker.check('/value-end/App.azeroth', app(box, '<Child label={ String(box.last) } />'))).toEqual([]);
        expect(checker.check('/value-end/App.azeroth', app(box, '<Child label={ box.last } />')).map(({ code, message }) => [code, message])).toEqual([
            ['azeroth/prop-type', "Component prop type mismatch: Type 'number' is not assignable to type 'string'."]
        ]);
    });

    it('passes the dev server and the build', async () =>
    {
        for (const command of ['serve', 'build'] as const)
        {
            const plugin = azeroth() as unknown as Record<'configResolved' | 'transform' | 'buildEnd', (this: unknown, ...args: unknown[]) => unknown>;
            const context = { warn: vi.fn(), error: (message: unknown): never => { throw new Error(String(message)); } };
            plugin.configResolved.call(context, { command, root: '/value-end' });
            await expect(plugin.transform.call(context, app(box), '/value-end/App.azeroth')).resolves.toBeTruthy();
            await plugin.buildEnd.call(context);
            expect(context.warn).not.toHaveBeenCalled();
        }
    });

    it('is checked by azeroth check to its last member', () =>
    {
        const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check/diagnostics/fixtures');
        const service = new AzerothChecker(fixtures, fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)));
        const uri = pathToFileURL(path.join(fixtures, 'ValueEnd.azeroth')).href;
        const errors = (last: string): unknown[] =>
        {
            const source = app(`state v: Shape = { view: (<b>it's, x</b>), last: ${ last } };`, '<p onClick={ go }>{ ok && v.last }</p>');
            service.didChange(uri, source);
            return service.getDiagnostics(uri).filter(({ code }) => code !== 6133).map(({ code, range }) => [code, source.split('\n')[range.start.line]!.slice(range.start.character, range.end.character)]);
        };
        expect(errors('7')).toEqual([]);
        expect(errors("'x'")).toEqual([[2322, 'last']]);
    });
});
