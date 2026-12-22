// @vitest-environment node
//
// The `with { ... }` options clause differs per keyword (state/derived take SignalOptions, effect an
// EffectOptions, deferred a delay, watch `skipInitial`). The azeroth/unknown-option diagnostic reads the
// KEYWORD_OPTIONS registry, so these guard that each keyword accepts exactly its own options, and that
// a with-clause's TypeScript errors map back to the source.

import { describe, it, expect } from 'vitest';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { AzerothChecker } from '../../../src/check/checker.ts';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const tsconfig = path.join(fixtures, 'tsconfig.json');

function open(name: string, source: string, config = tsconfig)
{
    const service = new AzerothChecker(fixtures, config);
    const uri = pathToFileURL(path.join(fixtures, name)).href;
    service.didChange(uri, source);
    return { service, uri };
}

/** Position just after `marker`. */
function posAfter(source: string, marker: string)
{
    const index = source.indexOf(marker) + marker.length;
    const before = source.slice(0, index);
    return { line: before.split('\n').length - 1, character: before.length - before.lastIndexOf('\n') - 1 };
}

describe('resource and stream with-clause TypeScript mappings', () =>
{
    it.each(['resource', 'stream'] as const)('maps the %s comparator\'s property diagnostic to the source', keyword =>
    {
        const fetcher = keyword === 'resource' ? 'async () => 1' : 'async () => new Response()';
        const comparator = 'equals: (previous, next) => previous.missingField === next.id';
        const options = keyword === 'resource'
            ? [comparator, 'source: selection']
            : ['source: selection', comparator];
        const src = [
            'interface SearchKey { id: number }',
            'export default component Editor',
            '{',
            '    state selection: SearchKey = { id: 1 };',
            `    ${ keyword } rows = ${ fetcher } with {`,
            `        ${ options.join(',\n        ') }`,
            '    };',
            '    <p>ready</p>',
            '}'
        ].join('\n');
        // The workspace config resolves the live runtime declarations, including its comparator overload.
        const workspaceConfig = fileURLToPath(new URL('../../../../../tsconfig.json', import.meta.url));
        const { service, uri } = open(`Types-${ keyword }.azeroth`, src, workspaceConfig);
        const diagnostic = service.getDiagnostics(uri).find(item => item.code === 2339 && item.message.includes('missingField'));
        expect(diagnostic?.range).toEqual({
            start: posAfter(src, '=> previous.'),
            end: posAfter(src, '=> previous.missingField')
        });
    });
});

describe('store and selector with-clause TypeScript mappings', () =>
{
    it.each([
        ['selector made = q with { equals: 5 };', 2322, 'equals'],
        ['selector made = q with { equals: (next, previous) => next.missing === previous };', 2339, 'missing'],
        ['store made = { total: 1 } with { name: 5 };', 2322, 'name'],
        ['store made = { total: 1 } with { name: absent };', 2304, 'absent']
    ])('reports the type error in %s where it stands', (declaration, code, text) =>
    {
        const src = `export default component Editor\n{\n    state q = 1;\n    ${ declaration }\n    <p>{ String(made) + q }</p>\n}`;
        const workspaceConfig = fileURLToPath(new URL('../../../../../tsconfig.json', import.meta.url));
        const { service, uri } = open('With.azeroth', src, workspaceConfig);
        const end = posAfter(src, text);
        expect(service.getDiagnostics(uri).map((each) => [each.code, each.range])).toEqual([[code, { start: { ...end, character: end.character - text.length }, end }]]);
    });
});

describe('a with clause with a syntax error', () =>
{
    it('is reported for a keyword whose clause TypeScript is not shown', () =>
    {
        const src = "export default component Editor\n{\n    state q = 1 with { equls: same name: 'q' };\n    <p>{ q }</p>\n}";
        const { service, uri } = open('With.azeroth', src);
        const found = service.getDiagnostics(uri).filter((each) => String(each.code).startsWith('azeroth/'));
        expect(found.map((each) => [each.code, each.range.start])).toEqual([['azeroth/syntax', posAfter(src, 'equls: same ')]]);
    });

    it.each(['resource', 'stream'] as const)('is reported where TypeScript reads it, for a %s too', (keyword) =>
    {
        const src = `declare const load: () => Promise<never>;\ndeclare const same: () => boolean;\nexport default component Editor\n{\n    state q = 1;\n    ${ keyword } made = load with { equals: same source: q };\n    <p>{ String(made) + q }</p>\n}`;
        const workspaceConfig = fileURLToPath(new URL('../../../../../tsconfig.json', import.meta.url));
        const { service, uri } = open('With.azeroth', src, workspaceConfig);
        const found = service.getDiagnostics(uri).filter((each) => each.code === 1005);
        expect(found.map((each) => each.range.start)).toEqual([posAfter(src, 'equals: same ')]);
    });
});

