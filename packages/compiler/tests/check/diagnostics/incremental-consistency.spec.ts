// @vitest-environment node
//
// Stale-state guard. Under a storm of rapid edits the checker must always answer against the LATEST
// content - never a result computed from a prior version left behind in a cache. We alternate a broken
// handler and a valid one many times and assert the diagnostics flip every time.

import { describe, it, expect } from 'vitest';
import { OnDisk } from '../on-disk.ts';

const BAD = 'export default component C\n{\n    state n = 0;\n    <button onClick={n}>x</button>\n}\n';
const GOOD = 'export default component C\n{\n    state n = 0;\n    <button onClick={() => { n = n + 1; }}>x</button>\n}\n';

describe('incremental consistency under edit storms', () =>
{
    it('never serves stale diagnostics across rapid broken/valid edits', () =>
    {
        const project = new OnDisk();
        project.check('C.azeroth', GOOD);
        // 20 flips is plenty to expose a stale cache; kept modest so the storm stays well under the
        // timeout even under full-suite CPU contention (each edit forces a real incremental check).
        for (let i = 0; i < 20; i++)
        {
            expect(project.check('C.azeroth', BAD).some(d => d.code === 1360), `broken edit ${ i }`).toBe(true);
            expect(project.check('C.azeroth', GOOD).some(d => d.code === 1360), `valid edit ${ i }`).toBe(false);
        }
    }, 20000); // generous timeout: a real type-check storm, not flaky under CI contention

    it('checks the latest content right after an edit', () =>
    {
        const project = new OnDisk();
        const reads = (name: string): string => `${ GOOD.replace('state n =', `state ${ name } =`).replace('n = n + 1;', '') }export const kept: string = 1;\n`;
        expect(project.check('C.azeroth', reads('n')).map(({ code }) => code)).toEqual(expect.arrayContaining([2322]));
        const renamed = project.check('C.azeroth', GOOD.replace('state n =', 'state renamedSignal ='));
        expect(renamed.filter(({ code }) => code === 2304).map(({ message }) => message)).toEqual(["Cannot find name 'n'.", "Cannot find name 'n'."]);
        expect(renamed.some(({ code }) => code === 2322)).toBe(false);
    });
});
