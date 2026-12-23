// @vitest-environment node
//
// What a declared name and a tag are written as, and what a prop is destructured from. A declared name holds the letters
// a to z and A to Z, digits, `_` and `$`, without escapes. A component is called by an identifier or a dotted path, and an
// element name is one the browser's parser and the server write as a tag. Both checkers name a mistake once, where it
// stands, and nothing of the code that uses the name.
import { beforeAll, describe, it, expect } from 'vitest';
import { diagnoseModule } from '../../../src/diagnostics.ts';
import { generateModule } from '../../../src/codegen.ts';
import { OnDisk, WORKSPACE } from '../on-disk.ts';

const project = new OnDisk(WORKSPACE);

/** What azeroth check reports of a source as errors. */
function checked(source: string): [code: string, text: string][]
{
    const starts = [0, ...[...source.matchAll(/\n/g)].map(({ index }) => index + 1)];
    const at = ({ line, character }: { line: number; character: number }): number => starts[line]! + character;
    return project.check('Names.azeroth', source).filter(({ severity }) => severity === 1).map(({ code, range }) => [String(code), source.slice(at(range.start), at(range.end))]);
}

/** The errors of a source, which the build and azeroth check have to agree on. */
function found(source: string): [code: string, text: string][]
{
    const own = diagnoseModule(source).filter(({ severity }) => severity === 'error').map(({ code, start, end }): [string, string] => [code, source.slice(start, end)]);
    expect(checked(source)).toEqual(own);
    if (own.length > 0)
    {
        expect(() => generateModule(source, 'App.azeroth')).toThrow(own[0]![0]);
    }
    return own;
}

// The first check starts TypeScript, which takes longer than a row may on a loaded machine.
beforeAll(() => void found('export component App { <p>x</p> }'), 60_000);

