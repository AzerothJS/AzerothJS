// @vitest-environment node
//
// One raw control character makes a whole file binary to git, grep and ripgrep: its changes show
// as "Bin 4807 -> 4812 bytes" in review, and code search skips it without saying so. Three files
// were in that state, one of them runtime source. Write the escape (`\u0000`, `\u001b`) instead.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const TEXT = /\.(?:azeroth|css|html|json|md|mjs|ts|yml)$/;
const SKIPPED = new Set(['node_modules', 'dist', 'coverage', '.git']);
// Everything below a space except tab, line feed and carriage return.
const CONTROL = new RegExp('[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f]');

function* textFiles(dir: string): Generator<string>
{
    for (const entry of readdirSync(dir, { withFileTypes: true }))
    {
        if (entry.isDirectory() && !SKIPPED.has(entry.name))
        {
            yield* textFiles(join(dir, entry.name));
        }
        else if (entry.isFile() && TEXT.test(entry.name))
        {
            yield join(dir, entry.name);
        }
    }
}

describe('source files stay text', () =>
{
    it('no source, test, script or document carries a raw control character', () =>
    {
        const files = ['packages', 'scripts', '.github'].flatMap((dir) => [...textFiles(join(ROOT, dir))]);
        const offenders = files.flatMap((file) =>
        {
            const line = readFileSync(file, 'utf8').split('\n').findIndex((text) => CONTROL.test(text));
            return line === -1 ? [] : [`${ relative(ROOT, file) }:${ line + 1 }`];
        });

        // The walk itself is checked, so an empty list cannot come from looking in the wrong place.
        expect(files.length).toBeGreaterThan(500);
        expect(offenders).toEqual([]);
    });
});
