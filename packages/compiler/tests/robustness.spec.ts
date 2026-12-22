// @vitest-environment node
//
// Compiler-robustness guarantees (v1 hardening pass): HTML void elements parse without a closing tag,
// pathological nesting fails with a LOCATED error (not a stack overflow), an unterminated literal is
// caught by the build's type-check gate (not emitted as silently-broken JS), and a reactive read inside
// a destructuring DEFAULT value is rewritten like any other read.
import { describe, it, expect } from 'vitest';
import { parseMarkup, CompileError, diagnoseModule, generateVirtualCode, typeCheckModuleTS } from '@azerothjs/compiler';
import { generateModule } from '../src/codegen.ts';

describe('HTML void elements', () =>
{
    it('parse without a closing tag (`<input>`, `<br>`, `<img>`, `<hr>`)', () =>
    {
        for (const tag of ['<input type="text">', '<br>', '<img src="x">', '<hr>'])
        {
            expect(() => parseMarkup(tag, 0)).not.toThrow();
        }
    });

    it('a void element inside a parent does not swallow the parent close', () =>
    {
        const { node } = parseMarkup('<div><br><span>hi</span></div>', 0);
        expect(node.kind).toBe('element');
        // div has br + span as children, both parsed correctly
        expect((node as { children: unknown[] }).children.length).toBe(2);
    });

    it('the self-closing form still works (`<br/>`)', () =>
    {
        expect(() => parseMarkup('<br/>', 0)).not.toThrow();
    });

    it('codegen serializes a void element with no closing tag', () =>
    {
        const code = generateModule('component A { <br/> }').code;
        expect(code).toContain('br');
    });
});

describe('pathological input does not crash the compiler', () =>
{
    it('very deep nesting throws a located CompileError, not a RangeError', () =>
    {
        const deep = '<div>'.repeat(4000) + '</div>'.repeat(4000);
        let err: unknown;
        try
        {
            parseMarkup(deep, 0);
        }
        catch (e)
        {
            err = e;
        }
        expect(err).toBeInstanceOf(CompileError);
        expect(err).not.toBeInstanceOf(RangeError);
        expect((err as CompileError).offset).toBeGreaterThan(0);
    });
});

