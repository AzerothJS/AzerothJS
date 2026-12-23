// @vitest-environment happy-dom
//
// `new` on a class that a state, a derived or a prop holds, as a component does that keeps a library it has loaded.
import { afterEach, describe, expect, it } from 'vitest';
import { compile, mainOf, MODES, open } from './page.ts';

const hook: { turn?: () => void } = {};

const app = (made: string): string => `class One
{
    public name = 'one';
    public constructor(public n = 0)
    {
    }
}
class Two extends One
{
    public override name = 'two';
}

component Child({ of, lib }: { of: typeof One; lib: { of: typeof One } })
{
    <b>{ new of().name } { new lib.of(1).n }</b>
}

export default component App()
{
    state Kept: typeof One = One;
    state lib = { of: One, nested: { of: One } };
    derived Chosen = lib.of;
    void [Child, Chosen, Kept];
    hook.turn = () => { Kept = Two; lib = { of: Two, nested: { of: Two } }; };

    <main>${ made }</main>
}
`;

afterEach(() => document.body.replaceChildren());

describe.each(MODES)('new after %s', (mode) =>
{
    it.each([
        ['a state', '{ new Kept().name }', 'one', 'two'],
        ['a state, with arguments', '{ new Kept(5).n }', '5', '5'],
        ['a state, without a list', '{ (new Kept).name }', 'one', 'two'],
        ['a member of one', '{ new lib.of().name }', 'one', 'two'],
        ['a member of a member', '{ new lib.nested.of().name }', 'one', 'two'],
        ['a member by its key', '{ new lib[\'of\']().name }', 'one', 'two'],
        ['one that is there for sure', '{ new Kept!().name }', 'one', 'two'],
        ['one in parentheses', '{ new (Kept)().name }', 'one', 'two'],
        ['a derived', '{ new Chosen().name }', 'one', 'two'],
        ['props by their names', '<Child of={ Kept } lib={ lib } />', '<b>one 1</b>', '<b>two 1</b>']
    ])('constructs %s', (_what, made, first, second) =>
    {
        const { host } = open(compile(app(made), { hook }), mode);
        expect(mainOf(host.innerHTML)).toBe(first);
        hook.turn?.();
        expect(mainOf(host.innerHTML)).toBe(second);
    });
});
