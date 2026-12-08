// @vitest-environment node
//
// azeroth-tsc in a folder with no tsconfig.json: the checker falls back to its default options and
// still reports a real type error, so an empty result means a clean file, not a dead pipeline.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

import { AzerothChecker } from '../../src/check/checker.ts';

let dir: string;

beforeAll(() =>
{
    dir = mkdtempSync(path.join(tmpdir(), 'azeroth-no-config-'));
    // With a tsconfig.json anywhere above, the checker would take the config branch instead.
    expect(ts.findConfigFile(dir, (file) => ts.sys.fileExists(file), 'tsconfig.json')).toBeUndefined();
});

afterAll(() =>
{
    rmSync(dir, { recursive: true, force: true });
});

describe('the checker without a tsconfig', () =>
{
    it('reports nothing for a clean component', { timeout: 30_000 }, () =>
    {
        const checker = new AzerothChecker(dir);
        const uri = pathToFileURL(path.join(dir, 'Scratch.azeroth')).href;
        checker.didChange(uri, 'export default component Scratch()\n{\n    <p>ok</p>\n}\n');
        expect(checker.getDiagnostics(uri)).toEqual([]);
    });

    it('reports a seeded type error on its line', { timeout: 30_000 }, () =>
    {
        const checker = new AzerothChecker(dir);
        const uri = pathToFileURL(path.join(dir, 'Broken.azeroth')).href;
        checker.didChange(uri, "export const n: number = 'x';\nexport default component Broken()\n{\n    <p>ok</p>\n}\n");
        const errors = checker.getDiagnostics(uri).filter((diagnostic) => diagnostic.code === 2322);
        expect(errors).toHaveLength(1);
        expect(errors[0]?.range.start.line).toBe(0);
    });
});
