// @vitest-environment node
//
// The braces of a hole, an attribute and a spread hold one expression. The compiler writes the text into code of its own,
// so text that closes a bracket it did not open, or goes on after its expression, would run beside it. Both checkers name
// such a mistake once, at its place, and leave the other errors of the file as they are.
import { beforeAll, describe, it, expect } from 'vitest';
import { diagnoseModule } from '../../../src/diagnostics.ts';
import { generateModule } from '../../../src/codegen.ts';
import { OnDisk, WORKSPACE } from '../on-disk.ts';

const project = new OnDisk(WORKSPACE);
const CODE = 'azeroth/malformed-expression';

const page = (markup: string, body = ''): string => `declare const other: (text?: string) => string;
export component Card(props: { title?: unknown; onPick?: unknown; onInput?: unknown; value?: unknown; children?: unknown }) { <i>{ String(props.title) }</i> }
export component App
{
    state k = 'k';
    state on = true;
    const list = ['a'];
    void [k, on, list, other];
    ${ body }
    ${ markup }
}
`;
const module = (text: string): string => `const k = 'k';\nconst on = true;\nconst list = ['a'];\ndeclare const other: (text?: string) => string;\nvoid [k, on, list, other];\n${ text }\n`;

/** Every place an expression can be written in markup, around the text. */
const PLACES: Record<string, (text: string) => string> = {
    'a hole': (x) => page(`<p>{ ${ x } }</p>`),
    'a hole beside text': (x) => page(`<p>a { ${ x } } b</p>`),
    'a hole of a fragment': (x) => page(`<><b>b</b>{ ${ x } }</>`),
    'a hole of a textarea': (x) => page(`<textarea>{ ${ x } }</textarea>`),
    'a child of a component': (x) => page(`<Card>{ ${ x } }</Card>`),
    'a row of a list': (x) => page(`<ul><For each={ list } key={ (n) => n } let={ n }><li title={ n }>{ ${ x } }</li></For></ul>`),
    'an attribute': (x) => page(`<p title={ ${ x } }>x</p>`),
    'a handler': (x) => page(`<button onClick={ ${ x } }>x</button>`),
    'a ref': (x) => page(`<p ref={ ${ x } }>x</p>`),
    'a class beside a directive': (x) => page(`<p class={ ${ x } } class:on={ on }>x</p>`),
    'a class directive': (x) => page(`<p class:on={ ${ x } }>x</p>`),
    'a style directive': (x) => page(`<p style:color={ ${ x } }>x</p>`),
    'a spread': (x) => page(`<p { ...${ x } }>x</p>`),
    'a prop': (x) => page(`<Card title={ ${ x } } />`),
    'a handler of a component': (x) => page(`<Card onPick={ ${ x } } />`),
    'a spread of props': (x) => page(`<Card { ...${ x } } />`),
    'a condition': (x) => page(`<Show when={ ${ x } }><b>b</b></Show>`),
    'a fallback': (x) => page(`<Show when={ on } fallback={ ${ x } }><b>b</b></Show>`),
    'markup in a hole': (x) => page(`<div>{ on ? <p title="t">{ ${ x } }</p> : null }</div>`),
    'markup in an attribute': (x) => page(`<Card title={ <p title={ ${ x } }>x</p> } />`),
    'markup of a function': (x) => page('<p>{ row() }</p>', `const row = () => <b>{ ${ x } }</b>;`),
    'markup of a value': (x) => page('<p>{ view }</p>', `derived view = (<b title={ ${ x } }>{ k }</b>);`),
    'markup of an effect': (x) => page('<p>x</p>', `effect { console.log(k, <b>{ ${ x } }</b>); }`),
    'markup of an option': (x) => page('<p>{ login.a }</p>', `form login = { a: '' } with { onSubmit: () => console.log(<b>{ ${ x } }</b>) };`),
    'markup of a parameter': (x) => module(`export component App(props: { view: unknown } = { view: <b>{ ${ x } }</b> }) { <p>{ String(props.view) }</p> }`),
    'markup of the module': (x) => module(`export const row = (): unknown => <b>{ ${ x } }</b>;`)
};

