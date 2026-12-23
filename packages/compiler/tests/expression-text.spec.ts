// @vitest-environment node
//
// Whether the text between the braces of markup is one expression. TypeScript's tree says so, V8 agrees, and a module whose
// expressions the analysis has read asks for nothing more.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readExpressions } from '../src/analyze.ts';
import { diagnoseModule } from '../src/diagnostics.ts';
import { generateModule } from '../src/codegen.ts';
import { misreading } from '../src/expression-text.ts';
import { skipBalanced } from '../src/scanner.ts';

/** The texts TypeScript is asked for: by the rule, and by everything else. */
const asked = vi.hoisted(() =>
{
    const texts = { rule: new Set<string>(), others: new Set<string>() };
    let by: keyof typeof texts = 'others';
    return {
        ...texts,
        add: (text: string): void => void texts[by].add(text),
        inRule: <A extends unknown[], R>(run: (...args: A) => R) => (...args: A): R =>
        {
            by = 'rule';
            try
            {
                return run(...args);
            }
            finally
            {
                by = 'others';
            }
        }
    };
});

vi.mock('../src/ts-parser.ts', async (importOriginal) =>
{
    const real = await importOriginal<typeof import('../src/ts-parser.ts')>();
    return {
        ...real,
        parseSource: (...args: Parameters<typeof real.parseSource>): ReturnType<typeof real.parseSource> =>
        {
            asked.add(args[0]);
            return real.parseSource(...args);
        }
    };
});

vi.mock('../src/analyze.ts', async (importOriginal) =>
{
    const real = await importOriginal<typeof import('../src/analyze.ts')>();
    return { ...real, readExpressions: asked.inRule(real.readExpressions) };
});

vi.mock('../src/expression-text.ts', async (importOriginal) =>
{
    const real = await importOriginal<typeof import('../src/expression-text.ts')>();
    return { ...real, misreading: asked.inRule(real.misreading) };
});

beforeEach(() =>
{
    asked.rule.clear();
    asked.others.clear();
});

