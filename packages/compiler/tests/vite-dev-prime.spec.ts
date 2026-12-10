// @vitest-environment node
//
// The dev server primes its incremental checker with every `.azeroth` file under the resolved Vite
// root, skipping node_modules, dist, build and dot-directories; a build primes nothing up front.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { azeroth } from '../src/vite.ts';

const primed = vi.hoisted((): string[][] => []);

vi.mock('../src/typecheck-ts.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../src/typecheck-ts.ts')>()),
    createIncrementalChecker: () => ({
        prime: (files: readonly string[]): void =>
        {
            primed.push([...files]);
        }
    })
}));

let root: string;

beforeAll(() =>
{
    root = mkdtempSync(path.join(tmpdir(), 'azeroth-dev-prime-'));
    for (const rel of ['src/App.azeroth', 'src/nested/Card.azeroth', 'src/main.ts', 'node_modules/ui/Button.azeroth', 'dist/App.azeroth', 'build/App.azeroth', '.cache/Old.azeroth'])
    {
        mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        writeFileSync(path.join(root, rel), '');
    }
});

afterAll(() =>
{
    rmSync(root, { recursive: true, force: true });
});

beforeEach(() =>
{
    primed.length = 0;
});

/** Runs configResolved with `command`, then buildStart, on a fresh plugin. */
function start(command: 'serve' | 'build'): void
{
    const plugin = azeroth();
    (plugin.configResolved as (resolved: { root: string; command: string }) => void)({ root, command });
    (plugin.buildStart as () => void).call({});
}

describe('azeroth() plugin - the dev checker prime', () =>
{
    it('primes every .azeroth file under the resolved root once', () =>
    {
        start('serve');
        expect(primed).toHaveLength(1);
        expect(primed[0]?.map((file) => path.relative(root, file).replace(/\\/g, '/')).sort()).toEqual(['src/App.azeroth', 'src/nested/Card.azeroth']);
    });

    it('primes nothing at build start', () =>
    {
        start('build');
        expect(primed).toEqual([]);
    });
});
