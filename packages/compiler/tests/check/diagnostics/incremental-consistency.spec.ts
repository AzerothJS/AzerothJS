// @vitest-environment node
//
// Stale-state guard. Under a storm of rapid edits the checker must always answer against the LATEST
// content - never a result computed from a prior version left behind in a cache. We alternate a broken
// handler and a valid one many times and assert the diagnostics flip every time.

import { describe, it, expect } from 'vitest';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { AzerothChecker } from '../../../src/check/checker.ts';
import { AzerothProject } from '../../../src/check/ts-project.ts';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const tsconfig = path.join(fixtures, 'tsconfig.json');

const BAD = 'export default component C\n{\n    state n = 0;\n    <button onClick={n}>x</button>\n}\n';
const GOOD = 'export default component C\n{\n    state n = 0;\n    <button onClick={() => { n = n + 1; }}>x</button>\n}\n';

describe('incremental consistency under edit storms', () =>
{
    it('never serves stale diagnostics across rapid broken/valid edits', () =>
    {
        const checker = new AzerothChecker(fixtures, tsconfig);
        const uri = pathToFileURL(path.join(fixtures, 'C.azeroth')).href;
        checker.didChange(uri, GOOD);
        // 20 flips is plenty to expose a stale cache; kept modest so the storm stays well under the
        // timeout even under full-suite CPU contention (each edit forces a real incremental check).
        for (let i = 0; i < 20; i++)
        {
            checker.didChange(uri, BAD);
            expect(checker.getDiagnostics(uri).some(d => d.code === 1360), `broken edit ${ i }`).toBe(true);
            checker.didChange(uri, GOOD);
            expect(checker.getDiagnostics(uri).some(d => d.code === 1360), `valid edit ${ i }`).toBe(false);
        }
    }, 20000); // generous timeout: a real type-check storm, not flaky under CI contention

    it('projects the latest content right after an edit', () =>
    {
        const project = new AzerothProject(fixtures, tsconfig);
        const file = path.join(fixtures, 'C.azeroth');
        project.openDocument(file, GOOD);
        expect(project.getVirtual(file).code).toMatch(/\blet n\b/);
        project.openDocument(file, GOOD.replace('state n =', 'state renamedSignal ='));
        const code = project.getVirtual(file).code;
        expect(code).toMatch(/\blet renamedSignal\b/);
        expect(code).not.toMatch(/\blet n\b/);
    });
});
