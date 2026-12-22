// @vitest-environment node
//
// How a command that runs its steps to the end finishes: the verdict names what ran, and a failing step ends it with that
// step's exit code and no verdict.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Plan, Step } from '../src/plan.ts';
import { runToCompletion } from '../src/run.ts';

const step = (code: number): Step => ({ label: 'step', script: null, args: ['-e', `process.exit(${ code })`], cwd: process.cwd() }) as unknown as Step;

function finish(command: Plan['command'], steps: Step[]): { code: number; out: string }
{
    const written: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => written.push(String(chunk)) > 0);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    return { code: runToCompletion({ command, steps, notes: [] }), out: written.join('') };
}

afterEach(() => vi.restoreAllMocks());

describe('the verdict of a finished run', () =>
{
    it.each([
        ['check', 'all checks passed'],
        ['build', 'build complete'],
        ['test', 'all tests passed']
    ] as const)('names what %s ran', (command, verdict) =>
    {
        const { code, out } = finish(command, [step(0), step(0)]);
        expect(code).toBe(0);
        expect(out).toContain(verdict);
    });

    it('is not given after a failing step, whose exit code is the run\'s', () =>
    {
        const { code, out } = finish('test', [step(3), step(0)]);
        expect(code).toBe(3);
        expect(out).not.toContain('passed');
    });

    it('is not given where nothing ran', () =>
    {
        expect(finish('test', [])).toEqual({ code: 0, out: '' });
    });
});