/** The text, the part of it that is reported, and a piece of the message. */
const WRONG: [text: string, at: string, says: string][] = [
    ['k), (other()), (k', '), (other()), (k', '`), (other()), (k` is left over after `k`'],
    ['k) + (other()', ') + (other()', 'left over'],
    ['k)(other()', ')(other()', 'left over'],
    ['k) => (k', ') => (k', 'left over'],
    // A slash after a function divides it, where one after a block starts a regular expression.
    ['function () {} /k), (other/ 1', '), (other/ 1', 'left over'],
    ['`${ function () {} /k}`), (other()), (`${ k/ 1 }`', '), (other()), (`${ k/ 1 }`', 'left over'],
    ['k; other()', '; other()', 'left over'],
    ['k, other()', ', other()', 'left over'],
    ['k,', ',', 'left over'],
    ['k;', ';', 'left over'],
    ['k)', ')', 'left over'],
    ['k list', 'list', '`list` is left over after `k`'],
    ['z: k', ': k', 'left over'],
    ['const z = 1', 'const z = 1', '`const z = 1` is not an expression'],
    ['let z = 1; z', 'let z = 1; z', '`let z = 1; z` is not an expression'],
    ['state n = <b title={ k }/>; n', 'state n = <b title={ k }/>; n', 'is not an expression'],
    ['if (on) k', 'if (on) k', 'is not an expression'],
    ['...list', '...list', 'is not an expression'],
    ['return', 'return', '`return` is not an expression'],
    ['typeof', 'f', 'Syntax error: Expression expected.'],
    ['k +', '+', 'Syntax error: Expression expected.'],
    ['(k', 'k', "Syntax error: ')' expected."],
    ['list.length <* 2', '*', 'Syntax error: Expression expected.'],
    ['other(k list)', 'list', "Syntax error: ',' expected."],
    ['() => { other( ; other("form"); }', ';', 'Syntax error: '],
    ['on ? <b/> <i/> : k', '<i/> : k', 'a fragment'],
    ['<b title={ k }/> <i title={ k }/>', '<i title={ k }/>', 'a fragment'],
    ['k ?.<b/> : k', '<b/> : k', 'left over after `k ?.`'],
    ['String(<b/> <i/>)', '<i', "Syntax error: ',' expected."],
    ['(<b title={ k }/>) => k', '=> k', 'left over'],
    // Keyword statements are none of TypeScript's.
    ['() => { batch { other(; } }', ';', "Syntax error: ')' expected."],
    ['() => { batch { other(); } }; other()', '; other()', 'left over'],
    ['() => { effect { k = ; } }', ';', 'Syntax error: Expression expected.'],
    ['() => { effect () { k = ; } }', ';', 'Syntax error: Expression expected.'],
    ['() => { effect (k, on,) { k = ; } }', ';', 'Syntax error: Expression expected.'],
    // An error at the end of a part is shown at its last character.
    ['() => { effect (k +) { other(); } }', '+', 'Syntax error: Expression expected.'],
    ['() => { effect (z: k, on) { other(); } }', 'k', "Syntax error: '=>' expected."],
    ['() => { effect (on, k list) { other(); } }', 'list', "Syntax error: ')' expected."],
    ['() => { effect (k) (v: string, w: ) { other(); } }', ')', 'Syntax error: Type expected.'],
    ['() => { effect (k) (v: string next) { other(); } }', 'next', "Syntax error: ',' expected."],
    ['() => { effect (k) (v: string) { other(v); } effect (on) (w: ) { other(); } }', ')', 'Syntax error: Type expected.'],
    ['() => { effect (k) with { skipInitial: true } { k = ; } }', ';', 'Syntax error: Expression expected.'],
    ['() => { state n = 1 with { name: "n" }; k = ; }', ';', 'Syntax error: Expression expected.'],
    ['() => { state n: string | = k; }', '=', 'Syntax error: Type expected.'],
    ['() => { state n: = k; }', '=', 'Syntax error: Type expected.'],
    ['() => { derived n = k +; }', ';', 'Syntax error: Expression expected.'],
    ['() => { state n = 1; store m = n; }', 'store', 'Syntax error: Unexpected keyword or identifier.'],
    ['list.map((x) => { state n = x; return <b title={ n n }>{ x }</b>; })', 'n', '`n` is left over after `n`']
];

