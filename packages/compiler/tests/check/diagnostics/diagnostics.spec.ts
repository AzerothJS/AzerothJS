// @vitest-environment node
//
// The checker's per-document diagnostics. A non-function `onClick={...}` projects to
// `(...) satisfies AzerothHandler<'onClick'>`, whose failure TypeScript reports on the generated
// `satisfies` keyword - pure scaffolding - so the pipeline anchors it back to the handler value.
// The other blocks pin declaration tails, markup after division, parameter scope, the content
// refusals and Show/Match narrowing.

import { describe, it, expect } from 'vitest';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { AzerothChecker } from '../../../src/check/checker.ts';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const tsconfig = path.join(fixtures, 'tsconfig.json');

/** Opens an in-memory `.azeroth` module in a fresh service and returns its diagnostics. */
function diagnose(name: string, source: string, nativeDiagnostics = false)
{
    const service = new AzerothChecker(fixtures, tsconfig, { nativeDiagnostics });
    const uri = pathToFileURL(path.join(fixtures, name)).href;
    service.didChange(uri, source);
    return service.getDiagnostics(uri);
}

describe('reactive declaration tails', () =>
{
    it('locates the dropped call and clears the error when the author inserts a semicolon', () =>
    {
        const service = new AzerothChecker(fixtures, tsconfig);
        const uri = pathToFileURL(path.join(fixtures, 'Inventory.azeroth')).href;
        const source = 'export default component Inventory() {\n    const mark = () => 1;\n    state open\n    mark();\n    <p>Inventory</p>\n}';
        service.didChange(uri, source);
        try
        {
            const finding = service.getDiagnostics(uri).find(d => d.code === 'azeroth/malformed-declaration');
            expect(finding?.range.start).toEqual({ line: 3, character: 4 });
            expect(finding?.message).toContain('mark');
            service.didChange(uri, source.replace('state open', 'state open;'));
            expect(service.getDiagnostics(uri).filter(d => d.severity === 1)).toEqual([]);
        }
        finally
        {
            service.didClose(uri);
        }
    });
});

describe('markup after division', () =>
{
    it('keeps linting the later tag', () =>
    {
        const service = new AzerothChecker(fixtures, tsconfig);
        const uri = pathToFileURL(path.join(fixtures, 'Measure.azeroth')).href;
        const prefix = 'function Measure(){return 12;} const half = <Measure/> / 2; const badge = ';
        service.didChange(uri, prefix + '<b>{half}</b>;');
        try
        {
            expect(service.getDiagnostics(uri).map(d => d.code)).toContain('azeroth/interpolation-spacing');
        }
        finally
        {
            service.didClose(uri);
        }
    });
});

describe('diagnostics: destructured parameter scope', () =>
{
    it.each([
        ['module props', 'const props = { value: "module" };', 'label = props.value', 'label?: string', ''],
        ['alias named props', '', 'owner: props, label = props.value', 'owner: { value: string }; label?: string', ''],
        ['body var', 'const counter = "module";', 'label = counter.length', 'label?: number', 'var counter = 2;'],
        ['body function', 'const get = () => "module";', 'label = get().length', 'label?: number', 'function get() { return 2; }']
    ])('checks a default against its %s binding', (_case, module, pattern, propsType, setup) =>
    {
        const source = `${ module }\nexport default component Sample({ ${ pattern } }: { ${ propsType } }) {
            ${ setup } <p>{ label }</p> }`;
        expect(diagnose('Sample.azeroth', source)).toEqual([]);
    });

    it('locates an invalid module property in the authored default and preserves readonly body aliases', () =>
    {
        const source = 'const props = { value: "module" };\n'
            + 'export default component Sample({ label = props.missing }: { label?: string }) {\n'
            + '    label = "changed"; <p>{ label }</p> }';
        const diagnostics = diagnose('Sample.azeroth', source);
        const field = diagnostics.find(d => d.code === 2339);
        expect(field?.message).toContain("'{ value: string; }'");
        expect(field?.range.start).toEqual({ line: 1, character: source.split('\n')[1]!.indexOf('missing') });
        expect(diagnostics.find(d => d.code === 2588)?.range.start).toEqual({ line: 2, character: 4 });
    });
});

describe('diagnostics: event handler type', () =>
{
    it('flags a non-function event handler, anchored to the handler value (not scaffolding)', () =>
    {
        const diagnostics = diagnose(
            'Bad.azeroth',
            'export default component Bad {\n    state n = 0;\n    <button onClick={n}>x</button>\n}\n'
        );
        const handler = diagnostics.find((d) => d.code === 1360);
        expect(handler, 'a non-function handler must surface').toBeDefined();
        expect(handler!.message).toContain('Event handler must be a function');
        // Anchored onto `n` in `onClick={n}` (the third line, 0-based 2), not generated code.
        expect(handler!.range.start.line).toBe(2);
    });

    it('leaves a valid function handler clean', () =>
    {
        const diagnostics = diagnose(
            'Good.azeroth',
            'export default component Good {\n    state n = 0;\n    <button onClick={() => { n = n + 1; }}>x</button>\n}\n'
        );
        expect(diagnostics.filter((d) => d.code === 1360)).toHaveLength(0);
    });
});

