// How a row of azeroth-tsc on TypeScript 7.1 may differ from the one golden.json holds from TypeScript 6: one rule per kind
// of relabels.json. A finding goes without a word in none of them: it goes with a file the config leaves out, which a
// warning then names, or the kind asks for the reason.
import type { Row } from './run.ts';

export type ProjectKind = 'refused' | 'answered' | 'config' | 'left out' | 'resolved' | 'more files' | 'bare' | 'named' | 'once' | 'place' | 'found' | 'reviewed';
export type ModuleKind = 'property' | 'place' | 'more' | 'fewer' | 'outcome' | 'syntax';

export interface ProjectRelabel
{
    id: string;
    kind: ProjectKind;
    reason?: string;
    row: Row;
}

export interface ModuleRelabel
{
    id: string;
    kind: ModuleKind;
    reason?: string;
    row: string[];
}

interface Finding
{
    file: string;
    at: string;
    severity: string;
    code: string;
    message: string;
}

const parsed = (row: Row): Finding[] => row.findings.map((finding) =>
{
    const [, file = '', at = '', severity = '', code = '', message = ''] = /^(?:(.+?)\((\d+,\d+)\): )?(error|warning)(?: (TS\d+))?: ([^]*)$/.exec(finding) ?? [];
    return { file, at, severity, code, message };
});

const same = (a: Finding, b: Finding): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The findings of `from` that `to` lacks, each counted. */
function lacking(from: readonly Finding[], to: readonly Finding[]): Finding[]
{
    const rest = [...to];
    return from.filter((finding) =>
    {
        const at = rest.findIndex((each) => same(each, finding));
        rest.splice(at < 0 ? rest.length : at, 1);
        return at < 0;
    });
}

const WARNING = /^\S+ leaves out \d+ \.azeroth file\(s\), which were not checked:/;
const isWarning = (finding: Finding): boolean => finding.file === '' && finding.severity === 'warning' && WARNING.test(finding.message);

