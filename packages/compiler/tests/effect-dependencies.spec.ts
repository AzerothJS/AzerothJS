// @vitest-environment happy-dom
//
// An effect's dependency list is split where TypeScript ends each expression: a comma between type arguments is not one
// between two dependencies, and a comment after a dependency takes in nothing of the code written around it.
import { describe, it, expect } from 'vitest';
import { stripTypeScriptTypes } from 'node:module';
import { generateModule } from '../src/codegen.ts';
import { generateVirtualCode } from '../src/project.ts';
import { splitTopLevelCommas } from '../src/lower-reactive.ts';
import * as runtime from 'azerothjs/internal';
import { render } from 'azerothjs';

const HELPERS = `type Pair<A, B> = [A, B] & { first: A };
const read = <T, U>(value: T & U): unknown => value;
`;
// The effect in the component's body, in a function of it, and in a function of the module.
const FORMS: Record<string, (deps: string) => string> = {
    'the body of a component': (deps) => page(`effect (${ deps }) { seen.push(count); }`),
    'a function of a component': (deps) => page(`const start = (): void => { effect (${ deps }) { seen.push(count); } }; start();`),
    'a function of the module': (deps) => `${ page('watching();') }function watching(): void { state count = 1; state other = 2; effect (${ deps }) { seen.push(count); } writeCount = () => { count += 1; }; }\n`
};
const page = (body: string): string => `${ HELPERS }let writeCount: () => void;
export default component Page()
{
    state count = 1;
    state other = 2;
    writeCount = () => { count += 1; };
    ${ body }
    <p>{ count + other }</p>
}
`;

/** The number of dependencies each effect was given, and the values its runs saw before and after a write. */
function watched(source: string): { lists: number[]; seen: number[] }
{
    const js = stripTypeScriptTypes(generateModule(source, 'Page.azeroth').code)
        .replace(/^import[^;]+;[ \t]*\r?\n?/gm, '')
        .replace(/^export\s+default\s+function/gm, 'function');
    const lists: number[] = [];
    const seen: number[] = [];
    const given: Record<string, unknown> = {
        ...runtime,
        seen,
        on: (deps: (() => unknown)[], ...rest: unknown[]) =>
        {
            lists.push(deps.length);
            return (runtime.on as (...args: unknown[]) => unknown)(deps, ...rest);
        }
    };
    const { Page, write } = new Function(...Object.keys(given), `${ js }\nreturn { Page, write: () => writeCount() };`)(...Object.values(given)) as { Page: () => HTMLElement; write: () => void };
    render(Page, document.createElement('div'));
    write();
    return { lists, seen };
}

describe.each(Object.entries(FORMS))('an effect in %s', (_where, form) =>
{
    it.each([
        ['a call with two type arguments', 'read<string, number>(other as never), count', 2],
        ['type arguments in type arguments', 'read<Map<string, number>, Set<string>>(other as never), count', 2],
        ['an assertion to a generic type', 'other as unknown as Pair<string, number>, count', 2],
        ['a generic function', '(<T, U>(one: T, two: U) => [one, two])(count, other)', 1],
        ['two comparisons', 'count < 9, count > 1', 2],
        ['commas in text and in a pattern', "'a, <b', /[,<]/, count", 3],
        ['a line comment after a dependency', 'other // the first, not the last\n, count // the last\n', 2],
        ['type arguments in a comment', 'other // read<string, number>\n, count', 2],
        ['a block comment and a comma at the end', 'other /* a, b */, count,', 2]
    ])('has one getter for each dependency: %s', (_what, deps, expected) =>
    {
        expect(watched(form(deps))).toEqual({ lists: [expected], seen: [1, 2] });
    });
});

describe('a dependency list', () =>
{
    it.each([
        ['with nothing between two commas', 'read<A, B>(one),, two', ['read<A, B>(one)', 'two']],
        ['that TypeScript cannot read', 'one < two three, four', ['one < two three', 'four']]
    ])('is split as any other: one %s', (_what, list, parts) =>
    {
        expect(splitTopLevelCommas(list)).toEqual(parts);
    });
});

describe('the projection of a dependency list', () =>
{
    it('holds the same expressions', () =>
    {
        const { code } = generateVirtualCode(FORMS['the body of a component']!('read<string, number>(other as never), count // last\n'));
        expect(code).toMatch(/on\(\[\(\) => \(read<string, number>\(other as never\)\), \(\) => \(count\)\]/);
    });
});