describe.each([['TypeScript 6', false], ['TypeScript 7.0', true]] as const)('diagnostics: a satisfies expression an author writes, on %s', (_engine, native) =>
{
    const PRE = 'interface Route { path: string }\ndeclare const port: { path: number };\n';

    it.each([
        ['a module initializer', 'export const home = port satisfies Route;\nexport component App { <p>x</p> }'],
        ['a component body', 'export component App { const home = port satisfies Route; <p>{ String(home) }</p> }'],
        ['an expression between tags', 'export component App { <p>{ String(port satisfies Route) }</p> }'],
        ['an attribute', 'export component App { <p title={ String(port satisfies Route) }>x</p> }'],
        ['a handler body', 'export component App { <button onClick={ () => { void (port satisfies Route); } }>x</button> }'],
        ['a with clause', 'export component App { state q = 1; selector is = q with { equals: () => !(port satisfies Route) }; <p>{ String(is) }</p> }']
    ])('is reported in %s as TypeScript words it, at the keyword', (_, code) =>
    {
        const source = `${ PRE }${ code }`;
        const found = diagnose('Own.azeroth', source, native).filter((d) => d.code === 1360);
        const line = source.split('\n').findIndex((text) => text.includes('port satisfies'));
        const character = source.split('\n')[line]!.indexOf('satisfies');
        expect(found.map((d) => d.range)).toEqual([{ start: { line, character }, end: { line, character: character + 'satisfies'.length } }]);
        // The TypeScript 7.0 adapter keeps a message's first line.
        const reasons = native ? '' : "\n  Types of property 'path' are incompatible.\n    Type 'number' is not assignable to type 'string'.";
        expect(found[0]!.message).toBe(`Type '{ path: number; }' does not satisfy the expected type 'Route'.${ reasons }`);
    });

    it.each([
        ['markup', 'const made = (() => <p>x</p>) satisfies HTMLElement;', "'() => HTMLElement' does not satisfy the expected type 'HTMLElement'"],
        ['a reactive block', 'const made = (() => { untrack { void 0; } return port; }) satisfies { path: number };', "'() => { path: number; }' does not satisfy the expected type '{ path: number; }'"]
    ])('is reported at a value TypeScript reports whole, one that was never called and holds %s', (_, declaration, message) =>
    {
        const source = `${ PRE }export component App { ${ declaration } <p>{ String(made) }</p> }`;
        const found = diagnose('Whole.azeroth', source, native).filter((d) => d.code === 1360);
        expect(found.map((d) => d.range.start)).toEqual([{ line: 2, character: source.split('\n')[2]!.indexOf('(() =>') }]);
        expect(found[0]!.message).toContain(message);
    });

    it('leaves the handler and ref contracts of a host element their labels, over the value', () =>
    {
        const source = 'export component App { <button ref={ 55 } onClick={ 77 }>x</button> }';
        const found = diagnose('Host.azeroth', source, native).filter((d) => d.code === 1360);
        expect(found.map((d) => [d.message.split(':')[0], source.slice(d.range.start.character, d.range.end.character).trim()]))
            .toEqual([['Element ref must be a callback or a createRef box', '55'], ['Event handler must be a function', '77']]);
    });
});

describe.each([['TypeScript 6', false], ['TypeScript 7.0', true]] as const)('diagnostics: a type error over an expression that holds markup, on %s', (_engine, native) =>
{
    it.each([
        ['a value of the wrong type', 'const f: () => string = () => (ok ? <p>x</p> : null);', 2322, '(ok ?'],
        ['a member of a value that may be null', 'const v = (ok ? <p>x</p> : null).textContent;', 2531, '(ok ?'],
        ['an assertion to a type it does not overlap', 'const v = (() => <p>x</p>) as Route;', 2352, '(() =>'],
        ['an argument', 'take(ok ? <p>x</p> : null);', 2345, 'ok ?'],
        ['a call no overload matches', 'const v = pick(() => { untrack { void 0; } });', 2769, '() => {']
    ])('is reported where it starts: %s', (_, statement, code, text) =>
    {
        const source = `interface Route { path: string }\ndeclare const ok: boolean;\ndeclare function take(value: string): void;\ndeclare function pick(value: string): void;\ndeclare function pick(value: number): void;\nexport component App { ${ statement } <p>x</p> }`;
        const found = diagnose('Over.azeroth', source, native).filter((d) => d.severity === 1);
        expect(found.map((d) => [d.code, d.range.start])).toEqual([[code, { line: 5, character: source.split('\n')[5]!.indexOf(text) }]]);
    });
});

