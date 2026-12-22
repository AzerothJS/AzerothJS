// @vitest-environment node
//
// What azeroth-tsc prints over a fixed set of projects. Each project of fixtures/tsc-golden/cases.ts gives the exit code
// and the whole text golden.json holds; the type-check golden's recorded modules, checked as one project, have their
// findings where it says, each TypeScript's, one of the projection's two contracts' or the compiler's own. record.mjs
// recorded both on TypeScript 6, the engine every supported project runs azeroth-tsc on.
import { describe, it, expect, beforeAll, vi, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { cases } from './fixtures/tsc-golden/cases.ts';
import { recordedModules, runCase, runModules, startServers, type AzerothTsc, type Row } from './fixtures/tsc-golden/run.ts';

const golden = JSON.parse(readFileSync(new URL('./fixtures/tsc-golden/golden.json', import.meta.url), 'utf8')) as { typescript: string; projects: Record<string, Row>; modules: Record<string, string[]> };

describe('the azeroth-tsc golden', () =>
{
    let tsc: AzerothTsc;

    beforeAll(async () =>
    {
        vi.stubEnv('AZEROTH_NATIVE_TS', '0');
        const { loadNativeTs } = await import('../src/native-ts.ts');
        expect(loadNativeTs()).toBeNull();
        tsc = await import('../src/check/tsc.ts');
        startServers(tsc);
    }, 60_000);

    afterAll(() =>
    {
        vi.unstubAllEnvs();
    });

    it('holds one TypeScript 6 row for each project and each recorded module', () =>
    {
        expect(golden.typescript).toMatch(/^6\./);
        expect(Object.keys(golden.projects)).toEqual(Object.keys(cases));
        expect(Object.keys(golden.modules)).toEqual(recordedModules().map((entry) => entry.id));
    });

    it('holds canaries that report only when lib.dom and the azerothjs types are read', () =>
    {
        expect(golden.projects['canary:lib-dom']?.findings.join('\n')).toContain('(event: PointerEvent) =>');
        expect(golden.projects['canary:azerothjs']?.findings.join('\n')).toContain('ForProps<number>');
    });

    it.each(Object.entries(cases))('%s', { timeout: 60_000 }, (id, project) =>
    {
        expect(runCase(tsc, project)).toEqual(golden.projects[id]);
    });

    it('places the findings of every recorded module', { timeout: 120_000 }, () =>
    {
        const rows = runModules(tsc);
        const differing = Object.entries(golden.modules).filter(([id, row]) => JSON.stringify(rows[id]) !== JSON.stringify(row));
        expect(differing.map(([id, row]) => ({ id, row: rows[id], golden: row }))).toEqual([]);
    });
});