/** Statements, each of which would run beside the code that is written around it. */
const STATEMENTS = [
    'let z = 1; z', 'let z = ;', 'let { z } = { z: 1 }', 'var z = 1', 'const { z } = { z: 1 }', 'for (const z of list) other(z)', 'while (on) other()', 'do { other() } while (on)', 'switch (k) { }', 'return k', 'throw k',
    'try { other() } catch { }', 'import "x"', 'export { k }', 'type Z = string', 'interface Z { a: string }', 'enum Z { A }', 'function z() { } z()', 'class Z { } new Z()', 'async function z() { } z()', 'abstract class Z { }',
    'namespace Z { }', 'declare const z: 1', 'using z = other()', 'break', 'debugger', 'state n = 1; n', 'state n;', 'derived n = k; n', 'deferred n = k; n', 'store n = { a: 1 }; n', 'form n = { a: "" }; n', 'resource n = other; n',
    'effect { other(k); }', 'effect (k) { other(k); }', 'effect (k) with { skipInitial: true } { other(k); }', 'batch { k = "a"; }', 'untrack { other(k); }', 'cleanup { other(); }', 'mount { other(); }'
];

interface Found { code: string; text: string; message: string }

const errors = (source: string): Found[] => diagnoseModule(source).filter(({ severity }) => severity === 'error')
    .map(({ code, start, end, message }) => ({ code, text: source.slice(start, end), message }));

/** The errors azeroth check reports. */
function checked(source: string): Found[]
{
    const starts = source.split('\n').map(((at) => (line: string): number => (at += line.length + 1) - line.length - 1)(0));
    return project.check('Expressions.azeroth', source).filter(({ severity }) => severity === 1).map(({ code, message, range: { start, end } }) => ({
        code: String(code), text: source.slice(starts[start.line]! + start.character, starts[end.line]! + end.character), message
    }));
}

/** The codes both checkers report, in the order of the source. They have to agree. */
function told(source: string): string[]
{
    const inOrder = (found: Found[]): string[] => found.map(({ code, text }) => `${ code } ${ text }`).sort();
    expect(inOrder(checked(source))).toEqual(inOrder(errors(source)));
    return errors(source).map(({ code }) => code).sort();
}

// The first check starts TypeScript, which takes longer than a row may on a loaded machine.
beforeAll(() => void checked(page('<p>x</p>')), 60_000);

