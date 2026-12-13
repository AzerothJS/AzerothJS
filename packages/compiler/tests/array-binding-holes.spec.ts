// @vitest-environment node
//
// An array binding pattern with holes (`const [, b] = pair`) binds only its named elements. TypeScript 6 parses a
// hole as an OmittedExpression and TypeScript 7 as a BindingElement with no name, so the reactive walk and the
// diagnostics scope must skip a nameless element and keep the names after it.
import { describe, it, expect } from 'vitest';
import { generateModule } from '../src/codegen.ts';
import { generateVirtualCode } from '../src/project.ts';
import { diagnoseModule } from '../src/diagnostics.ts';
import { traverseReactive } from '../src/walk.ts';
import { parseStatementsSlice } from '../src/ts-slice.ts';

const component = (body: string, markup: string): string =>
    `component App()\n{\n    state n = 1;\n    state pair = [1, 2];\n${ body }    ${ markup }\n}\n`;

describe('array binding holes in the reactive walk', () =>
{
    const events = (code: string): { reads: string[]; writes: string[] } =>
    {
        const seen = { reads: [] as string[], writes: [] as string[] };
        traverseReactive(parseStatementsSlice(code, 0).sourceFile, { names: new Set(['count', 'pair', 'total']), hasProps: false }, {
            read: (id) => seen.reads.push(id.text),
            write: (target) => seen.writes.push(target.text)
        });
        return seen;
    };

    it.each([
        ['const [, count] = pair; count;', ['pair']],
        ['const [a, , count] = pair; count + a;', ['pair']],
        ['let [count, ,] = pair; count = 1;', ['pair']],
        ['const [, ,] = pair; count;', ['pair', 'count']],
        ['const { a: [, count] } = pair; count;', ['pair']],
        ['const [, count = total] = pair; count;', ['total', 'pair']],
        ['const f = ([, count]) => count; f(pair);', ['pair']],
        ['for (const [, count] of pair) count;', ['pair']],
        ['try {} catch ([, count]) { count; }', []],
        ['const [[, count], , [x, , y]] = pair; count + x + y;', ['pair']],
        ['const [, ...count] = pair; count;', ['pair']],
        ['const f = () => count; const [, count] = pair;', ['pair']],
        ['function g() { if (pair) { var [, count] = pair; } return count; }', ['pair', 'pair']]
    ])('%s binds the names around its holes', (code, reads) =>
    {
        expect(events(code)).toEqual({ reads, writes: [] });
    });

    it('still reports the names a pattern does not bind', () =>
    {
        expect(events('count; const [, other] = pair;')).toEqual({ reads: ['count', 'pair'], writes: [] });
        expect(events('const f = () => count; const [other] = pair;')).toEqual({ reads: ['count', 'pair'], writes: [] });
        expect(events('function g() { if (pair) { var [other] = pair; } return count; }')).toEqual({ reads: ['pair', 'pair', 'count'], writes: [] });
        expect(events('const [, count] = pair; count = 2;')).toEqual({ reads: ['pair'], writes: [] });
        expect(events('const [other, , ] = pair; count = 2;')).toEqual({ reads: ['pair'], writes: ['count'] });
    });

    it('generateModule leaves a hole-bound local unrewritten', () =>
    {
        const after = generateModule(component('', '<button onClick={ () => { const [, n] = pair; console.log(n); } }>x</button>')).code;
        expect(after).toContain('const [, n] = pair(); console.log(n);');
        expect(after).not.toContain('console.log(n())');
        const middle = generateModule(component('', '<button onClick={ () => { const [a, , n] = pair; console.log(a, n); } }>x</button>')).code;
        expect(middle).toContain('const [a, , n] = pair(); console.log(a, n);');
        const parameter = generateModule(component('', '<ul>{ [pair].map(([, n]) => <li>{ n }</li>) }</ul>')).code;
        expect(parameter).toContain("[pair()].map(([, n]) => h('li', {  }, () => ( n )))");
    });

    it('diagnoseModule reads a write to a hole-bound name as a local write', () =>
    {
        const write = (pattern: string): string[] => diagnoseModule(`component App()\n{\n    state src = 1;\n    derived d = src * 2;\n    state pair = [1, 2];\n`
            + `    <button onClick={ () => { ${ pattern } d = 2; } }>x</button>\n}\n`).map((d) => d.code);
        expect(write('let [, d] = pair;')).toEqual([]);
        expect(write('let [x, , d] = pair;')).toEqual([]);
        expect(write('')).toEqual(['azeroth/assign-to-derived']);
    });
});