describe('a declared name', () =>
{
    /** Each name and the text a read of it is, where that is another. */
    const NAMES: [string, string?][] = [
        ['caf\u00e9'], ['\u00e9cole'], ['\u00e9'], ['\u{1D4B3}s'], ['x\u{1D4B3}'], ['e\u0301tat'], ['a\u200db'],
        ['\\u0061b', 'ab'], ['\\u{61}b', 'ab'], ['a\\u0062', 'ab'], ['a\\u{62}c', 'abc'], ['\\u00e9cole', '\u00e9cole']
    ];
    const page = (body: string, markup = '<p>x</p>', top = ''): string => `${ top }export component App\n{\n    ${ body }\n    ${ markup }\n}\n`;
    const PLACES: Record<string, (name: string, read: string) => string> = {
        'a state': (n, r) => page(`state ${ n } = 1;`, `<p>{ ${ r } }</p>`),
        'a state with a type': (n, r) => page(`state ${ n }: number = 1;`, `<p>{ ${ r } }</p>`),
        'a state whose name is on the next line': (n, r) => page(`state\n        ${ n } = 1;`, `<p>{ ${ r } }</p>`),
        'a derived': (n, r) => page(`state base = 1;\n    derived ${ n } = base + 1;`, `<p>{ ${ r } }</p>`),
        'a store': (n, r) => page(`store ${ n } = { a: 1 };`, `<p>{ String(${ r }) }</p>`),
        'a resource': (n, r) => page(`resource ${ n } = async () => 1;`, `<p>{ ${ r }.data() }</p>`),
        'a form': (n, r) => page(`form ${ n } = { a: 'x' };`, `<p>{ ${ r }.a }</p>`),
        'a list of forms': (n, r) => page(`form ${ n }[] = { a: 'x' };`, `<p>{ ${ r }.rows().length }</p>`),
        'a state of a function': (n, r) => page(`const make = (): number => { state ${ n } = 1; return ${ r }; };`, '<p>{ make() }</p>'),
        'a state of the module': (n, r) => page('', `<p>{ ${ r } }</p>`, `state ${ n } = 1;\n`),
        'a state in a batch': (n, r) => page(`batch { state ${ n } = 1; console.log(${ r }); }`),
        'a derived in a hole': (n, r) => page('state base = 1;', `<p>{ [1].map((i) => { derived ${ n } = base + i; return ${ r }; }) }</p>`),
        'a state in a handler': (n, r) => page('', `<button onClick={ () => { state ${ n } = 1; console.log(${ r }); } }>x</button>`),
        'a component': (n) => `export component ${ n } { <i>x</i> }\nexport component App { <p>x</p> }\n`,
        'the name of a list\'s item': (n, r) => page(`console.log('${ n }');`, `<ul><For each={ [1] } key={ (k) => k } let={ ${ n } }><li>{ ${ r } }</li></For></ul>`),
        'the name of a list\'s index': (n, r) => page('', `<ul><For each={ [1] } key={ (k) => k } let={ k } index={ ${ n } }><li>{ k + ${ r } }</li></For></ul>`),
        'the name of a shown value': (n, r) => page('const user = { id: 1 };', `<Show when={ user } let={ ${ n } }><b>{ ${ r }.id }</b></Show>`),
        'the name of a form\'s row': (n, r) => page('form people[] = { a: \'\' };', `<For each={ people.rows() } key={ (row) => row.key } let={ ${ n } }><input bind:value={ ${ r }.a } /></For>`)
    };

    it.each(Object.keys(PLACES))('that is not written in ASCII is refused, as that of %s', (where) =>
    {
        for (const [name, read = name] of NAMES)
        {
            expect(found(PLACES[where]!(name, read)), name).toEqual([['azeroth/non-ascii-name', name]]);
        }
        for (const name of ['plain_$1', 'type', 'of'])
        {
            expect(found(PLACES[where]!(name, name)), name).toEqual([]);
        }
    }, 60_000);

    it.each(Object.keys(PLACES))('that an invisible character stands in or beside is told by the character alone, as that of %s', (where) =>
    {
        for (const name of ['\u200bcount', '\u0085count', 'co\u200bunt', 'co\u0085\u200bun\u200bt', 'count\u200b'])
        {
            expect(found(PLACES[where]!(name, 'count')), JSON.stringify(name)).toEqual((name.match(/[\u0085\u200b]+/g) ?? []).map((characters) => ['azeroth/invisible-character', characters]));
        }
    }, 60_000);

    it('that is used with an invisible character in it is told by the character alone', () =>
    {
        const USES: Record<string, (name: string) => string> = {
            'a hole': (n) => page('const count = 1;', `<p>{ ${ n } }</p>`),
            'an attribute': (n) => page('const count = \'a\';', `<p title={ ${ n } }>x</p>`),
            'an argument': (n) => page('const count = 1;', `<p>{ String(${ n }) }</p>`),
            'a member': (n) => page('const row = { count: 1 };', `<p>{ row.${ n } }</p>`),
            'a target of bind:': (n) => page('state count = \'a\';', `<input bind:value={ ${ n } } />`),
            'the value of a derived': (n) => page(`state count = 1;\n    derived twice = ${ n } * 2;`, '<p>{ twice }</p>'),
            'an option': (n) => page(`state kept = 1 with { ${ n.replace('co', 'na').replace('unt', 'me') }: 'kept' };`, '<p>{ kept }</p>'),
            'an effect': (n) => page(`state count = 1;\n    effect (count) { console.log(${ n }); }`),
            'a declaration of TypeScript': (n) => page(`const ${ n } = 1;`, '<p>{ count }</p>')
        };
        for (const [where, use] of Object.entries(USES))
        {
            for (const characters of ['\u0085', '\u200b', '\u200b\u0085'])
            {
                expect(found(use(`co${ characters }unt`)), where).toEqual([['azeroth/invisible-character', characters]]);
            }
        }
    });

    it('leaves another mistake beside an invisible character to its rule', () =>
    {
        const own = (source: string): string[] => diagnoseModule(source).map(({ code, start, end }) => `${ code.slice('azeroth/'.length) } ${ source.slice(start, end) }`);
        expect(own(page('state\u200bcount = ;'))).toEqual(['invisible-character \u200b', 'malformed-declaration state\u200bcount = ;']);
        expect(own(page('state\u200bcaf\u00e9 = 1;'))).toEqual(['invisible-character \u200b', 'non-ascii-name caf\u00e9']);
        expect(own('component\u200bApp\n<p>x</p>\n')).toEqual(['invisible-character \u200b', 'malformed-component component']);
        expect(own(page('', '<ul><For each={ [1] } key={ (k) => k } let={ caf\u200b\u00e9 }><li>x</li></For></ul>'))).toEqual(['invisible-character \u200b', 'non-ascii-name caf\u200b\u00e9']);
        expect(own(page('state on = true;', '<Show when={ on } let={ \u200bvalue }>{ () => <b>x</b> }</Show>'))).toEqual(['invisible-character \u200b', 'callback-children-removed { () => <b>x</b> }']);
        // One between two tokens keeps TypeScript from nothing.
        expect(checked('const n = ;\nexport component App { <p>{ 1 +\u200b1 }</p> }\n').map(([code]) => code)).toEqual(['azeroth/invisible-character', '1109']);
    });

    it('of a component is read through an invisible character where no component may stand, too', () =>
    {
        for (const around of [(c: string) => `export function make(): void { ${ c } }\n`, (c: string) => page(`const make = () => { ${ c } };\n    make();`)])
        {
            const source = around('component Ap\u200bp { <p>x</p> }');
            expect(diagnoseModule(source).map(({ code }) => code), source).toEqual(['azeroth/invisible-character']);
        }
    });

    it('is the one finding of its declaration', () =>
    {
        const source = page('derived caf\u00e9 = 1;\n    effect { state \u00e9cole; }');
        expect(diagnoseModule(source).map(({ code, start, end }) => [code, source.slice(start, end)])).toEqual([['azeroth/non-ascii-name', 'caf\u00e9'], ['azeroth/non-ascii-name', '\u00e9cole']]);
    });

    it('is named where it is declared, not where it is used first', () =>
    {
        const source = page('console.log("\u00e9cole");', '<ul><For each={ [1] } key={ (k) => k } let={ \u00e9cole }><li>{ \u00e9cole }</li></For></ul>');
        expect(diagnoseModule(source)).toEqual([{
            code: 'azeroth/non-ascii-name',
            severity: 'error',
            message: expect.stringMatching(/^The name `\u00e9cole` is not written in ASCII\..* Rename it\.$/u) as string,
            start: source.indexOf('let={ ') + 'let={ '.length,
            end: source.indexOf(' }><li>')
        }]);
    });

    it('is one a let= has to give, or its value is refused as no name', () =>
    {
        for (const value of ['', '1', 'a b', 'a.b', 'return', '\u00e9 b', '\u00e9.b', '/* note */ \u00e9'])
        {
            expect(diagnoseModule(page('', `<ul><For each={ [1] } key={ (k) => k } let={ ${ value } }><li>x</li></For></ul>`)).map(({ code }) => code), value).toEqual(['azeroth/binding-value']);
        }
    });

    it('is read to its end by every rule, so another mistake in the declaration is named as that of an ASCII name', () =>
    {
        const codes = (source: string): string[] => diagnoseModule(source).map(({ code }) => code);
        for (const name of ['name', 'caf\u00e9', '\u00e9cole', 'n\\u0061me'])
        {
            expect(codes(page(`derived twice = 1\n    state ${ name } = 2;`)), name).toContain('azeroth/unterminated-declaration');
            expect(codes(`component ${ name }(props: { a: string })\n<p>x</p>\n`), name).toContain('azeroth/malformed-component');
        }
    });

    it('is not looked for on the line after `component`, which a value may be called', () =>
    {
        for (const name of ['done', '\u00e9t\u00e9', '\\u0061b', '\u{1D4B3}s'])
        {
            const source = `const component = 1;\nconst kept = component\n${ name }();\nexport type Kept = typeof component\n${ name }();\nfunction ${ name }(): void { void kept; }\nexport component App { <p>x</p> }\n`;
            expect(found(source), name).toEqual([]);
        }
    });

    it('is spelled by its code points where it holds a character that cannot be seen', () =>
    {
        const message = (name: string): string => diagnoseModule(page(`state ${ name } = 1;`))[0]!.message;
        expect(message('na\u200dme')).toMatch(/^The name `naU\+200Dme` is not written in ASCII\./);
        expect(message('na\u200cme')).toMatch(/^The name `naU\+200Cme` is not/);
        expect(message('on\ufe0f')).toMatch(/^The name `onU\+FE0F` is not/);
        expect(message('\u3164')).toMatch(/^The name `U\+3164` is not/);
        expect(message('e\u0301t\u00e9')).toMatch(/^The name `e\u0301t\u00e9` is not/);
    });

    it('is not what goes on after the letters of a keyword', () =>
    {
        for (const word of ['state', 'derived', 'store', 'form', 'effect', 'batch'])
        {
            for (const [name, read] of [[`${ word }\\u0061`, `${ word }a`], [`${ word }\u00e9`, `${ word }\u00e9`]] as const)
            {
                expect(found(page(`let ${ name } = 1;\n    ${ name } = 2;`, `<p>{ ${ read } }</p>`)), name).toEqual([]);
            }
        }
    });

    it('is not the member after one that is named like a keyword', () =>
    {
        expect(diagnoseModule(page('type Row = {\n        state\n        \u00e9tat: string;\n    };\n    const row: Row = { state: 1, \u00e9tat: \'x\' };', '<p>{ row.\u00e9tat }</p>'))).toEqual([]);
    });

    it('does not go past the value it stands in', () =>
    {
        expect(found(page('const store = 1;\n    state kept = store with { name: \'kept\' };', '<p>{ kept }</p>'))).toEqual([]);
    });

    it('may be any TypeScript takes where TypeScript declares it', () =>
    {
        expect(found(page('const caf\u00e9 = 1;\n    const \\u00e9cole = caf\u00e9 + 1;\n    function \u00e9t\u00e9(): number { return \u00e9cole; }', '<p>{ \u00e9t\u00e9() }</p>'))).toEqual([]);
    });
});