describe('a mistake in nested markup', () =>
{
    const component = (body: string): string => `// a line above\ncomponent App\n{\n    state q = 1;\n    ${ body }\n}\n`;
    const wrong = '<p>text</b>';

    /** The mistake the build and the compiler's own rules name in a source that does not parse. */
    function failure(source: string): { message: string; offset: number }
    {
        const [built, found] = [(text: string) => generateModule(text, 'App.azeroth'), diagnoseModule].map((read) =>
        {
            try
            {
                read(source);
            }
            catch (error)
            {
                expect(error).toBeInstanceOf(CompileError);
                return { message: (error as CompileError).message, offset: (error as CompileError).offset };
            }
            throw new Error('The source parses.');
        });
        expect(found).toEqual(built);
        return built!;
    }

    it.each([
        ['a hole', component(`<div>{ q ? (${ wrong }) : null }</div>`)],
        ['a hole beside a declaration', component(`<div>{ (() => { state open = 1; return (${ wrong }); })() }</div>`)],
        ['a hole in a hole', component(`<div>{ q ? (<i>{ q ? (${ wrong }) : null }</i>) : null }</div>`)],
        ['an attribute', component(`<Card view={ () => (${ wrong }) } />`)],
        ['a block in a handler', component(`<div onClick={ () => { batch { show(${ wrong }); } } }>x</div>`)],
        ['a hole in a function', component(`const row = () => (<div>{ q ? (${ wrong }) : null }</div>);\n    <p>x</p>`)],
        ['a hole in a declaration', component(`derived view = (<div>{ q ? (${ wrong }) : null }</div>);\n    <p>x</p>`)],
        ['a hole in an option', component(`form login = { name: '' } with { onSubmit: () => show(<i>{ q ? (${ wrong }) : null }</i>) };\n    <p>x</p>`)],
        ['a hole at module scope', `// a line above\nexport const row = (q: boolean) => (<div>{ q ? (${ wrong }) : null }</div>);\ncomponent App { <p>x</p> }\n`]
    ])('is reported where it is, in %s', (_where, source) =>
    {
        for (const read of [(text: string) => generateModule(text, 'App.azeroth'), diagnoseModule, generateVirtualCode])
        {
            let error: unknown;
            try
            {
                read(source);
            }
            catch (thrown)
            {
                error = thrown;
            }
            expect(error).toBeInstanceOf(CompileError);
            // The parser reports a wrong closing tag after its name.
            expect(source.slice(0, (error as CompileError).offset)).toMatch(/text<\/b$/);
        }
    });

    it.each([
        ['a component', component('<section><p>text</p>'), '<section>'],
        ['a function', component('const row = () => (<section><p>text</p>);\n    <b>x</b>'), '<section>'],
        ['a fragment', component('<><p>text</p>'), '<>'],
        ['a type assertion, which markup does not allow', component('const n = <number>q;'), '<number>']
    ])('is reported where the tag opens when it is never closed, in %s', (_where, source, tag) =>
    {
        for (const read of [(text: string) => generateModule(text, 'App.azeroth'), diagnoseModule])
        {
            let error: unknown;
            try
            {
                read(source);
            }
            catch (thrown)
            {
                error = thrown;
            }
            expect((error as CompileError).message).toMatch(/^Unclosed /);
            expect((error as CompileError).offset).toBe(source.indexOf(tag));
        }
    });

    // [where, the markup, the element left open, the text before it]
    it.each([
        ['a list', '<ul>{ xs.map((x) => <li>{ x }) }</ul>', '<li>', '=> '],
        ['a condition', '<div>{ q ? (<section><p>text</p>) : null }</div>', '<section>', '? ('],
        ['a hole in a hole', '<div>{ q ? (<ul>{ xs.map((x) => <li>{ x }) }</ul>) : null }</div>', '<li>', '=> '],
        ['an attribute', '<Card view={ () => (<section>text) } />', '<section>', '() => ('],
        ['a spread', '<Card { ...{ view: <section>text } } />', '<section>', 'view: '],
        ['the second of two', '<div>{ q && <b>x</b> }{ q && <i>x }</div>', '<i>', '</b> }{ q && '],
        ['the other of two choices', '<div>{ q ? <b>x</b> : <i>x }</div>', '<i>', ' : '],
        // The element left open takes the closing tag of the one around it, which has the same name.
        ['a div in a div', '<div>{ q && <div>text }</div>', '<div>', 'q && '],
        ['a branch of a branch', '<main><Show when={ q }>{ () => <Show when={ s }>{ () => <p>text }</Show> }</Show></main>', '<p>', 's }>{ () => '],
        ['an attribute in a div of a branch', '<Show when={ q }>{ () => <div><Card view={ <div><b>text</b> } /><p>text</p></div> }</Show>', '<div>', 'view={ '],
        ['no hole at all', '<svg viewBox="0 0 8 8"><path d="M0 0h8" />', '<svg>', '{\n    state q = 1;\n    ']
    ])('is reported at the element left open in %s', (_where, markup, tag, before) =>
    {
        // The rest of the file, which the open element takes in, is not at fault.
        for (const rest of ['', '// a comment\n', 'component Other { <p>{ 1 }</p> }\n', 'component Other { <label>text<br><b>text</b></label> }\n', 'export const names = new Map<string, string>();\n'])
        {
            const source = component(markup) + rest;
            expect(failure(source), rest).toEqual({ message: `Unclosed ${ tag }: expected a closing ${ tag.replace('<', '</') }`, offset: source.indexOf(before) + before.length });
        }
    });

    it.each([
        ['the element around a right hole', '<div>{ q && <b>x</b> }<Card view={ () => <i>x</i> } /></span>', 'Mismatched closing tag: expected </div> but found </span>', '</span'],
        ['the element around a generic function', '<div>{ pick(<T,>(v: T) => v) }</span>', 'Mismatched closing tag: expected </div> but found </span>', '</span'],
        // A <link> takes children in SVG and none in HTML.
        ['an element beside a right hole of its namespace', '<svg>{ q && <link>x</link> }<g></svg>', 'Mismatched closing tag: expected </g> but found </svg>', '</svg'],
        ['the first of two', '<div>{ q && <b>x</i> }{ q && <u>x</s> }</span>', 'Mismatched closing tag: expected </b> but found </i>', '</i'],
        ['a fragment\'s closing tag', '<div><b>x</></div>', 'Mismatched closing tag: expected </b> but found </>', '</'],
        ['a closing tag without a name', '<div><b>x</1></div>', 'Expected a closing </b>', '</'],
        ['a type assertion, which markup does not allow', '<div>{ pick(<string | number>q) }</div>', 'Expected an attribute name here, e.g. `class` or `onClick`.', '<string '],
        ['a fragment closed by a tag', '<div><>x</b></div>', 'Mismatched closing tag: expected </> but found </b>', 'x</b'],
        ['a tag after an attribute read in the namespace of its place', '<svg><Card view={ <link>x</link> } /><g></svg>', 'Mismatched closing tag: expected </g> but found </svg>', '<g></svg'],
        ['the same after a spread', '<svg><Card { ...{ view: <link>x</link> } } /><g></svg>', 'Mismatched closing tag: expected </g> but found </svg>', '<g></svg'],
        // An attribute without its closing brace or quote takes in what follows.
        ['a missing brace', '<section><button onClick={ () => q++ >Add</button><p>{ q }</p></section>', 'Unclosed opening tag <button>: expected a \'>\'', '<section>'],
        ['a missing brace in a hole', '<ul>{ xs.map((x) => <li title={ x>{ x }</li>) }</ul>', 'Unclosed opening tag <li>: expected a \'>\'', '(x) => '],
        ['a missing brace in a component\'s attribute', '<Card view={ <b title={ q>x</b> } />', 'Unclosed opening tag <b>: expected a \'>\'', 'view={ '],
        ['a missing bracket', '<div><p title="x" <b>x</b></div>', 'Unclosed opening tag <p>: expected a \'>\'', '<div>']
    ])('is reported where it is: %s', (_what, markup, message, before) =>
    {
        const source = component(markup);
        expect(failure(source)).toEqual({ message, offset: source.indexOf(before) + before.length });
    });

    it('looks only for the markup inside an expression', () =>
    {
        // A <br> is void in HTML and needs a closing tag in SVG.
        const source = component('<svg>{ q && <g>x</g> }</g>') + 'component Other { <p>a<br>b</p> }\n';
        expect(failure(source).message).toBe('Mismatched closing tag: expected </svg> but found </g>');
    });

    it('is read in the namespace of the markup', () =>
    {
        expect(() => parseMarkup('<a><link>x</link><b>x</i></a>', 0, 'svg')).toThrow('Mismatched closing tag: expected </b> but found </i>');
    });

    it('is none where text holds a brace', () =>
    {
        expect(generateModule(component('<div>a } b{ q && <b>c } d</b> }</div>'), 'App.azeroth').code).toContain('a } b');
    });

    it('keeps what the error says of itself when it is placed in the source', () =>
    {
        const error = new CompileError('Unclosed <p>', 3);
        error.committed = true;
        error.depthExceeded = true;
        expect(error.from(10)).toMatchObject({ message: 'Unclosed <p>', offset: 13, committed: true, depthExceeded: true });
    });
});

describe('the build gate rejects broken syntax', () =>
{
    it('an unterminated string is reported as a located syntax error', () =>
    {
        const diags = typeCheckModuleTS('component A { state x = "abc; }');
        const syntax = diags.filter((d) => d.code === 'azeroth/syntax');
        expect(syntax.length).toBeGreaterThan(0);
        expect(syntax[0]!.start).toBeGreaterThanOrEqual(0);
    });

    it('well-formed source produces no syntax diagnostics', () =>
    {
        const diags = typeCheckModuleTS('component A { state x = 1; <p>{x}</p> }');
        expect(diags.filter((d) => d.code === 'azeroth/syntax')).toHaveLength(0);
    });
});

describe('reactive rewrite covers destructuring defaults', () =>
{
    it('a state read in a destructuring default value is rewritten to a getter call', () =>
    {
        const code = generateModule('component A {\n  state x = 1;\n  derived d = (({ a = x }) => a)();\n  <p>{d}</p>\n}').code;
        expect(code).toMatch(/a = x\(\)/);
    });
});
