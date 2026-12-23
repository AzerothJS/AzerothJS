// @vitest-environment node
//
// What a declared name is written as: the letters a to z and A to Z, digits, `_` and `$`, without escapes. Both checkers
// name a mistake once, where it stands, and nothing of the code that uses the name.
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
        'the name of a shown value': (n, r) => page('const user = { id: 1 };', `<Show when={ user } let={ ${ n } }><b>{ ${ r }.id }</b></Show>`)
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
