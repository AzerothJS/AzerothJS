// @vitest-environment node
//
// azeroth-tsc in a folder with no tsconfig.json: the checker falls back to its default options and
// still reports a real type error, so an empty result means a clean file, not a dead pipeline.
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { OnDisk } from './on-disk.ts';

beforeAll(() =>
{
    // With a tsconfig.json anywhere above, the checker would take the config branch instead.
    for (let at = tmpdir(); at !== path.dirname(at); at = path.dirname(at))
    {
        expect(existsSync(path.join(at, 'tsconfig.json')), at).toBe(false);
    }
});

describe('the checker without a tsconfig', () =>
{
    it('reports nothing for a clean component', { timeout: 30_000 }, () =>
    {
        expect(new OnDisk(null).check('Scratch.azeroth', 'export default component Scratch()\n{\n    <p>ok</p>\n}\n')).toEqual([]);
    });

    it('reports a seeded type error on its line', { timeout: 30_000 }, () =>
    {
        const found = new OnDisk(null).check('Broken.azeroth', "export const n: number = 'x';\nexport default component Broken()\n{\n    <p>ok</p>\n}\n");
        const errors = found.filter((diagnostic) => diagnostic.code === 2322);
        expect(errors).toHaveLength(1);
        expect(errors[0]?.range.start.line).toBe(0);
    });
});