describe('diagnostics: content the parser reads as text', () =>
{
    const source = [
        'export default component Texts {',
        '    state v = \'hi\';',
        '    <div>',
        '        <textarea><b>x</b></textarea>',
        '        <xmp>{ v }</xmp>',
        '        <textarea value={ v }>child</textarea>',
        '        <title bind:value={ v }>x</title>',
        '    </div>',
        '}',
        ''
    ].join('\n');

    /** The 0-based line and character where `text` first appears. */
    const at = (text: string): { line: number; character: number } =>
    {
        const offset = source.indexOf(text);
        const before = source.slice(0, offset);
        return { line: before.split('\n').length - 1, character: offset - before.lastIndexOf('\n') - 1 };
    };

    it('surfaces the four content-model refusals at the spans and with the messages the build reports', () =>
    {
        const diagnostics = diagnose('Texts.azeroth', source);
        const found = (code: string) => diagnostics.filter((d) => d.code === code);

        expect(found('azeroth/text-only-content').map((d) => d.range.start)).toEqual([at('<b>x</b>')]);
        expect(found('azeroth/text-only-content')[0]?.message).toMatch(/^<textarea> holds text only/);
        expect(found('azeroth/raw-text-content').map((d) => d.range.start)).toEqual([at('{ v }</xmp>')]);
        expect(found('azeroth/raw-text-content')[0]?.message).toMatch(/^The browser reads <xmp> content as raw text/);
        expect(found('azeroth/content-property-children').map((d) => d.range.start)).toEqual([at('value={ v }>child')]);
        expect(found('azeroth/content-property-children')[0]?.message).toMatch(/^'value' and children both set a <textarea>'s text/);
        expect(found('azeroth/title-value').map((d) => d.range.start)).toEqual([at('bind:value={ v }>x')]);
        expect(found('azeroth/title-value')[0]?.message).toMatch(/^'bind:value' does nothing on <title>/);
    });
});

describe('diagnostics: Show/Match narrowing', () =>
{
    const isNullish = (d: { message: string }): boolean => /possibly '?(null|undefined)/.test(d.message);

    it('surfaces a possibly-null access OUTSIDE a guard (control - proves the check is live)', () =>
    {
        const diagnostics = diagnose(
            'Unguarded.azeroth',
            'export default component Unguarded {\n    state user = null as ({ name: string } | null);\n    <p>{user.name}</p>\n}\n'
        );
        expect(diagnostics.some(isNullish), 'an unguarded nullable access must still error').toBe(true);
    });

    it('narrows a state guard inside <Show when> so the child needs no `!`', () =>
    {
        const diagnostics = diagnose(
            'ShowNarrow.azeroth',
            'export default component ShowNarrow {\n    state user = null as ({ name: string } | null);\n    <Show when={user}><p>{user.name}</p></Show>\n}\n'
        );
        expect(diagnostics.filter(isNullish)).toHaveLength(0);
    });

    it('narrows a state guard inside <Match when> the same way', () =>
    {
        const diagnostics = diagnose(
            'MatchNarrow.azeroth',
            'export default component MatchNarrow {\n    state user = null as ({ name: string } | null);\n    <Switch><Match when={user}><p>{user.name}</p></Match></Switch>\n}\n'
        );
        expect(diagnostics.filter(isNullish)).toHaveLength(0);
    });

    it('does not flag a function-typed when (the `when={thunk}` form) as an always-true condition', () =>
    {
        // `when` accepts `boolean | (() => boolean)`; the narrowing guard must not turn a thunk into a
        // TS2774 "this condition will always return true" false positive.
        const diagnostics = diagnose(
            'ThunkWhen.azeroth',
            'export default component ThunkWhen(props: { show: () => boolean }) {\n    <Show when={props.show}><p>hi</p></Show>\n}\n'
        );
        expect(diagnostics.filter((d) => d.code === 2774)).toHaveLength(0);
    });

    it('gives factory-prop function literals contextual parameter types (no implicit any)', () =>
    {
        // A function literal passed to a factory prop (ErrorBoundary's fallback) is the factory
        // itself; wrapped in the `() => (...)` value projection its params fell to implicit any
        // (TS7006) under a strict consumer tsconfig. The projection passes literals through.
        const diagnostics = diagnose(
            'Boundary.azeroth',
            "import { ErrorBoundary } from 'azerothjs';\n"
            + 'export default component Boundary {\n'
            + '    <ErrorBoundary fallback={(error, reset) => <button onClick={() => reset()}>retry</button>}>\n'
            + '        <p>content</p>\n'
            + '    </ErrorBoundary>\n'
            + '}\n'
        );
        expect(diagnostics.filter((d) => d.code === 7006)).toHaveLength(0);
    });
});
