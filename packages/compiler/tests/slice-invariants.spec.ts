// @vitest-environment node
//
// The compiler's code slices must read an odd character exactly as a twin of the same kind that every TypeScript
// version classifies alike: the Ogham letter U+1685 as the Ogham letter U+1681, the Ogham space U+1680 and the other
// spaces TypeScript reads as trivia as U+2000, a surrogate as a private-use character. Each row compiles both and maps
// the twin back. The pinned rows hold what has no twin: dotted heritage names, JSDoc tails, comments before JSDoc
// types and malformed declaration values.
import { describe, it, expect } from 'vitest';
import { generateModule } from '../src/codegen.ts';
import { generateVirtualCode } from '../src/project.ts';
import { diagnoseModule, diagnoseUnusedImports } from '../src/diagnostics.ts';

const ch = (...codes: number[]): string => String.fromCharCode(...codes);
const OGHAM_LETTER = ch(0x1685);
const LETTER_TWIN = ch(0x1681);
const SPACE_TWIN = ch(0x2000);
const PRIVATE_USE = ch(0xE001);

interface Outcome
{
    gen: string;
    virt: string;
    diag: string;
}

const attempt = (run: () => string): string =>
{
    try
    {
        return run();
    }
    catch (error)
    {
        return `throws ${ (error as Error).message }`;
    }
};

const outcome = (source: string): Outcome => ({
    gen: attempt(() => generateModule(source, 'c.azeroth').code),
    virt: attempt(() => generateVirtualCode(source).code),
    diag: attempt(() => JSON.stringify(diagnoseModule(source).map((d) => [d.code, d.start, d.end])))
});

/** The odd text's outcome equals the twin's with the twin mapped back; both are one code unit per character. */
const expectTwin = (make: (c: string) => string, odd: string, twin: string): void =>
{
    const back = (text: string): string => text.split(twin).join(odd);
    const twinOutcome = outcome(make(twin));
    expect(outcome(make(odd))).toEqual({ gen: back(twinOutcome.gen), virt: back(twinOutcome.virt), diag: twinOutcome.diag });
};

const LETTER_SHAPES: [string, (p: string) => string][] = [
    ['a state initializer', (p) => `const ${ p }foo = (): number => 1;\nexport component C()\n{\n    state x = ${ p }foo();\n    <p>{ x }</p>\n}\n`],
    ['a derived initializer', (p) => `const ${ p }foo = (): number => 1;\nexport component C()\n{\n    state count = 0;\n    derived d = ${ p }foo() + count;\n    <p>{ d }</p>\n}\n`],
    ['a state type annotation', (p) => `type ${ p }T = number;\nexport component C()\n{\n    state x: ${ p }T = 0;\n    <p>{ x }</p>\n}\n`],
    ['a derived type annotation', (p) => `type ${ p }T = number;\nexport component C()\n{\n    state n = 1;\n    derived d: ${ p }T = n;\n    <p>{ d }</p>\n}\n`],
    ['an effect dependency', (p) => `const ${ p }obj = { v: 1 };\nexport component C()\n{\n    state count = 0;\n    effect (${ p }obj.v, count) { console.log(count); }\n    <p>{ count }</p>\n}\n`],
    ['a watch dependency', (p) => `const ${ p }obj = { v: 1 };\nexport component C()\n{\n    state count = 0;\n    watch (${ p }obj.v, count) { console.log(count); }\n    <p>{ count }</p>\n}\n`],
    ['the last effect dependency', (p) => `const obj${ p } = 1;\nexport component C()\n{\n    state count = 0;\n    effect (count, obj${ p }) { console.log(count); }\n    <p>{ count }</p>\n}\n`],
    ['the last watch dependency', (p) => `const obj${ p } = 1;\nexport component C()\n{\n    state count = 0;\n    watch (count, obj${ p }) { console.log(count); }\n    <p>{ count }</p>\n}\n`],
    ['a prop default', (p) => `const ${ p }def = 1;\nexport component P({ a = ${ p }def }: { a?: number })\n{\n    <p>{ a }</p>\n}\n`],
    ['a resource value', (p) => `const ${ p }load = async (n: number): Promise<number> => n;\nexport component C()\n{\n    state id = 1;\n    resource r = ${ p }load(id) with { source: () => id };\n    <p>{ String(r.data()) }</p>\n}\n`],
    ['a deferred initializer', (p) => `const ${ p }slow = (n: number): number => n;\nexport component C()\n{\n    state count = 0;\n    deferred d = ${ p }slow(count);\n    <p>{ d }</p>\n}\n`],
    ['a store initializer', (p) => `const ${ p }init = { a: 1 };\nexport component C()\n{\n    store s = ${ p }init;\n    <p>{ s.a }</p>\n}\n`],
    ['a selector initializer', (p) => `const ${ p }pick = (n: number): number => n;\nexport component C()\n{\n    state n = 1;\n    selector active = ${ p }pick(n);\n    <p>{ String(active(1)) }</p>\n}\n`],
    ['a stream initializer', (p) => `const ${ p }open = (): EventSource => new EventSource('/t');\nexport component C()\n{\n    stream ticks = ${ p }open();\n    <p>{ String(ticks.data()) }</p>\n}\n`],
    ['a form initializer', (p) => `const ${ p }blank = { email: '' };\nexport component C()\n{\n    form login = ${ p }blank;\n    <p>{ login.values().email }</p>\n}\n`]
];

