// @vitest-environment node
//
// How often azeroth-tsc projects a component, and what becomes of a fault of the projection itself.
import { describe, expect, it, vi } from 'vitest';
import path from 'node:path';

import { watchTsc } from '../../src/check/tsc.ts';
import { config, project, run } from './projects.ts';

const counted = vi.hoisted(() => ({ projected: 0, diagnosed: 0 }));

vi.mock('../../src/project.ts', async (original) =>
{
    const real = await original<typeof import('../../src/project.ts')>();
    return { ...real, generateVirtualCode: (source: string): unknown =>
    {
        counted.projected++;
        if (source.includes('Faulty'))
        {
            throw new TypeError('a fault of the projection');
        }
        return real.generateVirtualCode(source);
    } };
});

vi.mock('../../src/diagnostics.ts', async (original) =>
{
    const real = await original<typeof import('../../src/diagnostics.ts')>();
    return { ...real, diagnoseModule: (source: string): unknown =>
    {
        counted.diagnosed++;
        return real.diagnoseModule(source);
    } };
});

const component = (name: string, text: string): string => `export default component ${ name }()\n{\n    <p>${ text }</p>\n}\n`;

describe('the projection of a component', () =>
{
    it('is made anew by a later pass only where the text has changed', () =>
    {
        const app = project('kept', { 'tsconfig.json': config(), 'src/A.azeroth': component('A', 'x'), 'src/B.azeroth': component('B', 'x'), 'src/C.azeroth': component('C', 'x') });
        const watcher = watchTsc({ cwd: app, write: () => undefined });
        try
        {
            expect(counted).toEqual({ projected: 3, diagnosed: 3 });
            watcher.recheck();
            expect(counted).toEqual({ projected: 3, diagnosed: 3 });
            project('kept', { 'src/B.azeroth': component('B', 'y') });
            watcher.recheck();
            expect(counted).toEqual({ projected: 4, diagnosed: 4 });
        }
        finally
        {
            watcher.close();
        }
    });

    it('ends the run where it fails by a fault of its own, and names the file', () =>
    {
        // Served as it stands and said nothing of, the component would pass.
        const app = project('fault', { 'tsconfig.json': config(), 'src/Faulty.azeroth': component('Faulty', 'x') });
        expect(() => run(app)).toThrow(new RegExp(`could not project .*${ path.basename(app) }/src/Faulty\\.azeroth for the type check: a fault of the projection`));
    });
});