describe('array binding holes in the diagnostics scope', () =>
{
    const bindMessage = (source: string): string | undefined =>
        diagnoseModule(source).find((d) => d.code === 'azeroth/bind-target-not-reactive')?.message;

    it('a body local bound after a hole is a plain variable for bind:', () =>
    {
        const local = `component App()\n{\n    state pair = ['a', 'b'];\n    const [, value] = pair;\n    <input bind:value={ value } />\n}\n`;
        expect(bindMessage(local)).toContain('`value` is a plain variable');
        expect(() => generateModule(local)).toThrow('`value` is a plain variable');
        const nested = `component App()\n{\n    state obj = { a: ['x', 'y'] };\n    const { a: [, value] } = obj;\n    <input bind:value={ value } />\n}\n`;
        expect(bindMessage(nested)).toContain('`value` is a plain variable');
        expect(bindMessage(`component App()\n{\n    state pair = ['a', 'b'];\n    <input bind:value={ value } />\n}\n`)).toBeUndefined();
    });

    it('a callback parameter bound after a hole is a parameter for bind:', () =>
    {
        expect(bindMessage(`component App()\n{\n    state n = 'a';\n    <div>{ ([, n]: string[]) => <input bind:value={ n } /> }</div>\n}\n`))
            .toContain('`n` is a function parameter');
        expect(bindMessage(`component App()\n{\n    state n = 'a';\n    <div>{ ([m]: string[]) => <input bind:value={ n } /> }</div>\n}\n`)).toBeUndefined();
    });

    it('a row destructured through a nested hole still names its form field', () =>
    {
        const row = (pattern: string): string[] => diagnoseModule(`export default component C() { form rows[] = { qty: "0", tags: [] as string[] }; `
            + `<For each={rows.rows()} key={(r) => r.key} let={ row }><i>{(() => { const ${ pattern } = row; return String(qty); })()}</i></For> }`).map((d) => d.code);
        expect(row('{ tags: [, qty] }')).toEqual(['azeroth/row-name-collision']);
        expect(row('{ tags: [, other] }')).toEqual([]);
    });

    it('a module-level hole pattern that binds Show makes <Show> the module\'s own component', () =>
    {
        const source = (pattern: string): string => `const ${ pattern } = [0, (p: { when: boolean; children?: unknown }) => p.children];\n\n`
            + `component App()\n{\n    state on = true;\n    <Show when={ on }><p>x</p></Show>\n}\n`;
        const own = source('[, Show]');
        expect(diagnoseModule(own)).toEqual([]);
        expect(generateModule(own).code).toContain('return (Show({ get when() { return (on()); }');
        expect(generateModule(own).code).not.toContain('renderShow');
        expect(generateVirtualCode(own).code).not.toContain('declare const Show:');
        const builtin = source('[, Hide]');
        expect(generateModule(builtin).code).toContain('renderShow(Show, ');
        expect(generateVirtualCode(builtin).code).toContain('declare const Show:');
    });
});

describe('array binding holes the scoped and empty-pattern paths reach', () =>
{
    const events = (code: string): { reads: string[]; writes: string[] } =>
    {
        const seen = { reads: [] as string[], writes: [] as string[] };
        traverseReactive(parseStatementsSlice(code, 0).sourceFile, { names: new Set(['x', 'count', 'pair', 'total']), hasProps: false }, {
            read: (id) => seen.reads.push(id.text),
            write: (target) => seen.writes.push(target.text)
        });
        return seen;
    };

    it.each([
        ['const [, x] = __azSignal(0); x;', ['x']],
        ['const [, setX] = __azSignal(total); x;', ['total', 'x']],
        ['const [x, setX] = __azSignal(0); x;', ['x']]
    ])('a signal marker pattern %s keeps its reads', (code, reads) =>
    {
        expect(events(code)).toEqual({ reads, writes: [] });
    });

    it.each([
        ['const [{} = count] = pair;', ['count', 'pair']],
        ['const [[] = count, , x] = pair; x;', ['count', 'pair']],
        ['const [, {} = count] = pair;', ['count', 'pair']]
    ])('the default of an empty pattern element %s is still a read', (code, reads) =>
    {
        expect(events(code)).toEqual({ reads, writes: [] });
    });
});