const SPACE_SHAPES: [string, (s: string) => string][] = [
    ['a statement in the component body', (s) => `export component C()\n{\n    ${ s }state x = 1;\n    <p>{ x }</p>\n}\n`],
    ['a keyword in an effect body', (s) => `export component C()\n{\n    state count = 0;\n    effect {${ s }state as + 1; }\n    <p>{ count }</p>\n}\n`],
    ['a const statement in an effect body', (s) => `export component C()\n{\n    state count = 0;\n    effect {${ s }const x = count; }\n    <p>{ count }</p>\n}\n`],
    ['a self-write target', (s) => `export component C()\n{\n    state count = 0;\n    effect {${ s }count = count + 1; }\n    <p>{ count }</p>\n}\n`],
    ['the name after state', (s) => `export component C()\n{\n    state${ s }x = 0;\n    <p>{ x }</p>\n}\n`],
    ['the name after derived', (s) => `export component C()\n{\n    state count = 0;\n    derived${ s }d = count * 2;\n    <p>{ d }</p>\n}\n`],
    ['an initializer', (s) => `const foo = (): number => 1;\nexport component C()\n{\n    state x =${ s }foo();\n    <p>{ x }</p>\n}\n`],
    ['a prop default', (s) => `const def = 1;\nexport component P({ a =${ s }def }: { a?: number })\n{\n    <p>{ a }</p>\n}\n`],
    ['a type annotation', (s) => `type T = number;\nexport component C()\n{\n    state x:${ s }T = 0;\n    <p>{ x }</p>\n}\n`],
    ['an effect dependency', (s) => `const obj = { v: 1 };\nexport component C()\n{\n    state count = 0;\n    effect (${ s }obj.v, count) { console.log(count); }\n    <p>{ count }</p>\n}\n`],
    ['the end of an effect dependency', (s) => `const obj = 1;\nexport component C()\n{\n    state count = 0;\n    effect (count${ s }, obj) { console.log(count); }\n    <p>{ count }</p>\n}\n`]
];

// TypeScript 6 reads these as trivia, as it reads U+2000.
const SPACES: [string, number][] = [
    ['TAB', 0x09], ['VT', 0x0B], ['FF', 0x0C], ['NBSP', 0xA0], ['NEL', 0x85], ['OGHAM SPACE', 0x1680], ['ZWSP', 0x200B],
    ['NNBSP', 0x202F], ['MMSP', 0x205F], ['IDEOGRAPHIC SPACE', 0x3000], ['BOM', 0xFEFF], ['LS', 0x2028], ['PS', 0x2029]
];

// NEL and ZWSP are trivia to TypeScript only, not to ECMAScript or to the compiler's own statement scanner, which reads
// these positions before any slice does.
const SCANNER_POSITIONS: ReadonlySet<string> = new Set(['a statement in the component body', 'the name after state', 'the name after derived']);
const TYPESCRIPT_ONLY_SPACES: ReadonlySet<number> = new Set([0x85, 0x200B]);

const SURROGATE_SHAPES: [string, (s: string) => string][] = [
    ['a prop default', (s) => `export component P({ a = 'x${ s }' }: { a?: string })\n{\n    <p>{ a }</p>\n}\n`],
    ['a prop alias', (s) => `export component P({ a = 'x', b = a + '${ s }' }: { a?: string; b?: string })\n{\n    <p>{ b }</p>\n}\n`],
    ['a template prop default', (s) => `export component P({ a = \`x${ s }\` }: { a?: string })\n{\n    <p>{ a }</p>\n}\n`],
    ['a state type annotation', (s) => `export component C()\n{\n    state x: 'a${ s }' | 'b' = 'b';\n    <p>{ x }</p>\n}\n`],
    ['a state initializer', (s) => `export component C()\n{\n    state x = 'a${ s }'.length;\n    <p>{ x }</p>\n}\n`],
    ['a markup hole', (s) => `export component C()\n{\n    state x = 1;\n    <p>{ x + '${ s }' }</p>\n}\n`]
];

