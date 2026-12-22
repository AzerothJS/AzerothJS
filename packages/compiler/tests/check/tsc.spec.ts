// @vitest-environment node
//
// azeroth-tsc driver: parseArgs must map the CLI surface onto TscOptions, and
// runTsc must check a real on-disk fixture app - the combined `.ts` + `.azeroth`
// program - reporting file/error counts and tsc-shaped diagnostics through the
// injectable write sink. watchTsc's recheck/close handle is exercised directly,
// without waiting on file-system events.

import { describe, it, expect, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { parseArgs, runTsc, watchTsc } from '../../src/check/tsc.ts';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const appDir = path.join(fixtures, 'app');
const brokenDir = path.join(fixtures, 'broken');

/** Runs one check over `dir`, capturing everything written to the sink. */
function check(dir: string): { out: string; fileCount: number; errorCount: number }
{
    const chunks: string[] = [];
    const write = (text: string): void =>
    {
        chunks.push(text);
    };
    const result = runTsc({ cwd: dir, project: path.join(dir, 'tsconfig.json'), write });
    return { out: chunks.join(''), ...result };
}

describe('parseArgs', () =>
{
    it('parses --project in all three spellings', () =>
    {
        expect(parseArgs(['--project', 'a/tsconfig.json']).project).toBe('a/tsconfig.json');
        expect(parseArgs(['-p', 'b/tsconfig.json']).project).toBe('b/tsconfig.json');
        expect(parseArgs(['--project=c/tsconfig.json']).project).toBe('c/tsconfig.json');
    });

    it('parses the watch flags and the positional cwd', () =>
    {
        expect(parseArgs(['--watch']).watch).toBe(true);
        expect(parseArgs(['-w']).watch).toBe(true);
        expect(parseArgs(['some/dir']).cwd).toBe('some/dir');
        expect(parseArgs([]).cwd).toBeUndefined();
    });

    it('keeps what it does not know apart instead of treating it as a cwd', () =>
    {
        const options = parseArgs(['--bogus']);
        expect(options.cwd).toBeUndefined();
        expect(options.project).toBeUndefined();
        expect(options.unknown).toEqual(['--bogus']);
        // One directory is checked: a second one was meant for something else, such as a flag that was mistyped.
        expect(parseArgs(['app', '--wach', 'other', '-w'])).toEqual({ cwd: 'app', watch: true, unknown: ['--wach', 'other'] });
        expect(parseArgs(['app', '-w', '-p', 'x'])).toEqual({ cwd: 'app', watch: true, project: 'x' });
    });

    it('a trailing -p without a value falls back to the empty string', () =>
    {
        expect(parseArgs(['-p']).project).toBe('');
    });
});

describe('runTsc', () =>
{
    // These spin up a real TS program over the fixture; ~300ms alone, but under the
    // fully parallel suite the default 5s timeout flakes on a loaded machine.
    it('checks the fixture app clean: 1 .azeroth + 1 .ts, zero errors', { timeout: 30_000 }, () =>
    {
        const { out, fileCount, errorCount } = check(appDir);
        expect(errorCount).toBe(0);
        expect(fileCount).toBe(2);
        expect(out).toContain('Checked 2 file(s) (1 .azeroth, 1 .ts); no type errors.');
    });

    it('reports a .azeroth type error in tsc format with a relative forward-slash path', { timeout: 30_000 }, () =>
    {
        const { out, fileCount, errorCount } = check(brokenDir);
        expect(fileCount).toBe(2);
        expect(errorCount).toBe(1);
        expect(out).toMatch(/^Broken\.azeroth\(\d+,\d+\): error TS2322: /m);
        expect(out).toContain('Found 1 error(s) across 2 file(s) (1 .azeroth, 1 .ts).');
    });

    it('reports a mistake in markup nested in a hole, an attribute or an option, and checks the other files', { timeout: 30_000 }, () =>
    {
        const { out, fileCount } = check(path.join(fixtures, 'nested'));
        expect(fileCount).toBe(4);
        expect(out).toContain('Hole.azeroth(4,31): error: Mismatched closing tag: expected </p> but found </b>');
        expect(out).toContain('Attribute.azeroth(4,35): error: Mismatched closing tag: expected </p> but found </b>');
        expect(out).toContain('Option.azeroth(4,72): error: Mismatched closing tag: expected </p> but found </b>');
        expect(out).toMatch(/^Uses\.azeroth\(4,11\): error TS2322: /m);
        expect(out).toMatch(/^Uses\.azeroth\(5,11\): error TS2322: /m);
        expect(out).toContain('Found 6 error(s) across 4 file(s) (4 .azeroth, 0 .ts).');
    });
});

describe('the azeroth-tsc command', () =>
{
    let runs = 0;

    /** Runs the command file with these arguments: what it exits with, and what it prints. */
    const command = async (...args: string[]): Promise<{ code: unknown; printed: string }> =>
    {
        const { argv } = process;
        let printed = '';
        let code: unknown;
        const spies = [
            vi.spyOn(process, 'exit').mockImplementation(((given: unknown) => void (code = given)) as never),
            vi.spyOn(process.stdout, 'write').mockImplementation(((text: string) => (printed += text) !== '') as never)
        ];
        process.argv = ['node', 'azeroth-tsc', ...args];
        try
        {
            await import(/* @vite-ignore */ `../../src/check/tsc-cli.ts?run=${ ++runs }`);
        }
        finally
        {
            process.argv = argv;
            spies.forEach((spy) => spy.mockRestore());
        }
        return { code, printed };
    };

    it('exits 0 for a clean project and 1 for one with an error', { timeout: 30_000 }, async () =>
    {
        expect(await command(appDir)).toEqual({ code: 0, printed: 'Checked 2 file(s) (1 .azeroth, 1 .ts); no type errors.\n' });
        for (const args of [[brokenDir], ['-p', brokenDir, brokenDir], [`--project=${ path.join(brokenDir, 'tsconfig.json') }`, brokenDir]])
        {
            expect(await command(...args)).toEqual({ code: 1, printed: expect.stringMatching(/^Broken\.azeroth\(\d+,\d+\): error TS2322: [^]*\nFound 1 error\(s\) across 2 file/) });
        }
    });

    it('checks and watches nothing when it does not know an argument', { timeout: 30_000 }, async () =>
    {
        // A mistyped flag beside --watch: a watch that ignored it would never end to say so.
        expect(await command(appDir, '--watch', '--strict')).toEqual({ code: 1, printed: "error TS5023: Unknown compiler option '--strict'.\n" });
    });
});

describe('watchTsc', () =>
{
    // Same class and medicine as runTsc above: a real TS (watch) program over the
    // fixture flakes past the 5s default on a loaded machine.
    it('runs an initial pass and rechecks on demand', { timeout: 30_000 }, () =>
    {
        const chunks: string[] = [];
        const write = (text: string): void =>
        {
            chunks.push(text);
        };
        const watcher = watchTsc({ cwd: appDir, project: path.join(appDir, 'tsconfig.json'), write });
        try
        {
            expect(chunks.join('')).toContain('no type errors');
            const result = watcher.recheck();
            expect(result.errorCount).toBe(0);
            expect(result.fileCount).toBe(2);
        }
        finally
        {
            watcher.close();
        }
    });
});