describe('a destructured prop', () =>
{
    const card = (pattern: string): string => `const key = 'a';\nexport component Card(${ pattern }: any)\n{\n    <b>{ v }</b>\n}\nexport const keys = [key];\n`;

    it.each([
        ['a computed key', '{ [key]: v }', '[key]'],
        ['a string in brackets', "{ ['a']: v }", "['a']"],
        ['a computed key with a default', '{ a, [key + a]: v = a }', '[key + a]'],
        ['a computed key of a nested pattern', '{ a: { [key]: v } }', '[key]'],
        ['a nested pattern under a computed key', '{ [key]: { v } }', '[key]'],
        ['a bigint key', '{ 3n: v }', '3n'],
        ['a list', '{ rows: [v] }', '[v]'],
        ['a list with a default', '{ rows: [, { v }] = [] }', '[, { v }]']
    ])('that no getter reads is refused where it stands: %s', (_what, pattern, at) =>
    {
        expect(found(card(pattern))).toEqual([['azeroth/unsupported-props-pattern', at]]);
    });

    it.each([['{ a, ...v }'], ['{ a: { b, ...v } }']])('of a rest element is refused at any depth: %s', (pattern) =>
    {
        expect(found(card(pattern))).toEqual([['azeroth/unsupported-props-rest', `${ pattern }: any`]]);
    });

    it('may stand under a name, a string or a number', () =>
    {
        for (const pattern of ['{ v }', '{ a: v }', "{ 'data-id': v }", '{ 3: v }', '{ pr\u00e9nom: { v } = {} }'])
        {
            expect(found(card(pattern)), pattern).toEqual([]);
        }
    });

    it('is told how it can be read', () =>
    {
        const message = (pattern: string): string => diagnoseModule(card(pattern))[0]!.message;
        expect(message('{ [key]: v }')).toMatch(/^`\[key\]` is not supported as the key .* read `props\[key\]`\.$/);
        expect(message('{ rows: [v] }')).toMatch(/^`\[v\]` is not supported .* read its entries, as in `rows\[0\]`\.$/);
    });
});