describe('text in markup that is not one expression', () =>
{
    const only = (at: string, says: string): Found[] => [{ code: CODE, text: at, message: expect.stringContaining(says) as string }];

    it.each(Object.keys(PLACES))('is reported once and at its place, in %s', (where) =>
    {
        for (const [text, at, says] of WRONG)
        {
            const source = PLACES[where]!(text);
            expect(errors(source), text).toEqual(only(at, says));
            expect(() => generateModule(source, 'App.azeroth'), text).toThrow(`${ CODE }: `);
        }
    });

    // A check of the project takes many times longer. It sees every text in a hole, and in every other place another of them.
    it('is reported once and at its place by azeroth check, whatever it is and wherever it stands', () =>
    {
        const rows = [...WRONG.map((row) => ['a hole', row] as const), ...Object.keys(PLACES).slice(1).map((where, i) => [where, WRONG[i]!] as const)];
        for (const [where, [text, at, says]] of rows)
        {
            expect(checked(PLACES[where]!(text)), `${ text } in ${ where }`).toEqual(only(at, says));
        }
    }, 60_000);

    it.each([
        ['an attribute', '<p title={ }>x</p>', 'title={ }', "'title' has nothing between its braces"],
        ['an attribute that holds a comment', '<p title={ /* soon */ }>x</p>', 'title={ /* soon */ }', "'title' has nothing"],
        ['a handler', '<button onClick={ }>x</button>', 'onClick={ }', "'onClick' has nothing"],
        ['a prop', '<Card title={ } />', 'title={ }', "'title' has nothing"],
        ['a spread', '<p { ... }>x</p>', '{ ... }', 'This spread has nothing']
    ])('is reported where there is none, in %s', (_where, markup, at, says) =>
    {
        const expected = [{ code: CODE, text: at, message: expect.stringContaining(says) as string }];
        expect(errors(page(markup))).toEqual(expected);
        expect(checked(page(markup))).toEqual(expected);
    });

    it('is reported in markup that a hole holds, where the texts beside it make up for it', () =>
    {
        const nested = (markup: string): string[] => errors(page(`<div>{ on ? ${ markup } : null }</div>`)).map(({ text }) => text);
        expect(nested('<p title={ }>{ k }</p>')).toEqual(['title={ }']);
        expect(nested('<p title={ (k }>{ k) }</p>')).toEqual(['k', ')']);
        expect(nested('<p title={ [k }>{ k] }</p>')).toEqual(['k', ']']);
        expect(nested('<p title={ k)] }>{ [(k }</p>')).toEqual([')]', 'k']);
        expect(errors(page('<p>x</p>', 'const row = () => <p title={ (k }>{ k) }</p>;')).map(({ text }) => text)).toEqual(['k', ')']);
    });

    it('is reported in the target of a binding, whose other mistakes have a rule of their own', () =>
    {
        for (const tag of ['input', 'Card'])
        {
            const bound = (target: string): string => page(`<${ tag } bind:value={ ${ target } } />`);
            for (const [target, at] of [['k; other()', '; other()'], ['k list', 'list'], ['k +', '+'], ['(k', 'k'], ['k.', '.']] as const)
            {
                expect(errors(bound(target)), target).toMatchObject([{ code: CODE, text: at }]);
                expect(checked(bound(target)), target).toMatchObject([{ code: CODE, text: at }]);
            }
            for (const target of ['', '/* soon */', '.k', '/* soon */ .k', '...k', 'return', 'k + 1'])
            {
                const text = `bind:value={ ${ target } }`;
                expect(errors(bound(target)), target).toMatchObject([{ code: 'azeroth/bind-target-not-reactive', text }]);
                expect(checked(bound(target)), target).toMatchObject([{ code: 'azeroth/bind-target-not-reactive', text }]);
            }
        }
    });

    it('is the one finding for the target of a binding at module scope', () =>
    {
        expect(errors(module('export const field = (): unknown => <input bind:value={ k k } />;'))).toMatchObject([{ code: CODE, text: 'k' }]);
    });

    it('is reported in every expression, but not again in one that holds it', () =>
    {
        const source = page('<p title={ k, on }>{ k; on }<b>{ on ? <i>{ k k }</i> : k }</b>{ on ? <i>{ k k }</i> : k, k }</p>');
        expect(errors(source).map(({ text }) => text)).toEqual([', on', '; on', 'k', ', k']);
        expect(errors(page('<p>{ k; on }</p>', 'const row = () => <b>{ k k }</b>;')).map(({ text }) => text)).toEqual(['; on', 'k']);
    });

    it('is reported beside an invisible character, which is another mistake', () =>
    {
        expect(errors(page('<p>{ k + \u200b}</p>')).map(({ code, text }) => [code, text])).toEqual([['azeroth/invisible-character', '\u200b'], [CODE, '+']]);
        expect(told(page('<p>{ k + \u200b}</p>'))).toEqual(['azeroth/invisible-character', CODE]);
        // Behind one that splits no word stands another mistake.
        for (const [text, at] of [['k\u200b; other()', '; other()'], ['(k)\u200blist', 'list']] as const)
        {
            expect(errors(page(`<p>{ ${ text } }</p>`)).map((each) => [each.code, each.text])).toEqual([['azeroth/invisible-character', '\u200b'], [CODE, at]]);
        }
        // In a declaration too, whose rule has told nothing of it.
        expect(errors(page('<p>{ () => { effect (k \u200b+) { } } }</p>')).map((each) => [each.code, each.text])).toEqual([['azeroth/invisible-character', '\u200b'], [CODE, '+']]);
    });

    it('is reported in the options and in the body of an effect', () =>
    {
        const source = page('<p>x</p>', 'effect (k) with { name: other(String(<b>{ k k }</b>)) } { console.log(<i>{ k; on }</i>); }');
        expect(errors(source).map(({ text }) => text)).toEqual(['k', '; on']);
    });

    it('is placed in the markup of an svg element as TypeScript is shown it', () =>
    {
        // A `link` is a void element in HTML alone.
        for (const tag of ['link', 'g'])
        {
            const hole = `on ? <${ tag }>{ k }</${ tag }> : k list`;
            for (const source of [page(`<svg>{ ${ hole } }</svg>`), page('<p>x</p>', `const row = () => <svg>{ ${ hole } }</svg>;`)])
            {
                expect(errors(source), tag).toMatchObject([{ code: CODE, text: 'list' }]);
            }
        }
    });

    it('leaves the name of a let= to its own rule', () =>
    {
        for (const attribute of ['let={ }', 'let={ a b }', 'let={ a, b }', 'let={ a; b }', 'let={ 1 }', 'let={ return }', 'let={ a.b }', 'let="a"', 'let'])
        {
            const source = page(`<ul><For each={ list } key={ (n) => n } ${ attribute }><li>x</li></For></ul>`);
            expect(errors(source), attribute).toMatchObject([{ code: 'azeroth/binding-value' }]);
            expect(checked(source), attribute).toMatchObject([{ code: 'azeroth/binding-value' }]);
        }
    });

    it('leaves a mistake in a declaration, its options and its markup to their rules', () =>
    {
        const codes = (statement: string): string[] => errors(page(`<button onClick={ () => { ${ statement } other(); } }>x</button>`)).map(({ code }) => code);
        expect(codes('state n = 1 2;')).toEqual(['azeroth/malformed-declaration']);
        expect(codes('state n = = 1;')).toEqual(['azeroth/malformed-declaration']);
        expect(codes('state n = with { name: "n" };')).toEqual(['azeroth/malformed-declaration']);
        expect(codes('state \u00e9: = 1;')).toEqual(['azeroth/non-ascii-name']);
        expect(codes('state \u00e9 = with { name: "n" };')).toEqual(['azeroth/non-ascii-name']);
        expect(codes('state n[] = [1];')).toEqual(['azeroth/array-suffix']);
        expect(codes('state n = 1 with { name: };')).toEqual(['azeroth/syntax']);
        expect(codes('state n = 1 with { name] "n" };')).toEqual(['azeroth/syntax']);
        expect(codes('effect (k) with { skipInitial/ true } { other(); }')).toEqual(['azeroth/syntax']);
        expect(codes('effect with { name: } { other(); }')).toEqual(['azeroth/syntax']);
        expect(codes('effect (k) with { name: } { other(); }')).toEqual(['azeroth/syntax']);
        expect(codes('k = ; state n = 1 2;')).toEqual(['azeroth/malformed-declaration', CODE]);
        // What the expression holds beside the declaration is read on.
        expect(codes('state n = 1 2; other(String(<b>{ k k }</b>));')).toEqual(['azeroth/malformed-declaration', CODE]);
        // They say nothing of another expression, nor of text left over around the declaration.
        const declaration = '() => { state n = 1 2; }';
        expect(errors(page(`<button title={ k + } onClick={ ${ declaration } }>{ k + }</button>`)).map(({ code }) => code)).toEqual(['azeroth/malformed-declaration', CODE, CODE]);
        expect(errors(page(`<button onClick={ k; ${ declaration } }>x</button>`)).map(({ code }) => code)).toEqual(['azeroth/malformed-declaration', CODE]);
        const mismatched = page('<div>{ on ? <b>x</i> : null }</div>');
        const offset = mismatched.indexOf('<b>x</i') + '<b>x</i'.length;
        expect(() => diagnoseModule(mismatched)).toThrow(expect.objectContaining({ message: 'Mismatched closing tag: expected </b> but found </i>', offset }) as Error);
        const picking = (statement: string): string[] => errors(module(`export const pick = () => <button onClick={ () => { ${ statement } } }>x</button>;`)).map(({ code }) => code);
        expect(picking('state n = 1 2;')).toEqual(['azeroth/malformed-declaration']);
        expect(picking('k k; state n = 1 2;')).toEqual([CODE, 'azeroth/malformed-declaration']);
        // The one mistake is found outside the declaration, the other outside of what is said of it.
        expect(picking('state n = 1 with { name: };')).toEqual(['azeroth/syntax']);
        expect(picking('state \u00e9: = 1;')).toEqual(['azeroth/non-ascii-name']);
    });

    it('leaves nothing for TypeScript to tell of a mistake in a declaration', () =>
    {
        const places: ((statement: string) => string)[] = [
            (x) => page(`<button onClick={ () => { ${ x } other(); } }>x</button>`),
            (x) => page(`<p>{ list.map((v) => { ${ x } return v; }) }</p>`),
            (x) => page('<p>x</p>', `const row = () => <button onClick={ () => { ${ x } } }>x</button>; void row;`),
            (x) => module(`export const row = (): unknown => <button onClick={ () => { ${ x } } }>x</button>;`)
        ];
        for (const [statement, code] of [['state n = ;', 'azeroth/malformed-declaration'], ['derived n = ;', 'azeroth/malformed-declaration'], ['state n import = 1;', 'azeroth/malformed-declaration'], ['state n[] = [1];', 'azeroth/array-suffix'], ['state \u00e9: = 1;', 'azeroth/non-ascii-name'], ['state n = 1 with { name: };', 'azeroth/syntax']] as const)
        {
            for (const place of places)
            {
                expect(told(place(statement)), statement).toEqual([code]);
            }
        }
    });

    it('leaves a tag that a declaration leaves open to be told where it stands', () =>
    {
        for (const statement of ['state view <b>x; other(view);', 'derived view <b>x; other(view);', 'state view: <b>x; other(view);', 'form login <b>{ name: "" }; other(login);'])
        {
            const handler = `<button onClick={ () => { ${ statement } } }>y</button>`;
            for (const source of [page(handler), page('<p>x</p>', `const row = () => ${ handler };`), module(`export const row = () => ${ handler };`)])
            {
                expect(() => diagnoseModule(source), statement).toThrow(expect.objectContaining({ message: 'Unclosed <b>: expected a closing </b>', offset: source.lastIndexOf('<b>') }) as Error);
            }
        }
    });

    it('is reported in the options of a keyword statement where no other rule reads them', () =>
    {
        const source = PLACES['markup of a parameter']!('() => { effect (k) with { name: } { other(); } }');
        expect(errors(source)).toEqual([{ code: CODE, text: '}', message: 'Syntax error: Expression expected.' }]);
        expect(source.slice(0, diagnoseModule(source)[0]!.start).endsWith('with { name: ')).toBe(true);
    });

    it('is the one finding for its text, whatever another rule would say of a part of it', () =>
    {
        const handler = '<button onClick={ other(); k }>x</button>';
        for (const source of [page(handler), page(`<div>{ on ? ${ handler } : null }</div>`), page('<p>x</p>', `const row = () => ${ handler }; void row;`), module(`export const row = () => ${ handler };`)])
        {
            expect(errors(source)).toMatchObject([{ code: CODE, text: '; k' }]);
        }
    });

    it('hides no other mistake of its component, its function or its module', () =>
    {
        const OTHERS: [string, string][] = [
            ['<p title="a" title="b">{ k k }</p>', 'azeroth/duplicate-attr'],
            ['<div><p onclick="x">x</p>{ k k }</div>', 'azeroth/reserved-event-name'],
            ['<div><button onClick={ other() }>x</button>{ k k }</div>', 'azeroth/handler-not-function'],
            ['<div><input bind:value={ list } />{ k k }</div>', 'azeroth/bind-target-not-reactive'],
            // One about an element, and not about what it holds.
            ['<ul><For each={ list } let={ n }><li title={ n }>{ k k }</li></For></ul>', 'azeroth/for-missing-key'],
            ['<ul><For each={ list } key={ (n) => n } let={ n }><li>{ k k }</li><li>{ n }</li></For></ul>', 'azeroth/for-row-shape']
        ];
        for (const [markup, code] of OTHERS)
        {
            for (const source of [page(markup), page(`<div>{ on ? ${ markup } : null }</div>`), page('<p>x</p>', `const row = () => ${ markup }; void row;`), module(`export const row = (): unknown => ${ markup };`)])
            {
                expect(told(source), markup).toEqual([code, CODE].sort());
            }
        }
        expect(told(page('<p>{ k k }</p>', 'derived d = k;\n    effect { d = "a"; }'))).toEqual(['azeroth/assign-to-derived', CODE].sort());
        expect(told(page('<b>one</b>\n    <p>{ k k }</p>'))).toEqual([CODE, 'azeroth/multiple-roots']);
        expect(diagnoseModule(page('<p>{ k k }</p>', 'derived fixed = 1;')).map(({ code }) => code)).toEqual([CODE, 'azeroth/constant-derived']);
    });

    it('gives way to markup that does not parse, which azeroth check cannot see past', () =>
    {
        const wrong = 'Mismatched closing tag: expected </b> but found </i>';
        for (const markup of ['<div><p>{ k k }</p>{ on ? <b>x</i> : null }</div>', '<div>{ on ? <b>x</i> : null }<p>{ k k }</p></div>', '<div>{ on ? <p title={ k k }><b>x</i></p> : null }</div>'])
        {
            expect(() => generateModule(page(markup), 'App.azeroth')).toThrow(wrong);
            expect(checked(page(markup))).toMatchObject([{ message: wrong }]);
        }
        const held = page('<p>{ k k }</p>', 'const row = () => <b>{ list.map((x) => <b>{ x }</i>) }</b>;');
        expect(() => generateModule(held, 'App.azeroth')).toThrow(wrong);
        expect(checked(held)).toMatchObject([{ message: wrong }]);
    });

    it('hides no other error of its file where TypeScript can parse the module', () =>
    {
        const codes = (markup: string): string[] => checked(page(`<div>{ list.lost }${ markup }</div>`, "const n: number = 'a'; void n;")).map(({ code }) => code);
        for (const markup of ['<p>{ k, on }</p>', '<p>{ k), (other()), (k }</p>', '<p>{ k + 1, <b title={ on }/> + 2, k }</p>', '<Card title={ k, on } />', '<button onClick={ k = "a", on = false }>x</button>'])
        {
            expect(codes(markup), markup).toEqual([CODE, '2322', '2339']);
        }
        const row = (name: string): string => `<ul><For each={ list } key={ (n) => n } let={ ${ name } }><li>x</li></For></ul>`;
        expect(codes(row('a, b'))).toEqual(['azeroth/binding-value', '2322', '2339']);
        // Every other error may be the doing of the text TypeScript cannot parse.
        expect(codes('<p>{ (k }</p>')).toEqual([CODE]);
        expect(codes(row('a.b'))).toEqual(['azeroth/binding-value']);
    });

    it.each([
        ['<p>{ k, on }</p>', 'Write an array for several values.'],
        ['<p title={ k, on }>x</p>', 'Write an array for several values.'],
        ['<p { ...{ k }, ...{ on } }>x</p>', 'Give each spread braces of its own.'],
        ['<button onClick={ k = "a", on = false }>x</button>', 'A handler that does several things is a function: () => { ... }.'],
        ['<button onClick={ k = "a"; on = false }>x</button>', 'A handler that does several things is a function: () => { ... }.'],
        ['<p>{ k; on }</p>', 'Statements go in the body of the component or of a function.'],
        ['<p>{ const z = 1; }</p>', 'Statements go in the body of the component or of a function.'],
        ['<p>{ k; }</p>', '`;` is left over after `k`.'],
        ['<p title={ k, }>x</p>', '`,` is left over after `k`.'],
        ['<p>{ ...list }</p>', 'Write { list } to render the items of a list.'],
        ['<p title={ ...list }>x</p>', '`...list` is not an expression.'],
        ['<p>{ <b/> <i/> }</p>', 'Elements side by side go in a fragment, <>...</>.'],
        ['<p>{ k ?.<b/> : k }</p>', 'left over after `k ?.`.'],
        ['<p>{ k let z = 1 }</p>', 'left over after `k`. Statements go in the body of the component or of a function.'],
        ['<p>{ k state n = 1 }</p>', 'left over after `k`. Statements go in the body of the component or of a function.'],
        ['<button onClick={ let z = 1; other(z) }>x</button>', 'A handler that does several things is a function: () => { ... }.'],
        ['<p>{ /* note */ let z = 1 }</p>', '`let z = 1` is not an expression. Statements go in the body of the component or of a function.'],
        ['<p>{ /* note */ k list }</p>', '`list` is left over after `k`.'],
        // None of these starts with a statement.
        ['<p>{ z: k }</p>', '`: k` is left over after `z`.'],
        ['<p>{ { a: 1 } k }</p>', '`k` is left over after `{ a: 1 }`.'],
        ['<p>{ function () { } k }</p>', '`k` is left over after `function () { }`.'],
        ['<p>{ class { } k }</p>', '`k` is left over after `class { }`.'],
        ['<p>{ letter k }</p>', '`k` is left over after `letter`.'],
        ['<p>{ states n }</p>', '`n` is left over after `states`.']
    ])('says what to write for %s', (markup, advice) =>
    {
        expect(errors(page(markup)).map(({ message }) => message.slice(-advice.length))).toEqual([advice]);
    });

    it.each(STATEMENTS)('says where a statement goes, whatever word it starts with: %s', (statement) =>
    {
        const message = `\`${ statement }\` is not an expression. Statements go in the body of the component or of a function.`;
        expect(errors(page(`<p>{ ${ statement } }</p>`))).toEqual([{ code: CODE, text: statement, message }]);
    });
});

