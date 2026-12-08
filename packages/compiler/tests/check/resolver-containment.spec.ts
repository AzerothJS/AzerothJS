// @vitest-environment node
//
// A `.azeroth` file in a cloned repository is untrusted input, so its imports must not reach a
// `.azeroth` file outside the project root: azeroth-tsc reports TS2307 and never reads the file,
// so none of its content can surface in a diagnostic. The engine is picked once per module graph,
// so each arm reloads the checker with its engine forced and asserts which one answered.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';

import type { runTsc as RunTsc } from '../../src/check/tsc.ts';

const OUTSIDE = 'INERT_OUTSIDE_ROOT_MARKER';
const INSIDE = 'INERT_INSIDE_ROOT_MARKER';

let base: string;
let root: string;

beforeAll(() =>
{
    base = mkdtempSync(path.join(tmpdir(), 'azeroth-resolver-'));
    root = path.join(base, 'project');
    mkdirSync(path.join(root, 'src'), { recursive: true });
    writeFileSync(path.join(base, 'Secret.azeroth'), `export type Secret = '${ OUTSIDE }';\n`);
    writeFileSync(path.join(root, 'src', 'Inside.azeroth'), `export type Secret = '${ INSIDE }';\n`);
    writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({
        compilerOptions: { strict: true, noEmit: true, skipLibCheck: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler' },
        include: ['src']
    }));
});

afterAll(() =>
{
    rmSync(base, { recursive: true, force: true });
});

const absolute = (): string => path.join(base, 'Secret.azeroth').replace(/\\/g, '/');

/** Reads of a file named Secret.azeroth outside the project root, in any spelling of its path. */
const outsideReads = (reads: string[]): string[] =>
{
    const inside = path.resolve(root).toLowerCase() + path.sep;
    return reads.filter((file) => /[\\/]Secret\.azeroth$/i.test(file) && !path.resolve(file).toLowerCase().startsWith(inside));
};

describe.each(['classic'])('azeroth-tsc on the %s engine keeps imports inside the project root', (engine) =>
{
    let run: typeof RunTsc;

    beforeAll(async () =>
    {
        vi.resetModules();
        vi.stubEnv('AZEROTH_NATIVE_TS', engine === 'classic' ? '0' : '1');
        ({ runTsc: run } = await import('../../src/check/tsc.ts'));
        const { loadNativeTs } = await import('../../src/native-ts.ts');
        expect(loadNativeTs() === null).toBe(engine === 'classic');
    });

    afterAll(() =>
    {
        vi.unstubAllEnvs();
    });

    /** Checks an App.azeroth whose only error is assigning 1 to the imported type; returns the output and every file read. */
    const check = (specifier: string): { out: string; reads: string[] } =>
    {
        writeFileSync(path.join(root, 'src', 'App.azeroth'),
            `import type { Secret } from '${ specifier }';\nexport const n: Secret = 1;\nexport default component App() { <p>ok</p> }\n`);
        const chunks: string[] = [];
        const readFile = vi.spyOn(ts.sys, 'readFile');
        try
        {
            run({ cwd: root, project: path.join(root, 'tsconfig.json'), write: (text) =>
            {
                chunks.push(text);
            } });
            return { out: chunks.join(''), reads: readFile.mock.calls.map(([file]) => file) };
        }
        finally
        {
            readFile.mockRestore();
        }
    };

    it('resolves an import inside the root and prints its type', { timeout: 30_000 }, () =>
    {
        const { out, reads } = check('./Inside.azeroth');
        expect(out).toContain(INSIDE);
        expect(reads.some((file) => /[\\/]Inside\.azeroth$/i.test(file))).toBe(true);
    });

    it.each([
        ['a traversal', (): string => '../../Secret.azeroth'],
        ['an extensionless traversal', (): string => '../../Secret'],
        ['a leading-slash path', (): string => absolute().replace(/^[A-Za-z]:/, '')],
        ['an absolute path', absolute]
    ])('refuses %s out of the root with TS2307 and never reads it', { timeout: 30_000 }, (_label, specifier) =>
    {
        const { out, reads } = check(specifier());
        expect(out).toMatch(/error TS2307/);
        expect(out).not.toContain(OUTSIDE);
        expect(outsideReads(reads)).toEqual([]);
    });
});