describe('an identifier that starts with U+1685 compiles as one that starts with U+1681', () =>
{
    it.each(LETTER_SHAPES)('in %s', (_shape, make) =>
    {
        expectTwin(make, OGHAM_LETTER, LETTER_TWIN);
    });
});

describe('every space TypeScript reads as trivia compiles as U+2000', () =>
{
    for (const [name, code] of SPACES)
    {
        const shapes = SPACE_SHAPES.filter(([shape]) => !(TYPESCRIPT_ONLY_SPACES.has(code) && SCANNER_POSITIONS.has(shape)));
        it.each(shapes)(`${ name } before %s`, (_shape, make) =>
        {
            expectTwin(make, ch(code), SPACE_TWIN);
        });
    }
});

describe('a surrogate compiles as a private-use character', () =>
{
    it.each(SURROGATE_SHAPES)('a lone high surrogate in %s', (_shape, make) =>
    {
        expectTwin(make, ch(0xD800), PRIVATE_USE);
    });

    it.each(SURROGATE_SHAPES)('a lone low surrogate in %s', (_shape, make) =>
    {
        expectTwin(make, ch(0xDC00), PRIVATE_USE);
    });

    it.each(SURROGATE_SHAPES)('a surrogate pair in %s', (_shape, make) =>
    {
        expectTwin(make, ch(0xD83D, 0xDE00), ch(0xE001, 0xE002));
    });
});

describe('dotted heritage names', () =>
{
    const unused = (source: string): string[] => diagnoseUnusedImports(source, generateModule(source, 'c.azeroth').code).map((d) => d.code);
    const heritage = (clause: string): string => `import { B } from './x.ts';\nimport * as a from './y.ts';\n${ clause }\n`
        + 'export component C()\n{\n    <p>x</p>\n}\n';

    it('do not use an import named like their last part', () =>
    {
        expect(unused(heritage('class X implements a.B {}\nexport const x = new X();'))).toEqual(['azeroth/unused-import']);
        expect(unused(heritage('interface I extends a.B {}\nexport const i = {} as I;'))).toEqual(['azeroth/unused-import']);
    });

    it('still use their first part', () =>
    {
        expect(unused("import * as a from './y.ts';\nclass X implements a.B {}\nexport const x = new X();\nexport component C()\n{\n    <p>x</p>\n}\n")).toEqual([]);
    });

    // TypeScript 7 parses a heritage name as a type (a QualifiedName), which reads nothing at run time; TypeScript 6
    // parsed it as an expression and so reported a collision for erased syntax.
    it('read a row name in a class expression, but not in its erased implements clause', () =>
    {
        const rows = (hole: string): number => diagnoseModule('export default component C() { form a[] = { x: "1" }; form b[] = { y: "2" };'
            + ` <div><For each={a.rows()} key={(row) => row.key} let={ row }><i>{${ hole }}</i></For>`
            + '<For each={b.rows()} key={(row) => row.key} let={ row }><b>{row.y}</b></For></div> }').filter((d) => d.code === 'azeroth/row-name-collision').length;
        expect(rows('row.x')).toBe(1);
        expect(rows(' (class extends row.x {}, 1) ')).toBe(1);
        expect(rows(' (class implements row.x {}, 1) ')).toBe(0);
    });
});

describe('JSDoc types in a declaration tail', () =>
{
    const findings = (body: string): string[] =>
    {
        const source = `export component C()\n{\n    ${ body }\n    <p>x</p>\n}\n`;
        return diagnoseModule(source).map((d) => `${ d.code } ${ source.slice(d.start, d.end) }`);
    };

    describe.each(['as', 'satisfies'])('after %s', (name) =>
    {
        it.each([' ?Ready', ' !Ready', ' ?Ready + 1', ' !Ready + 1'])('a prefix type %j is a malformed tail', (tail) =>
        {
            expect(findings(`state ${ name }${ tail };`)).toEqual([`azeroth/malformed-declaration ${ tail.trim() }`]);
        });

        it.each([' Ready?', ' Ready!', ' Ready? + 1', ' Ready! + 1', ' Ready?\nmark()', ' Ready!\nmark()'])('a postfix type %j is not', (tail) =>
        {
            expect(findings(`state ${ name }${ tail };`)).toEqual([]);
        });
    });

    it('starts a JSDoc type at a comment before it, and an ordinary type after the comment', () =>
    {
        const projected = (body: string): string =>
        {
            const code = generateVirtualCode(`export component C()\n{\n    ${ body }\n    <p>x</p>\n}\n`).code;
            return code.slice(code.indexOf('let x'), code.indexOf(';', code.indexOf('let x')) + 1);
        };
        expect(projected('state x: /*c*/ ?number = 1;')).toBe('let x: /*c*/ ?number = (1 as /*c*/ ?number);');
        expect(projected('state x: /*c*/ number! = 1;')).toBe('let x: /*c*/ number! = (1 as /*c*/ number!);');
        expect(projected('state x: /*c*/ number = 1;')).toBe('let x: /*c*/ number = (1 as number);');
    });
});

