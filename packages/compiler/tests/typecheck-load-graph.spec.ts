// @vitest-environment node
//
// The compiler's main entry, its Vite plugin and azeroth-tsc load the one TypeScript the compiler depends on and no other
// copy: at import, in a one-shot or incremental check, a dev transform or a build, the relations a
// failure is classified under and the second checks that tell satisfies failures apart, lone surrogates and the
// characters standing in for them, malformed, UTF-16 and extensionless dependencies, nor when the checker refuses a check
// from inside a reader or a module name or the server fails a release, a request or a second check, nor in a run or a
// watch pass of azeroth-tsc, and no step adds an exit listener beyond the one the TypeScript client registers to end its server processes with the process.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The one version the compiler asks for.
const version = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { dependencies: { typescript: string } }).dependencies.typescript;
const sweep = fileURLToPath(new URL('./fixtures/load-graph/sweep.mjs', import.meta.url));

interface Step
{
    name: string;
    answer?: string;
    armed: string[];
    loaded: string[];
    exitListeners: number;
}

describe('what a type check loads', () =>
{
    it('is TypeScript 7.1 alone, at every step, with no exit listener of its own', () =>
    {
        const out = execFileSync(process.execPath, [sweep], { encoding: 'utf8', timeout: 120_000 });
        const { baseline, steps } = JSON.parse(out.trim().split('\n').at(-1) ?? '{}') as { baseline: number; steps: Step[] };
        expect(steps.map((step) => step.name)).toEqual([
            'import', 'one-shot checks', 'satisfies told apart by a second check', 'relations', 'stand-in candidates', 'default exports',
            'malformed dependency', 'incremental checker', 'dev transform', 'dev transform before the server starts', 'build',
            'stand-ins and a UTF-16 dependency', 'big-endian dependency', 'refused check from a reader', 'refused names',
            'refused name', 'failed release', 'failed second check', 'failed request', 'after a failed request',
            'azeroth-tsc', 'azeroth-tsc on an error', 'azeroth-tsc runs refused', 'azeroth-tsc --watch'
        ]);
        for (const step of steps)
        {
            expect(step.loaded, step.name).toEqual([version]);
        }
        const [imported, started, ...later] = steps;
        expect(imported?.exitListeners).toBe(baseline);
        expect(started?.exitListeners).toBeLessThanOrEqual(baseline + 1);
        for (const step of later)
        {
            expect(step.exitListeners, step.name).toBe(started?.exitListeners);
        }
        // Each path was taken: each failure happened where it was armed, and the checks after it answered.
        const answers = Object.fromEntries(steps.filter((step) => step.answer !== undefined).map((step) => [step.name, [step.answer, step.armed.length]]));
        const share = process.platform === 'win32' ? ['Error: .*network share.*', 'Error: .*names a device.*'] : ['1', '1'];
        expect(answers).toEqual({
            // Finding counts, as the golden rows of these entries hold.
            'satisfies told apart by a second check': ['1 0', 0],
            'relations': ['0 0 0 0 1 1 0', 0],
            'stand-in candidates': ['2 2 1', 0],
            'default exports': ['1 1', 0],
            // The dependency projects to its own text, which exports no Dep, so the import types as any.
            'malformed dependency': ['0', 0],
            'dev transform before the server starts': ['1', 0],
            'stand-ins and a UTF-16 dependency': ['1', 0],
            'big-endian dependency': ['1', 0],
            'refused check from a reader': [expect.stringMatching(/^Error: .*from inside a readFile, while a check is running$/), 0],
            'refused names': [expect.stringMatching(new RegExp(`^${ ['Error: .*declaration file.*', ...share].join(' \\| ') }$`)), 0],
            'refused name': [expect.stringMatching(/^Error: .*lone surrogate$/), 0],
            'failed release': ['1', 0],
            'failed second check': [expect.stringMatching(/^ParseServerError: .*the server failed update$/), 0],
            'failed request': [expect.stringMatching(/^ParseServerError: .*the server failed createSnapshot$/), 0],
            'after a failed request': ['1', 0],
            'azeroth-tsc': ['0', 0],
            'azeroth-tsc on an error': ['1', 0],
            'azeroth-tsc runs refused': ['1 1 1', 0],
            'azeroth-tsc --watch': ['1 1 true 1', 0]
        });
    }, 180_000);
});
