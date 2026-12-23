// @vitest-environment node
//
// TypeScript takes U+0085 and U+200B for space between tokens, JavaScript does not. The compiler reads them as TypeScript
// does and refuses them where they stand in code: they come in with pasted code and cannot be seen. The bundler has the
// last word on what is space, so it is asked here about every character the compiler takes for one.
import { describe, it, expect } from 'vitest';
import { transformWithOxc } from 'vite';
import { diagnoseModule } from '../src/diagnostics.ts';
import { generateModule } from '../src/codegen.ts';
import { generateVirtualCode } from '../src/project.ts';
import { isCodeWhitespace } from '../src/scanner.ts';

const CHARACTERS: [string, string][] = [['U+0085', '\u0085'], ['U+200B', '\u200b']];
const app = (body: string, markup = '<p>{ x }</p>', top = ''): string => `${ top }export component App\n{\n    ${ body }\n    ${ markup }\n}\n`;
const STATE = 'state x = 0;';

/** Code with an `@` wherever a space may stand between two tokens. */
const BETWEEN: Record<string, string> = {
    'a module': '@import@{@a@,@b@as@c@}@from@"./a"@;@type@Row@=@{@id@:@number@}@;@export@const@d@=@[@a@,@c@]@;@export@component@App@{@<p>x</p>@}@',
    'the head of a component': 'export@component@App@<@T@extends@string@>@(@props@:@{@a@?@:@T@}@)@{@<p>{@props@.@a@}</p>@}@',
    'declarations': app('@state@x@:@number@=@0@with@{@name@:@"x"@}@;@derived@y@=@x@+@1@;@form@z@[@]@=@{@a@:@""@}@;@state@q@with@{@name@:@"q"@}@;@derived@r@=@q@;@state@s@;@'),
    'an effect': app(`${ STATE }@effect@(@x@,@x@+@1@)@(@values@)@with@{@name@:@"e"@}@{@console@.@log@(@values@)@;@}@`),
    'keyword blocks': app(`${ STATE }@batch@{@x@=@1@;@}@untrack@{@x@;@}@effect@{@x@;@}@`),
    'a function': app('const@f@=@(@)@:@number@=>@{@state@x@=@1@;@return@x@;@}@;', '<p>{ f() }</p>'),
    'a generic arrow of a statement': app('const@f@=@<@T@,@>@(@v@:@T@)@=>@v@;', '<p>{ f(1) }</p>'),
    'a hole': app(STATE, '<p>{@x@}a{@x@>@1@?@"a"@:@null@}</p>'),
    'a generic arrow of a hole': app(STATE, '<p>{@(@<@T@>@(@v@:@T@)@=>@"x"@)@(@x@)@}</p>'),
    'the type parameters of an arrow in a hole': app(STATE, '<p>{ (<T@extends@{@a@:@1@}@>(v: T) => v.a)({ a: 1 }) }</p>'),
    'an attribute, a handler and a directive': app(STATE, '<p title={@x@+@1@} onClick={@(@)@=>@{@x@=@1@;@}@} class:on={@x@>@0@}>x</p>'),
    'a spread': app(STATE, '<p {@...@{@id@:@String@(@x@)@}@}>x</p>'),
    'a hole with nothing in it': app(STATE, '<p>{@}{ x }{@/* note */@}<b>{@}</b>{@}</p>'),
    'a fragment with an empty hole': app(STATE, '<>{@}<b>x</b>{@}</>'),
    'markup in a hole': app(STATE, '<p>{@x@?@<b title={@x@}>{@x@}{@}</b>@:@null@}</p>'),
    'markup in a component\'s attribute': app(STATE, '<Show when={@x@>@0@} fallback={<i>{@x@}</i>@}><b>b</b></Show>'),
    'markup of a statement': app(`${ STATE }@const@row@=@(@)@=>@<b>{@x@}</b>@;`, '<p>{ row() }</p>'),
    'a template': app(STATE, '<p>{ `a${@x@}b${@`${@x@}`@}` }</p>'),
    'a type argument': app(STATE, '<p>{ new@Map@<@string@,@number@>@(@)@.@size }</p>'),
    'a style section': app(STATE, '<p class="a">{ x }</p>', '@style@{ .a { color: red; } }@')
};