// None of these is valid TypeScript, and TypeScript 7 reads each differently from TypeScript 6.
describe('malformed declarations TypeScript 7 reads differently', () =>
{
    const source = (line: string): string => `export component C()\n{\n    state count = 0;\n    ${ line }\n    <p>{ count }</p>\n}\n`;
    const codes = (line: string): string[] => diagnoseModule(source(line)).map((d) => d.code);
    const compiled = (line: string): string => attempt(() => generateModule(source(line), 'c.azeroth').code);

    // TypeScript 6 read JSDoc types here, and @@ as two decorators: generateModule crashed with a TypeError on the cast
    // and the effect, dropped the derived's type, and emitted the others for the bundler to reject.
    it.each([
        'state as function(string): number;',
        'effect { state x: function(string): number = 1; }',
        'state f: function(string): number = null;',
        'derived g: function(): void = () => count;',
        'state x: ?() => void = null;',
        'state x = @@dec class {};'
    ])('%j is a malformed declaration', (line) =>
    {
        expect(codes(line)).toEqual(['azeroth/malformed-declaration']);
        expect(compiled(line)).toMatch(/^throws azeroth\/malformed-declaration: /);
    });

    // TypeScript 6 ended this value before the arrow and reported the rest as dropped. TypeScript 7 parses it to its end,
    // so the output keeps it and the bundler rejects it, as it rejects `state x = 1 +;`.
    it('a decorator in a declaration value reaches the output', () =>
    {
        expect(codes('state x = @ () => 1;')).toEqual([]);
        expect(compiled('state x = @ () => 1;')).toContain('createSignal(@ () => 1)');
    });
});

// TypeScript 6 parsed a source-phase import as a malformed import-equals declaration; TypeScript 7 parses the import.
describe('a source-phase import', () =>
{
    it('is an import: binding to it is reported, as binding to any import is', () =>
    {
        const source = "import source wasm from './x.wasm';\nexport component C()\n{\n    <input bind:value={wasm} />\n}\n";
        expect(diagnoseModule(source).map((d) => d.code)).toEqual(['azeroth/bind-target-not-reactive']);
    });

    it('shadows a builtin of the same name, as any import does', () =>
    {
        const source = "import source Show from './show.wasm';\nexport component C()\n{\n    state on = true;\n    <Show when={on}><p>x</p></Show>\n}\n";
        const header = generateModule(source, 'c.azeroth').code.split('\n')[0] as string;
        expect(header).toContain("from 'azerothjs/internal'");
        expect(header).not.toContain('Show');
    });
});

// The code walker parses a region whose first token is a numeral the server could not carry before the facade
// respelled it.
describe('a numeral at the start of a region the walker parses', () =>
{
    it.each([
        ['a markup hole', "export component C(props: { s: string })\n{\n    <p>{ 1e6 > /x/.test(props.s) ? 'a' : 'b' }</p>\n}\n", "1e6 > /x/.test(props.s) ? 'a' : 'b'"],
        ['a statement', 'export component C(props: { s: string })\n{\n    1e6 > /x/.test(props.s);\n    <p>x</p>\n}\n', '1e6 > /x/.test(props.s);'],
        ['a statement, with 16 digits that round up', 'export component C(props: { s: string })\n{\n    9999999999999999 > /x/.test(props.s);\n    <p>x</p>\n}\n', '9999999999999999 > /x/.test(props.s);'],
        ['a markup hole, with a point before the exponent', "export component C(props: { s: string })\n{\n    <p>{ 1.e6 > /x/.test(props.s) ? 'a' : 'b' }</p>\n}\n", "1.e6 > /x/.test(props.s) ? 'a' : 'b'"]
    ])('compiles in %s', (_shape, source, kept) =>
    {
        expect(diagnoseModule(source)).toEqual([]);
        expect(generateModule(source, 'c.azeroth').code).toContain(kept);
    });
});

