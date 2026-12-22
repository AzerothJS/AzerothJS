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
