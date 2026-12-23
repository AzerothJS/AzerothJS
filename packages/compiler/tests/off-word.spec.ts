// @vitest-environment node
//
// `translate={ code && 'no' }` is "no" for a `code` that is false as well, because false is written as that word. The rule
// reports it where the condition is a boolean by its shape or by its declaration. `name && 'no'` writes nothing for no name,
// so a condition of any other type, or of one that cannot be told here, is left alone.
import { describe, it, expect } from 'vitest';
import { lintSource } from '@azerothjs/compiler';

const TYPES = `
interface TermProps { code: boolean; maybe?: boolean; name?: string; kind: string; names: string[]; term: { code: boolean } }
type Flags = { code: boolean };
`;

/** The source that each finding of the rule points at. */
function found(source: string): string[]
{
    return lintSource(source).filter(({ code }) => code === 'azeroth/off-either-way').map(({ start, end }) => source.slice(start, end));
}

/** Markup in a component with props of every kind, a state and two derived values. */
const inTerm = (markup: string): string => `${ TYPES }component Term(props: TermProps)
{
    state on = true;
    state label = '';
    derived plain = props.kind === 'code';
    derived size = props.names.length;
    <main>${ markup }</main>
}`;

describe('a condition that picks the word for off', () =>
{
    it.each([
        "translate={ props.code && 'no' }", 'translate={ props.maybe && "no" }', "spellcheck={ on && 'false' }", "autocorrect={ plain && 'off' }",
        "draggable={ !props.name && 'false' }", "contentEditable={ props.kind === 'x' && `false` }", "writingsuggestions={ (size > 3) && ('false') }",
        "translate={ props.code && props.name && 'no' }", "translate={ props.name && plain && 'no' }", "translate={ (props.name || plain) && 'no' }", "translate={ (props.code ?? props.name) && 'no' }",
        "translate={ Boolean(props.name) && 'NO' }", "translate={ props.name ? 'no' : false }", "translate={ props.name ? false : 'no' }",
        "translate={ (props.name as boolean) && 'no' }", "translate={ props.code && ('no' as const) }", "translate={ (props.code && 'no') as 'no' }",
        "translate={ (props.code && 'no')! }", "translate={ props.code && ('no' satisfies string) }"
    ])('<p %s> is reported', (given) =>
    {
        expect(found(inTerm(`<p ${ given }>x</p>`))).toEqual([given]);
    });

    it.each([
        // A condition that is no boolean, or may be none.
        "translate={ props.name && 'no' }", "translate={ label && 'no' }", "translate={ size && 'no' }", "translate={ props.term && 'no' }", "translate={ props.term.code && 'no' }",
        "translate={ (plain || props.name) && 'no' }", "translate={ other() && 'no' }", "translate={ -size && 'no' }", "translate={ (props.name as string) && 'no' }",
        // Another word, or no word at all when the condition does not hold.
        "translate={ props.code && 'yes' }", "translate={ props.code ? 'no' : undefined }", "translate={ props.code ? 'no' : 'no' }", 'translate={ props.code ? false : false }',
        "translate={ props.code && 'no' || undefined }", 'translate={ false }',
        'translate={ props.code }', 'translate', 'translate="no"',
        // An attribute for which false is no word, and ARIA, for which it always was one.
        "autocomplete={ props.code && 'off' }", "hidden={ props.code && 'false' }", "title={ props.code && 'no' }", "aria-hidden={ props.code && 'false' }"
    ])('<p %s> is not', (given) =>
    {
        expect(found(inTerm(`<p ${ given }>x</p>`))).toEqual([]);
    });

    it('says what is written and what to write', () =>
    {
        const [warning] = lintSource(inTerm("<p translate={ props.code && 'no' }>x</p>"));
        expect(warning?.message).toBe("`translate={ props.code && 'no' }` is \"no\" whether its condition holds or not: `false` is written as that word on this attribute. "
            + "For no attribute write `translate={ props.code ? 'no' : undefined }`.");
        const [other] = lintSource(inTerm("<p spellcheck={ props.name\n    ? false : 'false' }>x</p>"));
        expect(other?.message).toContain("write `spellcheck={ props.name ? undefined : 'false' }`");
    });

    it('reads the props of a pattern and of a type written in place or under a name', () =>
    {
        const given = "translate={ code && 'no' }";
        const term = (param: string): string[] => found(`${ TYPES }component Term(${ param }) { <p ${ given }>x</p> }`);
        expect(term('{ code }: TermProps')).toEqual([given]);
        expect(term('{ name, maybe: code }: TermProps')).toEqual([given]);
        expect(term('{ code }: Flags')).toEqual([given]);
        expect(term('{ code }: { code: true | false | undefined }')).toEqual([given]);
        expect(term('{ code = false }')).toEqual([given]);
        expect(term('{ name: code }: TermProps')).toEqual([]);
        expect(term('{ code }: Imported')).toEqual([]);
        expect(term("{ code }: { code?: 'a' | 'b' }")).toEqual([]);
        expect(term('{ code }')).toEqual([]);
        expect(found(`component Term(p: { code: boolean }) { <p translate={ p.code && 'no' }>x</p> }`)).toHaveLength(1);
        expect(found(`component Term(props) { <p translate={ props.code && 'no' }>x</p> }`)).toEqual([]);
    });

    it('looks into branches, rows and holes, and minds a name that stands for something else there', () =>
    {
        const known = "translate={ props.code && 'no' }";
        const shaped = "translate={ !props.name && 'no' }";
        expect(found(inTerm(`<Show when={ on }><p ${ known }>x</p></Show>`))).toEqual([known]);
        expect(found(inTerm(`<For each={ props.names } key={ (n) => n } let={ n }><p ${ known }>{ n }</p></For>`))).toEqual([known]);
        expect(found(inTerm(`{ props.name ? <p ${ known }>x</p> : <b ${ shaped }>y</b> }`))).toEqual([known, shaped]);
        expect(found(inTerm(`<Show when={ on } fallback={ <p ${ shaped }>x</p> }>y</Show>`))).toEqual([shaped]);

        const row = "translate={ on && 'no' }";
        expect(found(inTerm(`<For each={ props.names } key={ (n) => n } let={ on }><p ${ row }>x</p></For>`))).toEqual([]);
        expect(found(inTerm(`{ props.names.map((on) => <p ${ row }>x</p>) }`))).toEqual([]);
        expect(found(inTerm(`{ on ? props.names.map((on) => <p ${ row }>x</p>) : null }`))).toEqual([]);
        expect(found(inTerm("{ props.code ? <p translate={ label.code && 'no' }>x</p> : null }"))).toEqual([]);
        expect(found(`const term = (open: boolean) => <p translate={ !open && 'no' }>x</p>;`)).toEqual(["translate={ !open && 'no' }"]);
    });

    it('leaves elements alone that define their own attributes, and components', () =>
    {
        expect(found(inTerm("<x-card translate={ props.code && 'no' }>x</x-card>"))).toEqual([]);
        expect(found(inTerm("<svg translate={ props.code && 'no' }></svg>"))).toEqual([]);
        expect(found(inTerm("<Card translate={ props.code && 'no' } />"))).toEqual([]);
        expect(found(inTerm(`<p title={ "translate={ props.code && 'no' }" }>x</p>`))).toEqual([]);
    });
});