describe('the text of an expression', () =>
{
    const parses = (code: string): boolean =>
    {
        try
        {
            new Function(`'use strict'; ${ code }`);
            return true;
        }
        catch
        {
            return false;
        }
    };
    // In parentheses, and as the middle of a condition, where neither a comma list nor text that closes the parentheses may stand.
    const isOne = (text: string, held = false): boolean => [`void (${ text }\n);`, `void (0 ? ${ text }\n : 0);`].every((code) => parses(held ? `async function* f() { ${ code } }` : code));
    const isRead = (text: string, held = false): boolean => readExpressions(text, [{ start: 0, end: text.length, namespace: undefined }], held).has(0);

    /** The texts of up to three tokens that braces can hold: they have to end after the text. TypeScript's parser does not read into a pattern. */
    const shortTexts = (three: string[], two: string[]): string[] => [...two, ...two.flatMap((a) => two.map((b) => `${ a } ${ b }`)), ...three.flatMap((a) => three.flatMap((b) => three.map((c) => `${ a } ${ b } ${ c }`)))]
        .filter((text) => skipBalanced(`{ ${ text }\n}`, 0) === text.length + 4 && !/^\/ [()] \//.test(text));

    it('is one expression where V8 reads it as one, for every short text', () =>
    {
        const THREE = ['k', '(', ')', '{', '}', ',', ';', '=>', '/', '//', 'function () { }'];
        const holes = shortTexts(THREE, [...THREE, '[', ']', '.', '...', '+', ':', '?', '"', 'typeof']);
        expect(holes.length).toBeGreaterThan(1000);
        expect(holes.filter((text) => isOne(text)).length).toBeGreaterThan(50);
        expect(holes.filter((text) => isRead(`${ text }\n`) !== isOne(text))).toEqual([]);
        expect(holes.filter((text) => (misreading(`${ text }\n`, false) === null) !== isOne(text))).toEqual([]);
    }, 60_000);

    it('is one expression where V8 reads it as one in a function that awaits and yields, for markup that is held', () =>
    {
        const TOKENS = ['await', 'yield', '\n', 'k', '(', ')', '[ ]', '{ }', '!k', '/k/', '+', ',', '=>', 'async () =>'];
        // TypeScript's parser takes a `yield` in an arrow function, which its checker refuses.
        const texts = shortTexts(TOKENS, TOKENS).filter((text) => /await|yield/.test(text) && !/=>[^]*yield/.test(text));
        expect(texts.filter((text) => isOne(text, true)).length).toBeGreaterThan(80);
        expect(texts.filter((text) => isRead(`${ text }\n`, true) !== isOne(text, true))).toEqual([]);
        expect(texts.filter((text) => (misreading(`${ text }\n`, true) === null) !== isOne(text, true))).toEqual([]);
    }, 60_000);

    it.each([
        'function () { } /k), (k/ 1', '(() => { }) /k), (k/ 1', 'class { } /k), (k/ 1', 'k as { a: 1 }! /k), (k/ 1', '/k/ /k), (k/ 1', '() => { if (k) /"/.test(k) }), ("k"',
        '`${ function () { } /k}`), (k), (`${ k/ 1 }`', '`${ class { } /k}`), (k), (`${ k/ 1 }`'
    ])('is not one where a slash hides a bracket: %s', (text) =>
    {
        expect(isRead(text)).toBe(false);
        expect(misreading(text, false)).toEqual({ kind: 'rest', start: text.indexOf('), ('), end: text.length, statement: false });
    });

    it('names a part of the text, whatever is wrong with it', () =>
    {
        for (const text of ['', ' ', ' /* none */ ', '(', ')', ' (k ', ' k + /* more */ ', '<b/> <i/>', ' k <b/>', 'k ? <b/> : ', '() => { state n = 1 +; }', '() => { batch { ', '"', '"k\n + k', '`${ k', ' k, // more\n'])
        {
            const wrong = misreading(text, false);
            expect(isRead(text), text).toBe(false);
            expect(wrong, text).not.toBeNull();
            expect([wrong!.start >= 0, wrong!.start < wrong!.end || text === '', wrong!.end <= text.length], text).toEqual([true, true, true]);
        }
    });
});

describe('a module', () =>
{
    const page = (body: string, markup: string, top = ''): string => `${ top }export component App(props: { a: number; b: string })\n{\n    state n = 1;\n    ${ body }\n    ${ markup }\n}\n`;
    const Row = 'declare const Row: (props: { children: (a: string, b: number) => unknown }) => HTMLElement;\n';

    /** The texts the rule asks TypeScript for in a compile without mistakes, and those of them that nothing else asks for. */
    function byRule(source: string): { all: string[]; alone: string[] }
    {
        expect(diagnoseModule(source).filter(({ severity }) => severity === 'error')).toEqual([]);
        generateModule(source, 'App.azeroth');
        const all = [...asked.rule];
        return { all, alone: all.filter((text) => !asked.others.has(text)) };
    }

    it.each([
        ['attributes, holes, spreads and markup in them', page('', '<p title={ props.b + n } { ...{ id: props.b } } class={ n > 1 ? "a" : "b" // note\n    }>{ props.a > 1 ? <b title={ props.b }>{ props.b.trim() }<i>{ [n, props.a] }</i></b> : null }{ n }</p>')],
        ['slashes, commas and brackets that a scan could misread', page('', '<p title={ /[(,;]/.test(props.b) || /}"/.test(props.b) }>{ new Map<string, number>().size }{ n / 2 / 3 }{ `a, ${ n / 2 };)` }{ n as unknown as Map<string, number> }</p>')],
        ['render callbacks', page('', '<Row>{ (row, i) => <b title={ row }>{ i }{ n ? <Row>{ (inner) => <i>{ inner }</i> }</Row> : null }</b> }</Row>', Row)],
        ['the children of a component in an expression', page('', '<p>{ n ? <Show when={ n }><b title={ n + 1 }>{ n + 2 }</b></Show> : null }</p>')],
        ['a target of bind:', page('', '<input bind:value={ n } />')],
        ['markup without an expression in statements', page('const row = () => <li title="a">b</li>;', '<p>{ row() }</p>')],
        ['a hole that holds a comment', page('const row = () => <li>{ /* none */ }</li>;', '<p>{ /* none */ }{ row() }</p>')]
    ])('asks for nothing to judge %s', (_what, source) =>
    {
        expect(byRule(source).all).toEqual([]);
    });

    it('judges keyword statements in handlers by the text their code is made from', () =>
    {
        const { all, alone } = byRule(page('', '<p onClick={ () => { batch { n = 2; n = 3; } } } onInput={ () => { state c = 1; effect (c) { console.log(c); } } }>x</p>'));
        expect([all.length > 0, alone]).toEqual([true, []]);
    });

    it('shows TypeScript markup as a list of its expressions', () =>
    {
        byRule(page('', '<p>{ n ? <b title={ n + 1 }>{ n + 2 }<i>{ n + 3 }</i></b> : null }</p>'));
        expect([...asked.others]).toContain('( n ? ~[(n + 1), ( n + 2 ), ( n + 3 )] : null )');
    });

    it.each([
        ['a callback with a keyword statement and markup', page('', '<p>{ [1].map((v) => { derived d = v + n; return <b title={ d }>{ v }</b>; }) }</p>')],
        ['the markup in a function', page('const row = () => <li>{ n + 1 }</li>;', '<p>{ row() }</p>')],
        ['the markup in a function, a value, an effect, a parameter and the module', `${ page('const row = () => <li title={ props.b + 1 }>{ props.a + 1 }<b>{ n ? <i>{ n + 5 }</i> : null }</b></li>; effect { console.log(<i>{ n + 7 }</i>); } derived view = (<b>{ n + 9 }</b>);', '<p>{ row() }{ view }</p>', 'export const cell = (v: number) => <td>{ v + 3 }</td>;\n') }export component Other(props = { view: <b>{ 1 + 4 }</b> }) { <p>{ String(props.view) }</p> }\n`],
        ['the markup in a function with keyword statements around its expressions', page('const row = () => <li onClick={ () => { batch { n = 2; } } } title={ props.b + 1 }>{ [1].map((v) => { const first = <i>{ v + 1 }</i>; effect (v) { derived d = v + n; console.log(<u>{ d + 1 }</u>, first); } state e = 2 with { name: "e" }; return <b title={ v + e }>{ e + 1 }</b>; }) }</li>;', '<p>{ row() }</p>')],
        // A `link` holds children in svg alone, so its markup parses only where the element around it is known.
        ['the markup in a function, in an svg element', page('const row = () => <svg><Show when={ n } fallback={ <link>{ n + 1 }</link> }><g/></Show>{ n ? <link>{ n + 2 }</link> : null }</svg>;', '<p>{ row() }</p>')],
        ['the markup in a keyword statement of an svg element', page('const row = () => <svg>{ [1].map((v) => { batch { console.log(<link>it\'s { v + 1 }</link>); } return v; }) }<g id={ props.b }/></svg>;', '<p>{ row() }</p>')],
        ['the markup in a function with keyword statements in the markup of an expression', page('const go = <li onClick={ () => { batch { n = 5; } } }/>; const row = () => <ul>{ n ? <li onClick={ () => { batch { n = 2; } } }>{ n + 1 }</li> : null }{ n ? <Show when={ n }><li onClick={ () => { batch { n = 3; } } }>x</li></Show> : <Row>{ (inner) => <li onClick={ () => { batch { n = 4; } } }>{ inner }</li> }</Row> }{ go }</ul>;', '<p>{ row() }</p>', Row)],
        ['the markup in a function that awaits, before a line break too', page('const row = async () => [<li onClick={ await\n import("./a.ts") }>{ n + 1 }</li>, <b>{ n + 2 }</b>, <i>{ n + 3 }</i>];', '<p>{ typeof row }</p>')],
        ['the markup in the options and in the body of an effect', page('effect (n) with { name: String(<b>{ n + 1 }</b>) } { console.log(<i>{ n + 2 }</i>); }', '<p>x</p>')],

        ['the markup in a function with render callbacks', page('const row = () => <Row>{ (row, i) => <b title={ row + 1 }>{ i }{ n ? <Row>{ (inner) => <i>{ inner }</i> }</Row> : null }</b> }</Row>;', '<p>{ row() }</p>', Row)]
    ])('asks once for %s', (_what, source) =>
    {
        expect(byRule(source).alone).toHaveLength(1);
    });

    it('asks for nothing else where one expression is held, which it reads as codegen does', () =>
    {
        const { all, alone } = byRule(page('const row = () => <li>{[1].map((v) => v)}</li>;', '<p>{ row() }</p>'));
        expect([all.length, alone]).toEqual([1, []]);
    });

    it('asks once more for each keyword statement whose value is markup, also where TypeScript would end it in the middle of the text', () =>
    {
        const row = 'const row = () => <li onClick={ () => { state a = <b data-x="1">it\'s; `</b>; derived b = n ? <i>a => /* b</i> : a; console.log(b); } }>{ n + 1 }</li>;';
        expect(byRule(page(row, '<p>{ row() }</p>')).alone).toHaveLength(1 + 2);
    });

    it('places markup that is nested too deep where the expression that holds it starts', () =>
    {
        const deep = `${ 'n ? <b>{ '.repeat(501) }n${ ' }</b> : null'.repeat(501) }`;
        const source = page(`const row = () => <li>{ ${ deep } }</li>;`, '<p>{ row() }</p>');
        expect(() => diagnoseModule(source)).toThrow(expect.objectContaining({ depthExceeded: true, offset: source.indexOf('<li>{') + '<li>{'.length }) as Error);
    });

    it('writes an expression that stands in another once', () =>
    {
        const [text] = byRule(page('const row = () => <li>{ n ? <i title={ n + 5 }>{ n > 1 ? <u>{ n + 7 }</u> : null }</i> : null }</li>;', '<p>{ row() }</p>')).alone;
        expect(['n + 5', 'n + 7'].map((each) => text!.split(each).length - 1)).toEqual([1, 1]);
    });
});