/** Text with an `@` wherever any character may stand. */
const INSIDE: Record<string, string> = {
    'markup text': app(STATE, '<p>@a@b { x }@ <b>@</b></p>'),
    'the text of an attribute': app(STATE, '<p title="@a@b@" data-id=\'@\'>{ x }</p>'),
    'a string': app('state x = "@a@b@" + \'@\';'),
    'a template': app(STATE, '<p>{ `@a@${ x }@b@${ `@${ x }@` }@` }</p>'),
    'a template with an escape before its brace': app(STATE, '<p>{ `\\${@x@}` + x }</p>'),
    'a comment': app('/*@*/ state /*@a@b@*/ x = 0; //@c@d@'),
    'a comment in a hole': app(STATE, '<p>{ x /*@a@b@*/ }{ /*@*/ }{ //@\n }</p>'),
    'a comment in type parameters': app(STATE, '<p>{ (<T /*@*/>(v: T) => "x")(x) }</p>'),
    'a string in type parameters': app(STATE, '<p>{ (<T extends "@a@">(v: T) => "x")("@a@") }</p>'),
    'a regular expression': app('state x = /@a@[@]@/.test("a");'),
    'a style section': app(STATE, '<p class="a">{ x }</p>', 'style { .a@b { content: "@a@"; } /*@*/ }\n'),
    'raw text': app(STATE, '<div><style>.a@ { }</style>{ x }</div>')
};

/** Whether the bundler reads a text, which the plugin hands to it as TypeScript. */
const bundles = (code: string): Promise<boolean> => transformWithOxc(code, 'App.azeroth', { lang: 'ts' }).then(() => true, () => false);

describe.each(CHARACTERS)('%s', (name, character) =>
{
    it.each(Object.entries(BETWEEN))('is read as a space and refused between the tokens of %s', (_where, form) =>
    {
        const source = form.replaceAll('@', character);
        const spaced = form.replaceAll('@', '\u2000');
        expect(generateVirtualCode(source).code).toBe(generateVirtualCode(spaced).code.replaceAll('\u2000', character));
        const places = [...source.matchAll(new RegExp(character, 'g'))].map(({ index }) => index);
        const found = diagnoseModule(source).filter(({ code }) => code === 'azeroth/invisible-character');
        expect(found.map(({ start }) => source.slice(0, start).split(character).length)).toEqual(places.map((_, i) => i + 1));
        expect(found.every(({ severity, start, end, message }) => severity === 'error' && source.slice(start, end) === character && message.includes(name))).toBe(true);
        expect(diagnoseModule(source)).toHaveLength(found.length + diagnoseModule(spaced).length);
        expect(() => generateModule(source, 'App.azeroth')).toThrow('azeroth/invisible-character: ');
    });

    it.each(Object.entries(INSIDE))('is text in %s, to the bundler as well', async (_where, form) =>
    {
        const source = form.replaceAll('@', character);
        expect(diagnoseModule(source)).toEqual(diagnoseModule(form.replaceAll('@', '')));
        expect(await bundles(generateModule(source, 'App.azeroth').code)).toBe(true);
    });

    it('is one finding for several in a row', () =>
    {
        const source = app(`state${ character.repeat(3) }x${ character }\n${ character }= 0;`);
        expect(diagnoseModule(source).map(({ start, end }) => source.slice(start, end))).toEqual([character.repeat(3), character, character]);
    });
});

it('adds nothing where neither stands', () =>
{
    expect(diagnoseModule(app('state\u2000x\u00a0= 0;'))).toEqual([]);
});

it('is a finding of its own right after what another finding ends with', () =>
{
    const source = `style { .a { color: red; } }\nstyle\u200b{ .b { color: red; } }\n${ app(STATE) }`;
    const found = diagnoseModule(source).map(({ code, start, end }) => [code, source.slice(start, end)]);
    expect(found).toEqual([['azeroth/style-section', 'style'], ['azeroth/invisible-character', '\u200b']]);
});

it('every character that is space to the compiler is one to the bundler, but the two that are refused', async () =>
{
    const spaces = Array.from({ length: 0x10000 }, (_, code) => String.fromCharCode(code)).filter(isCodeWhitespace);
    const refused = spaces.filter((space) => diagnoseModule(app(`const x =${ space }1;`)).length > 0);
    expect(refused).toEqual(CHARACTERS.map(([, character]) => character));
    for (const space of spaces)
    {
        // A module that is refused has no output, so the bundler is given the statement itself.
        const code = refused.includes(space) ? `const x =${ space }1;` : generateModule(app(`const x =${ space }1;`), 'App.azeroth').code;
        expect(await bundles(code), `U+${ space.charCodeAt(0).toString(16) }`).toBe(!refused.includes(space));
    }
});