/** Whether a row's warning names a file, or a folder it lies in, as left out. */
const leavesOut = (row: Row, file: string): boolean => parsed(row).filter(isWarning).some(({ message }) => message.split('\n').slice(1).some((line) =>
{
    const [, folder] = /^ {2}(.+\/) \(\d+/.exec(line) ?? [];
    return folder === undefined ? line.trim() === file : file.startsWith(folder);
}));

const aboutConfig = ({ file, severity }: Finding): boolean => severity === 'error' && (file === '' || file.endsWith('.json'));
const checked = (row: Row): number => Number(/(?:Checked|across) (\d+) file/.exec(row.other.join('\n'))?.[1] ?? 0);

/** What goes for another reason than being left out, and the errors that come. */
const changes = (before: Row, after: Row): { gone: Finding[]; come: Finding[] } => ({
    gone: lacking(parsed(before), parsed(after)).filter(({ file }) => !leavesOut(after, file)),
    come: lacking(parsed(after), parsed(before)).filter((finding) => !isWarning(finding))
});

/** Whether the longer message ends in the shorter one, however either is indented. */
const endsIn = (longer: string, shorter: string): boolean => longer.replace(/\s+/g, ' ').endsWith(shorter.replace(/\s+/g, ' '));

/** Whether a pair of rows differs only as its kind says. */
export const PROJECT_KINDS: Record<ProjectKind, (before: Row, after: Row) => boolean> = {
    // The run names no usable config or folder, or an option there is not: it says so and checks nothing.
    refused: (before, after) => after.exit === 1 && after.findings.length === 1 && ['TS5023', 'TS5058', 'TS5081', 'TS6044'].includes(parsed(after)[0]?.code ?? '') && checked(after) === 0 && checked(before) > 0,
    // The run ended in an exception, and answers now.
    answered: (before, after) => before.throws !== undefined && after.throws === undefined && changes(before, after).gone.length === 0,
    // Errors about the config or the program as a whole are printed and fail the run.
    config: (before, after) => after.exit === 1 && changes(before, after).gone.length === 0 && changes(before, after).come.length > 0 && changes(before, after).come.every(aboutConfig),
    // Components the config leaves out are named in a warning and not checked.
    'left out': (before, after) => parsed(after).some(isWarning) && changes(before, after).gone.length + changes(before, after).come.length === 0 && checked(after) < checked(before),
    // A module that was falsely called missing is found, and what that hid is reported.
    resolved: (before, after) =>
    {
        const { gone, come } = changes(before, after);
        return gone.length > 0 && gone.every(({ code }) => code === 'TS2307') && come.every(({ file }) => gone.some((each) => each.file === file));
    },
    // Files the run did not check before, whose errors come.
    'more files': (before, after) =>
    {
        const { gone, come } = changes(before, after);
        return checked(after) > checked(before) && gone.length === 0 && come.every((finding) => !aboutConfig(finding) && !parsed(before).some(({ file }) => file === finding.file));
    },
    // TypeScript 7 reports the reason a relation failed for by itself, without the sentence that stood over it.
    bare: (before, after) =>
    {
        const { gone, come } = changes(before, after);
        return gone.length > 0 && gone.length === come.length && gone.every((finding, i) => finding.file === come[i]?.file && finding.at === come[i].at && finding.code !== come[i].code && endsIn(finding.message, come[i].message));
    },
    // A message names a component as its author does.
    named: (before, after) => JSON.stringify(before) !== JSON.stringify(after) && JSON.stringify(before).replaceAll(".azeroth.ts'", ".azeroth'") === JSON.stringify(after),
    // One mistake is printed once.
    once: (before, after) => after.findings.length < before.findings.length && JSON.stringify([...new Set(before.findings)]) === JSON.stringify(after.findings),
    // The same error at another node.
    place: (before, after) =>
    {
        const { gone, come } = changes(before, after);
        return gone.length > 0 && gone.length === come.length && gone.every((finding, i) => finding.at !== come[i]?.at && same({ ...finding, at: '' }, { ...finding, ...come[i], at: '' }));
    },
    // Errors in checked files that were passed over, for the reason given.
    found: (before, after) => after.exit === 1 && changes(before, after).gone.length === 0 && changes(before, after).come.length > 0 && changes(before, after).come.every((finding) => !aboutConfig(finding) && finding.severity === 'error'),
    // Anything else, for the reason given.
    reviewed: () => true
};

const fails = (row: readonly string[]): boolean => row.some((line) => line.includes(') error '));
const without = (from: readonly string[], to: readonly string[]): string[] => from.filter((line) => !to.includes(line));
const owners = (row: readonly string[]): string => row.map((line) => line.replace(/^.*?\(\d+,\d+\) /, '')).sort().join('\n');
/** The file and line of a finding. */
const lineOf = (finding: string): string => finding.replace(/,\d+\) .*$/, '');
const isPlain = (finding: string): boolean => finding.endsWith(' error TypeScript');

/** The same for a recorded module, whose row holds only where each finding is and whose. */
export const MODULE_KINDS: Record<ModuleKind, (before: string[], after: string[]) => boolean> = {
    // A handler or a ref given an object literal in a branch is reported at the unknown property, further in the line, without
    // the contract's label.
    property: (before, after) => without(before, after).length > 0 && without(after, before).every(isPlain)
        && without(before, after).every((line) => / error (?:Event handler|Element ref)$/.test(line) && after.some((each) => isPlain(each) && lineOf(each) === lineOf(line))),
    // As many findings of each kind, at other nodes.
    place: (before, after) => before.length > 0 && owners(before) === owners(after) && without(before, after).length > 0,
    // One mistake gives more errors, or fewer, for the reason given; the module fails either way.
    more: (before, after) => fails(before) && after.length > before.length && without(before, after).length === 0,
    fewer: (before, after) => fails(after) && after.length < before.length && without(after, before).length === 0,
    // The module passes on one TypeScript and fails on the other, for the reason given.
    outcome: (before, after) => fails(before) !== fails(after),
    // The compiler itself names a syntax error in the braces of markup, on the line where TypeScript did. What TypeScript says of
    // that markup, and of a module that does not parse, goes.
    syntax: (before, after) => without(after, before).length > 0
        && without(after, before).every((line) => line.includes(' error Syntax error: ') && before.some((each) => isPlain(each) && lineOf(each) === lineOf(line)))
};

/** The kinds whose rule does not say why. */
export const REASONED: ReadonlySet<string> = new Set(['found', 'reviewed', 'fewer', 'outcome']);