describe('a tag', () =>
{
    const NAMES = 'declare const Widget: (props?: { title?: unknown; onPick?: (row: { id: number }) => void; children?: unknown }) => HTMLElement;\n'
        + 'const Ui = { Widget }; const ui = Ui; const _ = Ui; const $ = Ui; const My$Widget = Widget; const My_Widget = Widget;\nvoid [ui, _, $, My$Widget, My_Widget];\n';
    const PLACES: Record<string, (tag: string) => string> = {
        'the root of a component': (tag) => `${ NAMES }export component App\n{\n    <${ tag } title="t">x</${ tag }>\n}\n`,
        'an element': (tag) => `${ NAMES }export component App\n{\n    <div>a<${ tag } title="t" onPick={ (row) => { void row; } } /></div>\n}\n`,
        'a hole': (tag) => `${ NAMES }export component App({ on }: { on: boolean })\n{\n    <div>{ on ? <${ tag } title="t" /> : null }</div>\n}\n`,
        'an attribute': (tag) => `${ NAMES }export component App\n{\n    <Widget title={ <${ tag } title="t" /> } />\n}\n`,
        'a statement': (tag) => `${ NAMES }export component App\n{\n    effect { console.log(<${ tag } title="t" />); }\n    <p>x</p>\n}\n`,
        'the options of a declaration': (tag) => `${ NAMES }export component App\n{\n    store page = { a: 1 } with { name: String(<${ tag } title="t" />) };\n    <p>{ String(page()) }</p>\n}\n`,
        'a default value of the parameter': (tag) => `${ NAMES }export component App(props: { view?: unknown } = { view: <${ tag } title="t" /> })\n{\n    <p>{ String(props.view) }</p>\n}\n`,
        'a function of the module': (tag) => `${ NAMES }export const row = (): unknown => <${ tag } title="t" />;\n`
    };

    it.each(Object.keys(PLACES))('that names nothing is refused, in %s', (where) =>
    {
        for (const tag of ['My-Widget', 'Ui.my-widget', 'my-lib.Widget', 'Ui..Widget', 'Ui.', 'Ui.1x', '$x', '_x', '__x', 'a$b', '$', '_'])
        {
            expect(found(PLACES[where]!(tag)), tag).toEqual([['azeroth/tag-name', `<${ tag }`]]);
        }
    }, 60_000);

    it.each(Object.keys(PLACES))('that names a component or an element is taken, in %s', (where) =>
    {
        for (const tag of ['Widget', 'Ui.Widget', 'ui.Widget', '_.Widget', '$.Widget', 'My$Widget', 'My_Widget', 'my-widget', 'x-', 'my_widget', 'h1', 'font-face', 'section'])
        {
            expect(found(PLACES[where]!(tag)).filter(([code]) => code === 'azeroth/tag-name'), tag).toEqual([]);
        }
    }, 60_000);

    it('says how a component and an element are named', () =>
    {
        const message = (tag: string): string => diagnoseModule(`component App { <${ tag } /> }`)[0]!.message;
        expect(message('My-Widget')).toMatch(/^<My-Widget> names no component: .* as in <my-widget>\.$/);
        expect(message('_x')).toMatch(/^<_x> is not a tag: .* A component starts with a capital letter\.$/);
    });

    it('that is refused hides no type error of the rest of its file', () =>
    {
        const errors = (tag: string, attributes = ''): string[] => checked(`const n: number = 'a';\nexport component App\n{\n    state k = 1;\n    <div>{ k.missing }<${ tag }${ attributes } />{ n.missing }</div>\n}\n`).map(([code]) => code);
        for (const tag of ['My-Widget', 'my-lib.Widget', '_x', '$x'])
        {
            expect(errors(tag), tag).toEqual(['azeroth/tag-name', '2322', '2339', '2339']);
        }
        // What a component that cannot be found makes of its attributes is told by its name. Its children are read without it.
        expect(errors('My-Widget', ' onPick={ (row) => { void row; } }')).toEqual(['azeroth/tag-name', '2322', '2339', '2339']);
        expect(errors('My-Widget', '><p>{ k.lost }</p></My-Widget><b')).toEqual(['azeroth/tag-name', '2322', '2339', '2339', '2339']);
        // TypeScript is not shown a name it cannot parse.
        expect(errors('Ui..Widget')).toEqual(['azeroth/tag-name', '2322', '2339', '2339']);
        // The name of an element is text to TypeScript, so a syntax error in the same file is another mistake.
        expect(checked('const n = ;\nexport component App { <_x /> }\n').map(([code]) => code)).toEqual(['azeroth/tag-name', '1109']);
    });

    it('that is refused is told once where its result meets a type, and where nothing else uses its first name', () =>
    {
        const USES: Record<string, (tag: string) => string> = {
            'a prop': (tag) => `component Row(props: { head: HTMLElement | null }) { <b>{ props.head }</b> }\nexport component App(props: { on: boolean }) { <Row head={ props.on ? <${ tag } /> : null } /> }\n`,
            'a variable': (tag) => `const list: HTMLElement[] = [<${ tag } />, <b>x</b>];\nexport component App { <p>{ list }</p> }\n`,
            'what a function returns': (tag) => `const view = (): HTMLElement => { return <${ tag } title="t">x</${ tag }>; };\nexport component App { <p>{ view() }</p> }\n`,
            'satisfies': (tag) => `export component App { const view = <${ tag } /> satisfies HTMLElement; <p>{ view }</p> }\n`,
            'a member': (tag) => `export component App { <p>{ (<${ tag } />).id }</p> }\n`,
            'a component that is rendered elsewhere': (tag) => `component Inner { <${ tag } /> }\nexport component App { const view: HTMLElement = Inner() as HTMLElement; <p>{ view }</p> }\n`,
            'the only use of a name': (tag) => `const Ui = { Card: 1 };\nexport component App { <p>{ <${ tag } /> }</p> }\n`
        };
        for (const [where, use] of Object.entries(USES))
        {
            for (const tag of ['Ui.my-card', 'Ui..Card'])
            {
                const source = `${ where === 'the only use of a name' ? '' : 'declare const Ui: { Card: unknown };\nvoid Ui;\n' }${ use(tag) }`;
                expect(found(source), where).toEqual([['azeroth/tag-name', `<${ tag }`]]);
            }
        }
    });

    it('that is refused is told once with a function for a child', () =>
    {
        expect(found(`${ NAMES }export component App\n{\n    <My-Widget>{ (row) => <li>{ String(row) }</li> }</My-Widget>\n}\n`)).toEqual([['azeroth/tag-name', '<My-Widget']]);
    });

    it('leaves the other mistakes of its element to their rules', () =>
    {
        expect(diagnoseModule('component App { <_x title="a" title="b" /> }').map(({ code }) => code)).toEqual(['azeroth/tag-name', 'azeroth/duplicate-attr']);
    });
});

it('markup in a default value of the parameter answers to the rules of all markup, and to none about names of the body', () =>
{
    const codes = (param: string): string[] => diagnoseModule(`let total = 1;\nexport component App(${ param }) { state k = 1; derived total = k; <p>{ total }</p> }\n`).map(({ code }) => code);
    expect(codes('props: { view?: unknown } = { view: <p onclick="x" title="a" title="b">x</p> }')).toEqual(['azeroth/reserved-event-name', 'azeroth/duplicate-attr']);
    expect(codes('{ view = <button onClick={ save() }>x</button> }: { view?: unknown }')).toEqual(['azeroth/handler-not-function']);
    expect(codes('props: { view?: unknown } = { view: [<b>x</b>, total = 2] }')).toEqual([]);
    expect(codes('{ view = 1, make = <T,>(v: T): T => v }: { view?: number; make?: <T>(v: T) => T }')).toEqual([]);
});
