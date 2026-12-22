// How a TypeScript 7 row may differ from the TypeScript 6 row golden.json holds: one rule per kind of relabels.json.
import type { Finding } from './findings.ts';

/** A reviewed difference: the TypeScript 7 row, and why it differs where its kind does not say or the outcome changes. */
export interface Relabel
{
    id: string;
    kind: 'message' | 'reviewed' | 'once' | 'place' | 'property' | 'enforced' | 'syntax' | 'overload' | 'compiler' | 'outcome';
    reason?: string;
    row: Finding[];
}

const EXCESS = 'Object literal may only specify known properties';
const OVERLOAD = 'No overload matches this call';

const at = ([code, start, end]: Finding): string => `${ code } ${ start } ${ end }`;
const key = (finding: Finding): string => JSON.stringify(finding);

/** The findings of `from` that `to` lacks. */
const lacking = (from: Finding[], to: Finding[]): Finding[] => from.filter((finding) => !to.some((each) => key(each) === key(finding)));

// Runs of whitespace as one space, except inside a quoted string literal.
const collapse = (text: string): string => text.split(/("[^"]*")/).map((part, i) => (i % 2 === 1 ? part : part.replace(/\s+/g, ' '))).join('').trim();
// The spelling suggestion TypeScript ends a message with; outside Latin script TypeScript 7 offers one in other cases.
const plain = (message: string): string => collapse(message.replace(/^[A-Z][^:]*: /, '')).replace(/ Did you mean (?:to write )?'.+?'\?$/, '');
const sortUnions = (text: string): string => text.replace(/"[^"|&]*"(?: \| "[^"|&]*")+/g, (union) => union.split(' | ').sort().join(' | '));
const elided = (text: string): string => text.replace(/and \d+ more/g, 'and N more');

/** TypeScript 6 put sentences before the message, a string union prints in another order, or an elided count follows the lib. */
export function reworded(classic: string, live: string): boolean
{
    const [before, after] = [plain(classic), plain(live)];
    return before.endsWith(` ${ after }`) || sortUnions(before) === sortUnions(after) || elided(before) === elided(after);
}

/** The finding of `row` a finding stands for: at its place, with its message or one reworded. */
const standsFor = (row: Finding[], finding: Finding): boolean => row.some((each) => at(each) === at(finding) && reworded(each[3], finding[3]));

const samePlaces = (before: Finding[], after: Finding[]): boolean => before.map(at).join() === after.map(at).join();

/** Whether a row pair differs only as its kind says. */
export const KINDS: Record<Relabel['kind'], (before: Finding[], after: Finding[]) => boolean> =
{
    // A message loses its first sentences, or prints a union or an elided count otherwise.
    message: (before, after) => samePlaces(before, after) && after.every((finding) => standsFor(before, finding)),
    // Any other change of wording, for the reason given.
    reviewed: samePlaces,
    // As many failures, reported at other nodes, for the reason given.
    place: (before, after) => !samePlaces(before, after) && before.map(([code]) => code).join() === after.map(([code]) => code).join(),
    // Two checks failed at one place with one message, which TypeScript 7 reports once.
    once: (before, after) => after.length < before.length && after.every((finding) => standsFor(before, finding)) && before.every((finding) => after.some((each) => at(each) === at(finding))),
    // A handler or ref given an object literal in a branch is reported at the unknown property, not over the value.
    property: (before, after) =>
    {
        const [gone, come] = [before.filter((finding) => !standsFor(after, finding)), after.filter((finding) => !standsFor(before, finding))];
        return come.length > 0 && gone.every(([code]) => code === 'azeroth/handler-type' || code === 'azeroth/ref-type')
            && come.every(([code, start, end, message]) => code === 'azeroth/prop-type' && message.includes(EXCESS) && gone.some((finding) => finding[1] <= start && end <= finding[2]));
    },
    // An unknown property TypeScript 6 reported under a code the check does not enforce now fails it.
    enforced: (before, after) => after.length > before.length && before.every((finding) => after.some((each) => at(each) === at(finding)))
        && after.filter((finding) => !before.some((each) => at(each) === at(finding))).every(([code, , , message]) => code === 'azeroth/prop-type' && message.includes(EXCESS)),
    // TypeScript 7 reads the input differently: only syntax findings change.
    syntax: (before, after) => [...lacking(before, after), ...lacking(after, before)].every(([code]) => code === 'azeroth/syntax'),
    // A call no overload matches is described by its last overload, at that overload's argument, and still reported.
    overload: (before, after) => after.length >= before.length && [...lacking(before, after), ...lacking(after, before)].every(([, , , message]) => message.includes(OVERLOAD)),
    // The compiler places an error better than it did, or reports one it dropped, for the reason given; none is lost.
    compiler: (before, after) => after.length > 0 && after.length >= before.length,
    // The check passes where it failed or fails where it passed, for the reason given; the spec lists these entries.
    outcome: () => true
};
