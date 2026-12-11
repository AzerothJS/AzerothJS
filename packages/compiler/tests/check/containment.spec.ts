// @vitest-environment node
//
// A `.azeroth` file inside a cloned repository is untrusted input, so the checker reads a `.azeroth`
// source only when its real path lies inside the real path of the checked directory. containedIn
// compares native real paths exactly, so every spelling of one file gets one answer, a link is judged
// by where it points, and a missing file is refused. uriToPath must resolve the dot-segments an
// encoded URI hides before the path reaches the filesystem.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { containedIn } from '../../src/check/containment.ts';
import { uriToPath } from '../../src/check/uri.ts';

let base: string;
let root: string;
let sibling: string;
const links: string[] = [];

/** The 8.3 short spelling of an existing Windows path, or null where the volume has none. Verbatim arguments keep the quotes cmd /s needs. */
function shortPath(file: string): string | null
{
    const short = spawnSync('cmd.exe', ['/d', '/s', '/c', `"for %I in ("${ file }") do @echo %~sI"`], { encoding: 'utf8', windowsVerbatimArguments: true }).stdout?.trim() ?? '';
    return short !== '' && short.toLowerCase() !== file.toLowerCase() ? short : null;
}

beforeAll(() =>
{
    base = mkdtempSync(path.join(tmpdir(), 'azeroth-containment-'));
    root = path.join(base, 'project');
    mkdirSync(path.join(root, 'src'), { recursive: true });
    mkdirSync(path.join(base, 'project-evil'), { recursive: true });
    sibling = path.join(root, 'src', 'Sibling.azeroth');
    writeFileSync(sibling, 'component B() { <div>y</div> }');
    writeFileSync(path.join(base, 'Secret.azeroth'), 'export const KEY = "INERT_CONTAINMENT_MARKER";');
    writeFileSync(path.join(base, 'project-evil', 'x.azeroth'), 'export const KEY = "INERT_CONTAINMENT_MARKER";');
    symlinkSync(base, path.join(root, 'src', 'out'), 'junction');
    links.push(path.join(root, 'src', 'out'));
    symlinkSync(root, path.join(base, 'rootlink'), 'junction');
    links.push(path.join(base, 'rootlink'));
});

afterAll(() =>
{
    for (const at of links)
    {
        unlinkSync(at);
    }
    rmSync(base, { recursive: true, force: true });
});

describe('containedIn', () =>
{
    it('admits an existing file inside the root', () =>
    {
        expect(containedIn(root)(sibling)).toBe(true);
    });

    it.each([
        ['a traversal', (): string => path.resolve(root, 'src', '../../Secret.azeroth')],
        ['a sibling directory with a shared prefix', (): string => path.join(base, 'project-evil', 'x.azeroth')],
        ['a junction inside the root that points out', (): string => path.join(root, 'src', 'out', 'Secret.azeroth')],
        ['a file that does not exist', (): string => path.join(root, 'src', 'NotYet.azeroth')]
    ])('refuses %s', (_label, file) =>
    {
        expect(containedIn(root)(file())).toBe(false);
    });

    it('admits an in-root file reached through a link to the root, either way round', () =>
    {
        expect(containedIn(path.join(base, 'rootlink'))(sibling)).toBe(true);
        expect(containedIn(root)(path.join(base, 'rootlink', 'src', 'Sibling.azeroth'))).toBe(true);
    });

    it.runIf(process.platform === 'win32')('admits the lower-case and \\\\?\\ spellings of an in-root file on Windows', () =>
    {
        const long = realpathSync.native(sibling);
        expect(containedIn(root)(long.toLowerCase())).toBe(true);
        expect(containedIn(root)(`\\\\?\\${ long }`)).toBe(true);
    });

    it.runIf(process.platform === 'win32')('admits the 8.3 spelling of an in-root file on Windows', (context) =>
    {
        const short = shortPath(realpathSync.native(sibling));
        if (short === null)
        {
            context.skip();
        }
        expect(containedIn(root)(short ?? '')).toBe(true);
    });

    it.runIf(process.platform === 'win32')('refuses an in-root file spelled through the administrative share', () =>
    {
        const long = realpathSync.native(sibling);
        const share = `\\\\localhost\\${ long[0] }$${ long.slice(2) }`;
        expect(containedIn(root)(share)).toBe(false);
    });

    it('refuses a sibling directory that differs only in case, under a case-sensitive parent', (context) =>
    {
        const parent = path.join(base, 'cs');
        mkdirSync(parent);
        if (process.platform === 'win32')
        {
            try
            {
                execFileSync('fsutil', ['file', 'setCaseSensitiveInfo', parent, 'enable'], { stdio: 'ignore' });
            }
            catch
            {
                context.skip();
            }
        }
        mkdirSync(path.join(parent, 'project'));
        mkdirSync(path.join(parent, 'Project'));
        writeFileSync(path.join(parent, 'Project', 'Secret.azeroth'), 'export const KEY = "INERT_CONTAINMENT_MARKER";');
        expect(containedIn(path.join(parent, 'project'))(path.join(parent, 'Project', 'Secret.azeroth'))).toBe(false);
    });

    it('admits nothing under a root that does not exist', () =>
    {
        expect(containedIn(path.join(base, 'missing'))(sibling)).toBe(false);
    });

    it('throws when an existing root cannot be resolved, rather than check nothing', () =>
    {
        const native = vi.spyOn(fs.realpathSync, 'native').mockImplementation(() =>
        {
            throw Object.assign(new Error('EISDIR: illegal operation on a directory, realpath'), { code: 'EISDIR' });
        });
        try
        {
            expect(() => containedIn(root)).toThrow(/EISDIR/);
        }
        finally
        {
            native.mockRestore();
        }
    });
});

describe('uriToPath resolves dot-segments the encoding hid', () =>
{
    it('collapses an ENCODED traversal, which only becomes one after decoding', () =>
    {
        // `%2e%2e` passes any pre-decode `..` check untouched; this is the only point where it
        // is visible as a traversal, and the result goes straight to the filesystem.
        expect(uriToPath('file:///project/%2e%2e/%2e%2e/etc/passwd')).toBe('/etc/passwd');
        expect(uriToPath('file:///project/src/%2E%2E/App.azeroth')).toBe('/project/App.azeroth');
    });

    it('collapses a plain traversal too', () =>
    {
        expect(uriToPath('file:///a/b/../c/App.azeroth')).toBe('/a/c/App.azeroth');
        expect(uriToPath('file:///a/./b/App.azeroth')).toBe('/a/b/App.azeroth');
    });

    it('never climbs above the root', () =>
    {
        expect(uriToPath('file:///../../../etc/passwd')).toBe('/etc/passwd');
    });

    it('leaves an ordinary path alone', () =>
    {
        expect(uriToPath('file:///project/src/App.azeroth')).toBe('/project/src/App.azeroth');
        expect(uriToPath('/already/a/path.azeroth')).toBe('/already/a/path.azeroth');
    });

    it('still handles a Windows drive URI', () =>
    {
        expect(uriToPath('file:///c%3A/app/App.azeroth')).toBe('c:/app/App.azeroth');
    });
});