describe('a declaration keyword', () =>
{
    const codes = (body: string): string[] => diagnoseModule(`export component C()\n{\n    state count = 0;\n    ${ body }\n    <p>{ count }</p>\n}\n`).map((d) => d.code);

    it('declares only as the first token of a statement', () =>
    {
        expect(codes('effect { state as + 1; }')).toEqual(['azeroth/malformed-declaration', 'azeroth/inert-effect']);
        expect(codes('effect { (state as + 1); }')).toEqual(['azeroth/inert-effect']);
    });
});

describe('malformed declaration values', () =>
{
    const codes = (body: string): string[] => diagnoseModule(`export component C()\n{\n    ${ body }\n    <p>x</p>\n}\n`).map((d) => d.code);

    it.each([
        ['state x = 1 + 2;', []],
        ['state x = (1;', ['azeroth/unterminated-declaration']],
        ['derived d = x ? ;', ['azeroth/constant-derived']],
        ['state x = 1 +;', []],
        ['state x: ;', ['azeroth/malformed-declaration']],
        ['state x: number;', []],
        ['state x;', []]
    ])('%j reports %j', (body, expected) =>
    {
        expect(codes(body)).toEqual(expected);
    });
});

// A string literal's value reaches the output where the compiler folds a constant or quotes a key in a message, and
// decides which keys are equal; these rows compare the messages too.
const LITERAL_SHAPES: [string, (s: string) => string][] = [
    ['a markup text literal', (s) => `export component C()\n{\n    <p>{ 'a${ s }b' }</p>\n}\n`],
    ['an attribute literal', (s) => `export component C()\n{\n    <p title={ 't${ s }' }>x</p>\n}\n`],
    ['a folded concatenation', (s) => `export component C()\n{\n    <p class={ 'x' + '${ s }' }>{ 'a' + '${ s }' }</p>\n}\n`],
    ['a markup template literal', (s) => `export component C()\n{\n    <p>{ \`t${ s }\` }</p>\n}\n`],
    ['a form field bound by a bracket key', (s) => `export component C()\n{\n    form f = { a: '' };\n    <input bind:value={ f['a${ s }'] } />\n}\n`],
    ['a row field read by a bracket key', (s) => `export default component C()\n{\n    form rows[] = { 'a${ s }': '0' };\n    <For each={ rows.rows() } key={ (row) => row.key } let={ row }><p>{ row['a${ s }'] }</p></For>\n}\n`]
];

// Plain text: JSON would escape a lone surrogate and not the twin.
const messages = (source: string): string => attempt(() => diagnoseModule(source).map((d) => `${ d.code } ${ d.start } ${ d.end } ${ d.message }`).join('\n'));

/** As expectTwin, with each twin character mapped back to its own odd character, messages included. */
const expectLiteralTwin = (source: (...chars: string[]) => string, odd: string[], twin: string[]): void =>
{
    const back = (text: string): string => twin.reduce((out, t, i) => out.split(t).join(odd[i] as string), text);
    const twinSource = source(...twin);
    const oddSource = source(...odd);
    expect({ ...outcome(oddSource), messages: messages(oddSource) }).toEqual({
        gen: back(outcome(twinSource).gen),
        virt: back(outcome(twinSource).virt),
        diag: outcome(twinSource).diag,
        messages: back(messages(twinSource))
    });
};

describe('a lone surrogate in a string literal keeps its value', () =>
{
    it.each(LITERAL_SHAPES)('a lone high surrogate in %s', (_shape, make) =>
    {
        expectLiteralTwin(make, [ch(0xD800)], [PRIVATE_USE]);
    });

    it.each(LITERAL_SHAPES)('a lone low surrogate in %s', (_shape, make) =>
    {
        expectLiteralTwin(make, [ch(0xDFFF)], [PRIVATE_USE]);
    });

    it('keeps two different lone surrogates apart', () =>
    {
        const source = (first: string, second: string): string => `export default component C()\n{\n    form rows[] = { 'a${ first }': '0' };\n    <div title={ 'b${ first }c${ second }' }>`
            + `<For each={ rows.rows() } key={ (row) => row.key } let={ row }><p>{ row['a${ second }'] }</p></For></div>\n}\n`;
        expectLiteralTwin(source, [ch(0xD800), ch(0xDC00)], [ch(0xE001), ch(0xE002)]);
    });

    it('keeps a private-use character that the text holds beside a lone surrogate', () =>
    {
        const source = (s: string): string => `export component C()\n{\n    <p title={ '${ ch(0xE000) }${ s }' }>{ '\\uE000${ s }' }</p>\n}\n`;
        expectLiteralTwin(source, [ch(0xD800)], [PRIVATE_USE]);
    });
});