describe('a valid with clause holding markup or a reactive block', () =>
{
    it.each([
        'selector made = q with { equals: (next, previous) => { untrack { void next; } return next === previous; } };',
        'store made = { total: 1 } with { name: (() => { const mark = <b>1</b>; void mark; return \'cart\'; })() };',
        'resource made = async () => 1 with { equals: (a, b) => { note(<b>Same</b>, {\n        kind: 1\n    }); return a === b; }, source: q };'
    ])('reports nothing for %s', (declaration) =>
    {
        const src = `declare function note(node: Node, more: { kind: number }): void;\nexport default component Editor\n{\n    state q = 1;\n    ${ declaration }\n    <p>{ String(made) + q }</p>\n}`;
        const workspaceConfig = fileURLToPath(new URL('../../../../../tsconfig.json', import.meta.url));
        const { service, uri } = open('With.azeroth', src, workspaceConfig);
        expect(service.getDiagnostics(uri)).toEqual([]);
    });
});

describe('unknown-option diagnostic: no false positives on current options', () =>
{
    /** The azeroth/unknown-option diagnostics reported for a source. */
    function unknownOptions(src: string, name: string): string[]
    {
        const { service, uri } = open(name, src);
        return service.getDiagnostics(uri)
            .filter(diagnostic => diagnostic.code === 'azeroth/unknown-option')
            .map(diagnostic => diagnostic.message);
    }

    it('form with { schema } is accepted (the regression that started this)', () =>
    {
        const src = 'export default component A\n{\n    form f = { a: \'\' } with { schema: someSchema };\n    <p>x</p>\n}\n';
        expect(unknownOptions(src, 'DiagSchema.azeroth')).toEqual([]);
    });

    it('form with the full current option set produces no unknown-option error', () =>
    {
        const src = 'export default component A\n{\n    form f = { a: \'\' } with {\n'
            + '        validate: {}, schema: s, validateForm: (v) => ({}), validateAsync: {}, asyncDebounceMs: 200, onSubmit: async () => {}\n'
            + '    };\n    <p>x</p>\n}\n';
        expect(unknownOptions(src, 'DiagFull.azeroth')).toEqual([]);
    });

    it('deferred with { delay } and effect (deps) with { skipInitial } are accepted (renamed options)', () =>
    {
        const src = 'export default component A\n{\n    state c = 0;\n'
            + '    deferred d = c() with { delay: 300 };\n'
            + '    effect (c) with { skipInitial: true }\n    {\n    }\n    <p>x</p>\n}\n';
        expect(unknownOptions(src, 'DiagRenames.azeroth')).toEqual([]);
    });

    it('STILL flags a genuinely unknown option (the guard is not disabled)', () =>
    {
        const src = 'export default component A\n{\n    form f = { a: \'\' } with { notAnOption: 1 };\n    <p>x</p>\n}\n';
        const messages = unknownOptions(src, 'DiagBad.azeroth');
        expect(messages.length).toBe(1);
        expect(messages[0]).toContain('notAnOption');
    });
});

describe('diagnostics: unknown `with` option', () =>
{
    const unknownOption = (uri: string, service: AzerothChecker) =>
        service.getDiagnostics(uri).find(d => d.code === 'azeroth/unknown-option');

    it('flags a made-up option key for state, listing the allowed ones', () =>
    {
        const src = 'export default component A\n{\n    state c = 0 with { foo: 1 };\n    <p>{c}</p>\n}\n';
        const { service, uri } = open('J1.azeroth', src);
        const diag = unknownOption(uri, service);
        expect(diag?.message).toContain('Unknown option \'foo\'');
        expect(diag?.message).toContain('equals, name');
    });

    it('accepts a valid option (no unknown-option error)', () =>
    {
        const src = 'export default component A\n{\n    state c = 0 with { name: \'s\' };\n    <p>{c}</p>\n}\n';
        const { service, uri } = open('J2.azeroth', src);
        expect(unknownOption(uri, service)).toBeUndefined();
    });

    it('flags `equals` on an effect', () =>
    {
        const src = 'export default component A\n{\n    state c = 0;\n    effect with { equals: 1 }\n    {\n        c;\n    }\n    <p>{c}</p>\n}\n';
        const { service, uri } = open('J3.azeroth', src);
        expect(unknownOption(uri, service)?.message).toContain('Unknown option \'equals\' for `effect`');
    });

    // Two independent services = two full TypeScript program builds in one test. Warm local caches
    // finish in well under a second; a cold CI runner has been observed to blow the default 5s
    // budget, so this test carries its own generous timeout.
    it('validates a form with-clause: accepts validateForm, flags a typo', { timeout: 30000 }, () =>
    {
        const ok = 'export default component A\n{\n    form f = { a: \'\' } with { validateForm: (v) => ({}) };\n    <p>x</p>\n}\n';
        const good = open('J4.azeroth', ok);
        expect(unknownOption(good.uri, good.service)).toBeUndefined();

        const typo = 'export default component A\n{\n    form f = { a: \'\' } with { validteForm: (v) => ({}) };\n    <p>x</p>\n}\n';
        const bad = open('J5.azeroth', typo);
        expect(unknownOption(bad.uri, bad.service)?.message).toContain('Unknown option \'validteForm\' for `form`');
    });
});
