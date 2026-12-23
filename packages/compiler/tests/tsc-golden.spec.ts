// @vitest-environment node
//
// What azeroth-tsc prints over a fixed set of projects. Each project of fixtures/tsc-golden/cases.ts gives the exit code
// and the whole text golden.json holds; the type-check golden's recorded modules, checked as one project, have their
// findings where it says, each TypeScript's, one of the projection's two contracts' or the compiler's own. golden.json
// holds the answers on TypeScript 6, the engine every project ran azeroth-tsc on before it moved to TypeScript 7.1;
// relabels.json lists each row that differs since, with the kind of its difference (relabels.ts).
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseArgs, runTsc } from '../src/check/tsc.ts';
import { cases } from './fixtures/tsc-golden/cases.ts';
import { MODULE_KINDS, PROJECT_KINDS, REASONED, type ModuleRelabel, type ProjectRelabel } from './fixtures/tsc-golden/relabels.ts';
import { recordedModules, runCase, runModules, startServers, type Row } from './fixtures/tsc-golden/run.ts';

const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/tsc-golden/${ name }`, import.meta.url), 'utf8'));
const golden = fixture('golden.json') as { typescript: string; projects: Record<string, Row>; modules: Record<string, string[]> };
const relabels = fixture('relabels.json') as { projects: ProjectRelabel[]; modules: ModuleRelabel[] };
const project = new Map(relabels.projects.map((relabel) => [relabel.id, relabel.row]));
const module = new Map(relabels.modules.map((relabel) => [relabel.id, relabel.row]));
const tsc = { runTsc, parseArgs };

describe('the azeroth-tsc golden', () =>
{
    beforeAll(() => startServers(tsc), 60_000);

    it('holds one TypeScript 6 row for each project and each recorded module', () =>
    {
        expect(golden.typescript).toMatch(/^6\./);
        expect(Object.keys(golden.projects)).toEqual(Object.keys(cases));
        expect(Object.keys(golden.modules)).toEqual(recordedModules().map((entry) => entry.id));
    });

    it('holds canaries that report only when lib.dom and the azerothjs types are read', () =>
    {
        for (const row of [golden.projects['canary:lib-dom'], project.get('canary:lib-dom') ?? golden.projects['canary:lib-dom']])
        {
            expect(row?.findings.join('\n')).toContain('(event: PointerEvent) =>');
        }
        for (const row of [golden.projects['canary:azerothjs'], project.get('canary:azerothjs')])
        {
            expect(row?.findings.join('\n')).toContain('ForProps<number>');
        }
    });

    it('relabels a row once, only as its kind says, and with a reason where the kind gives none', () =>
    {
        const wrong = [
            ...relabels.projects.filter(({ id, kind, row }) => golden.projects[id] === undefined || JSON.stringify(golden.projects[id]) === JSON.stringify(row) || !PROJECT_KINDS[kind](golden.projects[id], row)),
            ...relabels.modules.filter(({ id, kind, row }) => golden.modules[id] === undefined || JSON.stringify(golden.modules[id]) === JSON.stringify(row) || !MODULE_KINDS[kind](golden.modules[id], row)),
            ...[...relabels.projects, ...relabels.modules].filter(({ kind, reason }) => REASONED.has(kind) !== (reason !== undefined && reason !== ''))
        ];
        expect(wrong.map(({ id, kind }) => `${ id } ${ kind }`)).toEqual([]);
        expect([project.size, module.size]).toEqual([relabels.projects.length, relabels.modules.length]);
    });

    const row = (...findings: string[]): Row =>
    {
        const files = findings.some((each) => / files:3$/.test(each)) ? 3 : 2;
        const errors = findings.map((each) => each.replace(/ files:3$/, ''));
        const failing = errors.filter((each) => /(?:^|: )error/.test(each)).length;
        return { exit: failing > 0 ? 1 : 0, findings: errors, other: [failing > 0 ? `Found ${ failing } error(s) across ${ files } file(s) (${ files } .azeroth, 0 .ts).` : `Checked ${ files } file(s) (${ files } .azeroth, 0 .ts); no type errors.`] };
    };
    const [a, b] = ["a.azeroth(1,2): error TS2322: Type 'A' is not assignable to type 'B'.\n  Property 'b' is missing in type 'A'.", 'b.azeroth(3,4): error TS2307: Cannot find module "./c".'];
    const bare = "a.azeroth(1,2): error TS2741: Property 'b' is missing in type 'A'.";
    const config = 'tsconfig.json(1,2): error TS5025: Unknown compiler option.';
    const leavesOut = (...entries: string[]): string => `warning: tsconfig.json leaves out ${ entries.length } .azeroth file(s), which were not checked:\n${ entries.map((each) => `  ${ each }`).join('\n') }`;
    const nothing: Row = { exit: 1, findings: ["error TS5058: The specified path does not exist: 'x'."], other: ['Found 1 error(s) across 0 file(s) (0 .azeroth, 0 .ts).'] };
    const smaller = (given: Row): Row => ({ ...given, other: given.other.map((line) => line.replace(/ 2 file/, ' 1 file')) });

    // Each kind over pairs it is for and pairs it is not: above all, a finding that is lost without a word.
    it.each<[ProjectRelabel['kind'], [Row, Row][], [Row, Row][]]>([
        ['refused', [[row(a), nothing], [row(), nothing]], [[row(a), row()], [row(a), { ...nothing, exit: 0 }], [row(a), { ...nothing, findings: [...nothing.findings, a] }]]],
        ['answered', [[{ ...row(a), throws: 'Error: x' }, row(a)]], [[row(a), row(a)], [{ ...row(a), throws: 'Error: x' }, row()]]],
        ['config', [[row(a), row(a, config)], [row(), row(config)]], [[row(a), row(config)], [row(a), row(a)], [row(), row(a, config)]]],
        ['left out', [[row(a, b), smaller(row(leavesOut('b.azeroth'), a))], [row('old/b.azeroth(1,1): error TS2322: X'), smaller(row(leavesOut('old/ (2)')))]],
            [[row(a, b), smaller(row(leavesOut('c.azeroth'), a))], [row(a), smaller(row())], [row(a, b), row(leavesOut('b.azeroth'), a)]]],
        ['resolved', [[row(b), row()], [row(b), row('b.azeroth(5,6): error TS2322: X')]], [[row(a), row()], [row(b), row(a)], [row(), row(b)]]],
        ['more files', [[row(b), row(a, `${ b } files:3`)]], [[row(b), row(a, b)], [row(a, b), row(`${ b } files:3`)], [row(b), row(`${ config } files:3`, b)]]],
        ['bare', [[row(a), row(bare)]], [[row(a), row()], [row(a), row(bare.replace('(1,2)', '(1,3)'))], [row(a), row(bare.replace("'b'", "'c'"))]]],
        ['named', [[row("error TS2306: File '/x/A.azeroth.ts' is not a module."), row("error TS2306: File '/x/A.azeroth' is not a module.")]], [[row(a), row(a)], [row(a), row()]]],
        ['once', [[row(a, a, b), row(a, b)]], [[row(a, b), row(a)], [row(a, b), row(a, b)]]],
        ['place', [[row(a), row(a.replace('(1,2)', '(1,9)'))]], [[row(a), row()], [row(a), row(bare)], [row(a), row(a)]]],
        ['found', [[row(b), row(a, b)], [row(), row(a)]], [[row(a), row(b)], [row(a), row()], [row(), row(config)]]]
    ])('admits and refuses planted %s pairs', (kind, admitted, refused) =>
    {
        expect(admitted.map(([before, after]) => PROJECT_KINDS[kind](before, after))).toEqual(admitted.map(() => true));
        expect(refused.map(([before, after]) => PROJECT_KINDS[kind](before, after))).toEqual(refused.map(() => false));
    });

    const [handler, plain, later, below, syntax] = ['A.azeroth(1,2) error Event handler', 'A.azeroth(1,2) error TypeScript', 'A.azeroth(1,9) error TypeScript', 'A.azeroth(9,9) error TypeScript', 'A.azeroth(1,9) error Syntax error: X'];

    it.each<[ModuleRelabel['kind'], [string[], string[]][], [string[], string[]][]]>([
        ['property', [[[handler], [later]], [[handler, later], [later]]], [[[handler], []], [[plain], [later]], [[handler], ['A.azeroth(1,2) error Element ref']], [[handler, below], [below]]]],
        ['place', [[[plain], [later]]], [[[plain], []], [[handler], [later]], [[plain], [plain]]]],
        ['more', [[[plain], [plain, later]]], [[[], [plain]], [[plain], [later, handler]], [[plain, later], [plain]]]],
        ['fewer', [[[plain, later], [plain]]], [[[plain], []], [[plain, handler], [later]]]],
        ['outcome', [[[plain], []], [[], [plain]]], [[[plain], [later]], [[], []]]],
        ['syntax', [[[plain], [syntax]], [[later, below], [syntax]]], [[[below], [syntax]], [[plain], [later]], [[plain], []], [[handler], [syntax]]]]
    ])('admits and refuses planted %s pairs of a module', (kind, admitted, refused) =>
    {
        expect(admitted.map(([before, after]) => MODULE_KINDS[kind](before, after))).toEqual(admitted.map(() => true));
        expect(refused.map(([before, after]) => MODULE_KINDS[kind](before, after))).toEqual(refused.map(() => false));
    });

    it.each(Object.entries(cases))('%s', { timeout: 60_000 }, (id, each) =>
    {
        expect(runCase(tsc, each)).toEqual(project.get(id) ?? golden.projects[id]);
    });

    it('places the findings of every recorded module', { timeout: 120_000 }, () =>
    {
        const rows = runModules(tsc);
        const differing = Object.keys(golden.modules).filter((id) => JSON.stringify(rows[id]) !== JSON.stringify(module.get(id) ?? golden.modules[id]));
        expect(differing.map((id) => ({ id, row: rows[id], golden: module.get(id) ?? golden.modules[id] }))).toEqual([]);
    });
});
