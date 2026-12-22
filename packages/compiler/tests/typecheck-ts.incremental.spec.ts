// @vitest-environment node
/**
 * The incremental checker reads a changed file from disk: the text a transform hands over is preferred for a path
 * until that path changes on disk, through either spelling of an import, and an invalidate puts every consumer of the path
 * back on its disk projection.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { createIncrementalChecker } from '../src/typecheck-ts.ts';
import { generateVirtualCode } from '../src/project.ts';
import { azeroth } from '../src/vite.ts';

// Inside the compiler package so a bare `azerothjs` import resolves through the workspace node_modules, which is what
// makes cross-file prop checking real; one folder per run, so two runs never share fixtures.
let root: string;

// Cross-file prop checking needs an EXPORTED child reached by a NAMED import: a default import or a child that is not
// exported degrades to `any` and every case below, control included, reports nothing.
const CHILD_ONE_PROP = `export component Child(props: { label: string })
{
    <p>{ props.label }</p>
}
`;
const CHILD_TWO_PROPS = `export component Child(props: { label: string; tone: string })
{
    <p>{ props.label }</p>
}
`;
const CHILD_NUMBER_TONE = `export component Child(props: { label: string; tone: number })
{
    <p>{ props.label }</p>
}
`;
const CHILD_NUMBER_LABEL = `export component Child(props: { label: number })
{
    <p>{ props.label }</p>
}
`;
const viewOf = (specifier: string, markup: string): string => `import { Child } from '${ specifier }';

component View
{
    ${ markup }
}
`;
const VIEW_ONE_PROP = viewOf('./child.azeroth', '<Child label="hi" />');
const VIEW_TWO_PROPS = viewOf('./child.azeroth', '<Child label="hi" tone="warm" />');
const VIEW_WRONG_LABEL = viewOf('./child.azeroth', '<Child label={5} />');

// The shape an app-side `enforce: 'pre'` plugin produces: what the transform hands over is not what sits on disk, so the
// checker keeps a live copy of the path.
const rewritten = (source: string): string => `${ source }// rewritten by a pre plugin
`;

interface Pair
{
    child: string;
    view: string;
}

const pairIn = (name: string, view: string): Pair =>
{
    const home = join(root, name);
    mkdirSync(home, { recursive: true });
    const paths = { child: join(home, 'child.azeroth'), view: join(home, 'view.azeroth') };
    writeFileSync(paths.child, CHILD_ONE_PROP);
    writeFileSync(paths.view, view);
    return paths;
};

// Every case below that expects nothing would also pass on a checker that reports nothing at all, so each end of the
// file proves the checker reports a seeded cross-file error.
const expectChecking = (name: string): void =>
{
    const paths = pairIn(name, VIEW_WRONG_LABEL);
    const checker = createIncrementalChecker();
    const diagnostics = checker.check(paths.view, VIEW_WRONG_LABEL);
    checker.dispose();
    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(['azeroth/prop-type']);
    expect(diagnostics[0]!.message).toContain('string');
    expect(VIEW_WRONG_LABEL.slice(diagnostics[0]!.start, diagnostics[0]!.end)).toBe('label');
};

beforeAll(() =>
{
    root = mkdtempSync(fileURLToPath(new URL('./.tmp-incremental-', import.meta.url)));
    expectChecking('control-before');
});

afterAll(() =>
{
    try
    {
        expectChecking('control-after');
    }
    finally
    {
        rmSync(root, { recursive: true, force: true });
    }
});

describe('createIncrementalChecker - a changed file is checked from disk', () =>
{
    it('accepts a consumer that passes the prop a child gained on disk', () =>
    {
        const paths = pairIn('adds-a-prop', VIEW_ONE_PROP);
        // The live copy only exists while the handed text projects differently from the disk text; without that
        // difference the case would pass for the wrong reason.
        const handed = rewritten(CHILD_ONE_PROP);
        expect(generateVirtualCode(handed).code).not.toBe(generateVirtualCode(CHILD_ONE_PROP).code);

        const checker = createIncrementalChecker();
        expect(checker.check(paths.child, handed)).toHaveLength(0);

        writeFileSync(paths.child, CHILD_TWO_PROPS);
        writeFileSync(paths.view, VIEW_TWO_PROPS);
        checker.invalidate(paths.child);

        expect(checker.check(paths.view, VIEW_TWO_PROPS)).toHaveLength(0);
        checker.dispose();
    });

    it('refuses a consumer that keeps the old type after the child prop type changed on disk', () =>
    {
        const paths = pairIn('changes-a-type', VIEW_ONE_PROP);
        const checker = createIncrementalChecker();
        expect(checker.check(paths.child, rewritten(CHILD_ONE_PROP))).toHaveLength(0);

        writeFileSync(paths.child, CHILD_NUMBER_LABEL);
        checker.invalidate(paths.child);

        const diagnostics = checker.check(paths.view, VIEW_ONE_PROP);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]!.code).toBe('azeroth/prop-type');
        expect(diagnostics[0]!.message).toContain('number');
        expect(VIEW_ONE_PROP.slice(diagnostics[0]!.start, diagnostics[0]!.end)).toBe('label');
        checker.dispose();
    });

    it('keeps a consumer that is rewritten on every check reading its own newest text', () =>
    {
        const paths = pairIn('stamp', VIEW_ONE_PROP);
        const checker = createIncrementalChecker();
        expect(checker.check(paths.view, rewritten(VIEW_ONE_PROP))).toHaveLength(0);

        writeFileSync(paths.child, CHILD_TWO_PROPS);
        writeFileSync(paths.view, VIEW_TWO_PROPS);
        checker.invalidate(paths.child);
        checker.invalidate(paths.view);
        expect(checker.check(paths.view, rewritten(VIEW_TWO_PROPS))).toHaveLength(0);

        const later = VIEW_TWO_PROPS.replace('label="hi"', 'label="hello"');
        writeFileSync(paths.view, later);
        checker.invalidate(paths.view);
        expect(checker.check(paths.view, rewritten(later))).toHaveLength(0);
        checker.dispose();
    });

    it('names the newest signature when the child is saved twice with no consumer check between', () =>
    {
        const paths = pairIn('re-save', VIEW_ONE_PROP);
        const checker = createIncrementalChecker();
        expect(checker.check(paths.child, rewritten(CHILD_ONE_PROP))).toHaveLength(0);

        writeFileSync(paths.child, CHILD_TWO_PROPS);
        writeFileSync(paths.view, VIEW_TWO_PROPS);
        checker.invalidate(paths.child);

        writeFileSync(paths.child, CHILD_NUMBER_TONE);
        checker.invalidate(paths.child);

        const diagnostics = checker.check(paths.view, VIEW_TWO_PROPS);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]!.code).toBe('azeroth/prop-type');
        expect(diagnostics[0]!.message).toContain('number');
        expect(VIEW_TWO_PROPS.slice(diagnostics[0]!.start, diagnostics[0]!.end)).toBe('tone');
        checker.dispose();
    });

    it('accepts a consumer that passes the prop a child gained on disk, primed, imported by .azeroth path', () =>
    {
        const source = viewOf('./child.azeroth', '<Child label="hi" tone="warm" />');
        const paths = pairIn('dot-adds', source);
        const checker = createIncrementalChecker();
        checker.prime([paths.child, paths.view]);
        expect(checker.check(paths.child, CHILD_ONE_PROP)).toHaveLength(0);

        writeFileSync(paths.child, CHILD_TWO_PROPS);
        checker.invalidate(paths.child);
        expect(checker.check(paths.view, source)).toHaveLength(0);
        checker.dispose();
    });

    it('refuses the old value after the child prop type changed on disk, primed, imported by .azeroth path', () =>
    {
        const paths = pairIn('dot-type', VIEW_ONE_PROP);
        const checker = createIncrementalChecker();
        checker.prime([paths.child, paths.view]);
        expect(checker.check(paths.child, CHILD_ONE_PROP)).toHaveLength(0);

        writeFileSync(paths.child, CHILD_NUMBER_LABEL);
        checker.invalidate(paths.child);
        const diagnostics = checker.check(paths.view, VIEW_ONE_PROP);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]!.code).toBe('azeroth/prop-type');
        expect(diagnostics[0]!.message).toContain('number');
        checker.dispose();
    });

    it('accepts a consumer that passes the prop a child gained on disk, imported without an extension', () =>
    {
        const source = viewOf('./child', '<Child label="hi" tone="warm" />');
        const paths = pairIn('bare-adds', source);
        const checker = createIncrementalChecker();
        checker.prime([paths.child, paths.view]);
        expect(checker.check(paths.child, CHILD_ONE_PROP)).toHaveLength(0);

        writeFileSync(paths.child, CHILD_TWO_PROPS);
        checker.invalidate(paths.child);
        expect(checker.check(paths.view, source)).toHaveLength(0);

        // A later check of the child hands over the text the disk holds, so the consumer's answer stays.
        expect(checker.check(paths.child, CHILD_TWO_PROPS)).toHaveLength(0);
        expect(checker.check(paths.view, source)).toHaveLength(0);
        checker.dispose();
    });

    it('leaves a sibling module alone when a file whose stem ends in .azeroth changes', () =>
    {
        const source = viewOf('./child.azeroth', '<Child label="hi" tone="warm" />');
        const paths = pairIn('doubled-stem', source);
        const sibling = join(root, 'doubled-stem', 'child.azeroth.azeroth');
        writeFileSync(sibling, CHILD_ONE_PROP);
        const checker = createIncrementalChecker();
        checker.prime([paths.child, paths.view, sibling]);
        // The child's live copy carries a prop its disk text does not, and only the sibling changes.
        expect(checker.check(paths.child, CHILD_TWO_PROPS)).toHaveLength(0);
        expect(checker.check(paths.view, source)).toHaveLength(0);

        writeFileSync(sibling, CHILD_NUMBER_LABEL);
        checker.invalidate(sibling);
        expect(checker.check(paths.view, source)).toHaveLength(0);
        checker.dispose();
    });

    it('refuses the old value after the child prop type changed on disk, imported without an extension', () =>
    {
        const source = viewOf('./child', '<Child label="hi" />');
        const paths = pairIn('bare-type', source);
        const checker = createIncrementalChecker();
        checker.prime([paths.child, paths.view]);
        expect(checker.check(paths.child, CHILD_ONE_PROP)).toHaveLength(0);

        writeFileSync(paths.child, CHILD_NUMBER_LABEL);
        checker.invalidate(paths.child);
        const diagnostics = checker.check(paths.view, source);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]!.code).toBe('azeroth/prop-type');
        expect(diagnostics[0]!.message).toContain('number');
        checker.dispose();
    });
});

// Modules whose satisfies failures take a second check of the module: App holds one expression whose own check and outer
// check both fail and one that passes until its type changes, Other one own failure beside one that passes.
const shape = (last: string): string => `export interface Shape { a: string; b: string; c: string; d: string; e: string; ${ last }: string }\nexport component Dummy {\n    <p>x</p>\n}\n`;
const WHOLE = "import { type Shape } from './Dep.azeroth';\ndeclare const whole: { a: string; b: string; c: string; d: string; e: string; s: string };\n";
const app = (f: string, g: string): string => `${ WHOLE }interface B { b: string }\ncomponent Child(props: { f: () => B; g: () => object }) { <p>x</p> }\nexport component App {\n    <Child f={ () => ${ f } } g={ () => ${ g } } />\n}\n`;
const APP = app('({}) satisfies Shape', 'whole satisfies Shape');
const APP_PLAIN = app("({ b: '' })", 'whole');
const OTHER = `${ WHOLE }component Kid(props: { v: unknown; w: unknown }) { <p>x</p> }\nexport component Other {\n    <Kid v={ {} satisfies Shape } w={ whole satisfies Shape } />\n}\n`;
// TypeScript 6's answers.
const APP_FOUND = [['azeroth/prop-type', 279, 288], ['azeroth/prop-type', 279, 288]];
const OTHER_FOUND = [['azeroth/prop-type', 238, 247]];
const located = (found: { code: string; start: number; end: number }[]): [string, number, number][] => found.map(({ code, start, end }) => [code, start, end]);

describe('createIncrementalChecker - a check that checks its module again leaves the checker as it was', () =>
{
    it('answers each step of a session as TypeScript 6 did, the same text again and a dependent included', () =>
    {
        const checker = createIncrementalChecker({ readFile: (path) => (path.replace(/\\/g, '/') === '/virtual/again/Dep.azeroth' ? shape('s') : undefined) });
        expect(located(checker.check('/virtual/again/App.azeroth', APP))).toEqual(APP_FOUND);
        expect(located(checker.check('/virtual/again/Other.azeroth', OTHER))).toEqual(OTHER_FOUND);
        expect(located(checker.check('/virtual/again/App.azeroth', APP))).toEqual(APP_FOUND);
        expect(located(checker.check('/virtual/again/App.azeroth', APP_PLAIN))).toEqual([]);
        expect(located(checker.check('/virtual/again/App.azeroth', APP))).toEqual(APP_FOUND);
        checker.dispose();
    });

    it('answers after a dependency changed on disk as TypeScript 6 did', () =>
    {
        const home = join(root, 'again');
        mkdirSync(home, { recursive: true });
        const dep = join(home, 'Dep.azeroth');
        writeFileSync(dep, shape('s'));
        const checker = createIncrementalChecker();
        expect(located(checker.check(join(home, 'App.azeroth'), APP))).toEqual(APP_FOUND);
        expect(located(checker.check(join(home, 'App.azeroth'), APP))).toEqual(APP_FOUND);
        expect(located(checker.check(join(home, 'Other.azeroth'), OTHER))).toEqual(OTHER_FOUND);
        writeFileSync(dep, shape('t'));
        checker.invalidate(dep);
        // Shape now asks for t, which whole lacks.
        expect(located(checker.check(join(home, 'App.azeroth'), APP))).toEqual([...APP_FOUND, ['azeroth/prop-type', 313, 322]]);
        expect(located(checker.check(join(home, 'Other.azeroth'), OTHER))).toEqual([...OTHER_FOUND, ['azeroth/prop-type', 266, 275]]);
        checker.dispose();
    });
});

describe('azeroth() plugin - a byte-order mark never reaches the checker', () =>
{
    // The second layer over the invalidate drop: the mark is what made a transform of an otherwise unchanged file leave
    // a live copy behind at all. Either layer alone keeps this case green.
    it('lets a consumer see the prop a BOM-marked child gained on disk', async () =>
    {
        const paths = pairIn('bom', VIEW_ONE_PROP);
        const plugin = azeroth();
        const notices: ((path: string) => void)[] = [];
        (plugin.configResolved as (r: { root?: string; command?: string }) => void)({ root: join(root, 'bom'), command: 'serve' });
        await (plugin.configureServer as (s: {
            watcher: { on(event: string, fn: (path: string) => void): void };
        }) => Promise<void>)(
            {
                watcher:
                {
                    on: (event: string, fn: (path: string) => void): void =>
                    {
                        if (event === 'change')
                        {
                            notices.push(fn);
                        }
                    }
                }
            });
        (plugin.buildStart as () => void).call({});

        const transform = plugin.transform as unknown as (this: unknown, code: string, id: string) => Promise<unknown>;
        const ctx =
        {
            warn: (): void => undefined,
            error: (message: unknown): never =>
            {
                throw new Error(typeof message === 'object' && message !== null && 'message' in message
                    ? String(message.message)
                    : String(message));
            }
        };
        await expect(transform.call(ctx, `\uFEFF${ CHILD_ONE_PROP }`, paths.child)).resolves.toBeTruthy();

        writeFileSync(paths.child, CHILD_TWO_PROPS);
        writeFileSync(paths.view, VIEW_TWO_PROPS);
        for (const notice of notices)
        {
            notice(paths.child);
        }

        await expect(transform.call(ctx, VIEW_TWO_PROPS, paths.view)).resolves.toBeTruthy();
        (plugin.buildEnd as () => void).call({});
    });
});