describe('text in markup that is one expression', () =>
{
    const RIGHT = [
        'k', 'k /* note */', '// note\n k', 'k // note\n', '(k, other())', '[k, other()]', '{ a: 1, b: [k, on] }', '{ ...{ k }, on }', 'new Map<string, number>([[k, 1]])', 'other as unknown as Record<string, number>',
        'list satisfies readonly string[]', '<T, U>(one: T, two: U) => [one, two]', '(text: string): string => { const a = 1, b = 2; return text + a + b; }', 'function named(a: number, b: number) { return a + b; }',
        '/[)\\]};,]/.test(k)', '/\\(/.source', '`a, ${ k };) ${ [k, on].join(",") }`', '"), (" + k', 'list.length < 3 && list.length > (1)', 'on ? { a: 1 } : [2, 3]', 'list.map((x) => { state n = 1; return n + x; })',
        'on ? <b>x</b> : <i title={ k }>y</i>', '<b>it\'s {k}, (not) code;</b>', 'k!', '!k', 'typeof k', 'void 0', 'async (x: number) => { await x; }', '(() => { effect (k, on) { other(); } return k; })()', '() => { effect (k,) { other(); } }',
        '(k.length / 2 + list.length / 2) / 2', '/[(,;]/.test(k) || /}"/.test(k)', '() => { batch { other(); } untrack { k; } }', 'list.map((x) => { derived n = x + k; return <b title={ n }>{ x }</b>; })',
        // Where markup may stand although a value with an operator before it may not.
        '<b/> ** 2', 'new <b title={ k }/>', 'class extends <b title={ k }/> { }', '() => { <b title={ k }/>\n<i/>; }'
    ];

    it.each(['a hole', 'an attribute', 'a prop', 'a spread', 'markup in a hole', 'markup of a function', 'markup of a parameter', 'markup of the module'])('is taken as before, in %s', (where) =>
    {
        for (const text of RIGHT)
        {
            expect(errors(PLACES[where]!(text)).filter(({ code }) => code === CODE), text).toEqual([]);
        }
    });

    it('may await and yield what the function around markup that is held may', () =>
    {
        const held: Record<string, (markup: string) => string> = {
            'a handler of the body': (x) => page('<p>x</p>', `const open = async function* () { yield ${ x }; }; void open;`),
            'the module': (x) => module(`export async function* open(): AsyncGenerator<unknown, void, { title: string }> { yield ${ x }; }`)
        };
        const markup: ((text: string) => string)[] = [(x) => `<Card { ...${ x } } />`, (x) => `<Card onPick={ ${ x } } />`, (x) => `<Card title={ [${ x }] } />`];
        const TEXTS = ['await\n other()', 'await // now\n other()', 'await []', 'await !k', 'await /k/', 'await { then: other }', 'await + 1', 'yield', 'yield { title: k }', 'yield [k]', 'yield* list', 'yield\n'];
        for (const [where, place] of Object.entries(held))
        {
            for (const text of TEXTS)
            {
                for (const make of markup)
                {
                    expect(errors(place(make(text))), `${ make(text) } in ${ where }`).toEqual([]);
                }
            }
            // A mistake in one is found where it is.
            expect(errors(place('<Card { ...await\n other(k k) } />')), where).toMatchObject([{ code: CODE, text: 'k', message: "Syntax error: ',' expected." }]);
            expect(errors(place('<Card { ...await\n other() list } />')), where).toMatchObject([{ code: CODE, text: 'list' }]);
        }
        expect(errors(module('export const view: unknown = <Card { ...await\n Promise.resolve({ title: k }) } />;'))).toEqual([]);
        // A component is no such function.
        expect(errors(page('<p>{ await\n other() }</p>'))).toMatchObject([{ code: CODE, text: 'other()' }]);
    });

    it('may be missing from a hole', () =>
    {
        for (const hole of ['{}', '{ }', '{ /* note */ }', '{ // note\n }'])
        {
            expect(errors(page(`<p>a${ hole }b</p>`)), hole).toEqual([]);
        }
    });
});

describe('the parameters of a render callback', () =>
{
    const child = (parameters: string): string => page(`<Card>{ ${ parameters } => <b>x</b> }</Card>`);

    it.each(['(new)', '(row, class)', 'typeof'])('are no reserved words: %s', (parameters) =>
    {
        expect(errors(child(parameters))).toMatchObject([{ code: CODE }]);
        expect(errors(page(`<div>{ on ? <Card>{ ${ parameters } => <b>x</b> }</Card> : null }</div>`))).toMatchObject([{ code: CODE }]);
    });

    it('may be words that mean something only to TypeScript', () =>
    {
        const code = (parameters: string): string => generateModule(child(parameters), 'App.azeroth').code;
        expect(code('(of, type)')).toBe(code('(aa, bbbb)').replaceAll('(aa, bbbb)', '(of, type)'));
    });

    it.each(['()', '(row)', 'row', '(row, index)', '(of, type)'])('are names: %s', (parameters) =>
    {
        expect(errors(child(parameters))).toEqual([]);
        expect(errors(page('<p>x</p>', `const list2 = () => <Card>{ ${ parameters } => <b>x</b> }</Card>; void list2;`))).toEqual([]);
    });
});
