// @vitest-environment node
//
// A `.azeroth` file in a cloned repository is untrusted input, so nothing it or its tsconfig names may
// bring a `.azeroth` file from outside the checked directory into the program: an import reports
// TS2307, a reference TS6053, and the file is never read, so none of its content can surface in a
// diagnostic. Reads are seen where the compiler and the type-check server make them, and classified when they happen, by
// native real path; every run must also show a read inside, so a row cannot pass because nothing is seen.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs, { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { runTsc, watchTsc } from '../../src/check/tsc.ts';
import { observed } from './observed.ts';

vi.mock('node:fs', async (original) => (await import('./observed.ts')).observedFs(await original()));
vi.mock('typescript7/sync', async (original) => (await import('./observed.ts')).observedApi(await original()));

const OUTSIDE = 'INERT_OUTSIDE_ROOT_MARKER';
const INSIDE = 'INERT_INSIDE_ROOT_MARKER';
const DECLARED = 'INERT_DECLARATION_MARKER';
const realpathNative = fs.realpathSync.native;

let base: string;
let root: string;
const links: string[] = [];

const slashes = (file: string): string => file.replace(/\\/g, '/');

const write = (file: string, text: string): void =>
{
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
};

const link = (at: string, target: string): void =>
{
    mkdirSync(path.dirname(at), { recursive: true });
    symlinkSync(target, at, 'junction');
    links.push(at);
};

const unlink = (at: string): void =>
{
    unlinkSync(at);
    links.splice(links.indexOf(at), 1);
};

/** The 8.3 short spelling of an existing Windows path, or null where the volume has none. Verbatim arguments keep the quotes cmd /s needs. */
function shortPath(file: string): string | null
{
    if (process.platform !== 'win32')
    {
        return null;
    }
    const short = spawnSync('cmd.exe', ['/d', '/s', '/c', `"for %I in ("${ file }") do @echo %~sI"`], { encoding: 'utf8', windowsVerbatimArguments: true }).stdout?.trim() ?? '';
    return short !== '' && short.toLowerCase() !== file.toLowerCase() ? short : null;
}

const config = (extra: Record<string, unknown> = {}): string => JSON.stringify({
    compilerOptions: { strict: true, noEmit: true, skipLibCheck: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', ...extra },
    include: ['src']
});

const typeApp = (name: string, specifier: string): string =>
    `import type { Secret } from '${ specifier }';\nexport const n: Secret = 1;\nexport default component ${ name }() { <p>ok</p> }\n`;

beforeAll(() =>
{
    base = mkdtempSync(path.join(tmpdir(), 'azeroth-resolver-'));
    root = path.join(base, 'project');
    write(path.join(base, 'Secret.azeroth'), `export type Secret = '${ OUTSIDE }';\n`);
    write(path.join(base, 'SecretGlobal.azeroth'), `type SecretGlobal = '${ OUTSIDE }';\n`);
    write(path.join(base, 'SecretLib.azeroth'), `type SecretLib = '${ OUTSIDE }';\n`);
    write(path.join(base, 'Declared.azeroth'), `export type Secret = '${ OUTSIDE }';\n`);
    write(path.join(base, 'Declared.azeroth.d.ts'), `export type Secret = '${ DECLARED }';\n`);
    write(path.join(base, 'outside', 'Linked.azeroth'), `export type Secret = '${ OUTSIDE }';\nexport const own: '${ OUTSIDE }' = 'x';\n`);
    write(path.join(base, 'outside', 'Victim.azeroth'), `export const victim: '${ OUTSIDE }' = 'x';\n`);
    write(path.join(root, 'dist', 'InsideGlobal.azeroth'), `type InsideGlobal = '${ INSIDE }';\n`);
    write(path.join(root, 'node_modules', 'evilpkg', 'package.json'), JSON.stringify({ name: 'evilpkg', types: '../../../Secret.azeroth' }));
    write(path.join(root, 'node_modules', 'inner', 'package.json'), JSON.stringify({ name: 'inner', types: './index.ts' }));
    write(path.join(root, 'node_modules', 'inner', 'index.ts'), 'export type { Secret } from \'./Comp.azeroth\';\n');
    write(path.join(root, 'node_modules', 'inner', 'Comp.azeroth'), `export type Secret = '${ INSIDE }';\n`);
    link(path.join(root, 'dist', 'link'), path.join(base, 'outside'));
    link(path.join(root, 'node_modules', '@x', 'ui'), path.join(base, 'outside'));
    link(path.join(base, 'rootlink'), root);
});

afterAll(() =>
{
    for (const at of [...links].reverse())
    {
        unlinkSync(at);
    }
    rmSync(base, { recursive: true, force: true });
});

describe('azeroth-tsc keeps .azeroth sources inside the checked directory', () =>
{
    /** Runs fn with every read of a `.azeroth` file classified, when it happens, against `dir`. */
    const observe = <T>(dir: string, fn: () => T): { value: T; outside: string[]; inside: string[] } =>
    {
        const prefix = `${ slashes(realpathNative(dir)) }/`;
        const outside: string[] = [];
        const inside: string[] = [];
        observed.beforeRead = (file): void =>
        {
            try
            {
                (slashes(realpathNative(file)).startsWith(prefix) ? inside : outside).push(file);
            }
            catch
            {
                // A missing file has nothing to disclose.
            }
        };
        try
        {
            const value = fn();
            expect(inside.length, 'no read was seen').toBeGreaterThan(0);
            return { value, outside, inside };
        }
        finally
        {
            observed.beforeRead = undefined;
        }
    };

    /** One runTsc pass over `dir` with the given src files and tsconfig; returns its output and reads. */
    const check = (dir: string, files: Record<string, string>, tsconfig: string, cwd = dir): { out: string; outside: string[] } =>
    {
        for (const [name, text] of Object.entries(files))
        {
            write(path.join(dir, 'src', name), text);
        }
        write(path.join(dir, 'tsconfig.json'), tsconfig);
        const chunks: string[] = [];
        const { outside } = observe(dir, () => runTsc({ cwd, write: (text) =>
        {
            chunks.push(text);
        } }));
        return { out: chunks.join(''), outside };
    };

    /** An empty src folder in the shared project, whose rows each write their own. */
    const emptied = (dir: string): string =>
    {
        rmSync(path.join(dir, 'src'), { recursive: true, force: true });
        mkdirSync(path.join(dir, 'src'), { recursive: true });
        return dir;
    };

    it('refuses every import form that leaves the root, resolves the in-root ones, and never reads outside', { timeout: 60_000 }, () =>
    {
        const absolute = slashes(path.join(base, 'Secret.azeroth'));
        const refused: Array<[string, string]> = [
            ['Traversal', '../../Secret.azeroth'],
            ['Extensionless', '../../Secret'],
            ['LeadingSlash', absolute.replace(/^[A-Za-z]:/, '')],
            ['Absolute', absolute],
            ['LowerAbsolute', absolute.toLowerCase()],
            ['TwinName', '../../Secret.azeroth.ts'],
            ['TsName', '../../Secret.ts'],
            ['Alias', '@secret'],
            ['AliasExtensionless', '@secretx'],
            ['PackageTypes', 'evilpkg'],
            ['JunctionImport', '../dist/link/Linked.azeroth'],
            ['NodeModulesJunction', '@x/ui/Linked.azeroth'],
            ['Missing', '../../Missing.azeroth']
        ];
        const files: Record<string, string> = {
            'Inside.azeroth': `export type Secret = '${ INSIDE }';\n`,
            'Control.azeroth': typeApp('Control', './Inside.azeroth'),
            'UseDeclared.azeroth': typeApp('UseDeclared', '../../Declared.azeroth'),
            'RefOut.azeroth': '/// <reference path="../../SecretGlobal.azeroth.ts" />\nexport const g: SecretGlobal = 1;\nexport default component RefOut() { <p>ok</p> }\n',
            'RefIn.azeroth': '/// <reference path="../dist/InsideGlobal.azeroth.ts" />\nexport const h: InsideGlobal = 1;\nexport default component RefIn() { <p>ok</p> }\n'
        };
        for (const [name, specifier] of refused)
        {
            files[`${ name }.azeroth`] = typeApp(name, specifier);
        }
        const { out, outside } = check(emptied(root), files, config({ paths: { '@secret': ['../Secret.azeroth'], '@secretx': ['../Secret'] } }));
        expect(out).not.toContain(OUTSIDE);
        expect(outside).toEqual([]);
        expect(out).toMatch(new RegExp(`src/Control\\.azeroth\\(2,\\d+\\): error TS2322: [^\\n]*${ INSIDE }`));
        for (const [name] of refused)
        {
            expect(out, name).toMatch(new RegExp(`src/${ name }\\.azeroth\\(1,29\\): error TS2307`));
        }
        // An outside file that exists reads exactly like one that does not.
        const line = (name: string): string => (out.split('\n').find((l) => l.startsWith(`src/${ name }.azeroth(1,29)`)) ?? '')
            .replace(name, 'X').replace(/'[^']*'/, "'Y'");
        expect(line('Traversal')).toBe(line('Missing'));
        // A real declaration beside an outside source resolves, as tsc resolves it.
        expect(out).toMatch(new RegExp(`src/UseDeclared\\.azeroth\\(2,\\d+\\): error TS2322: [^\\n]*${ DECLARED }`));
        expect(out).toMatch(/src\/RefOut\.azeroth\(1,\d+\): error TS6053/);
        expect(out).toMatch(new RegExp(`src/RefIn\\.azeroth\\(2,\\d+\\): error TS2322: [^\\n]*${ INSIDE }`));
    });

    it('never reads an outside file a types entry or a lib replacement names', { timeout: 60_000 }, () =>
    {
        const dir = path.join(base, 'config');
        write(path.join(dir, 'types', 'evil', 'package.json'), JSON.stringify({ name: 'evil', types: '../../../SecretGlobal.azeroth' }));
        write(path.join(dir, 'node_modules', '@typescript', 'lib-dom', 'package.json'), JSON.stringify({ name: '@typescript/lib-dom', types: '../../../../SecretLib.azeroth' }));
        const { out, outside } = check(dir, {
            'Uses.azeroth': 'export const g: SecretGlobal = 1;\nexport const l: SecretLib = 1;\nexport default component Uses() { <p>ok</p> }\n'
        }, config({ typeRoots: ['./types'], types: ['evil'], libReplacement: true, lib: ['es2022', 'dom'] }));
        expect(out).not.toContain(OUTSIDE);
        expect(outside).toEqual([]);
        expect(out).toMatch(/src\/Uses\.azeroth\(1,\d+\): error TS2304: Cannot find name 'SecretGlobal'/);
        expect(out).toMatch(/src\/Uses\.azeroth\(2,\d+\): error TS2304: Cannot find name 'SecretLib'/);
    });

    it('shows no component behind an in-root junction that leaves the root', { timeout: 60_000 }, () =>
    {
        // Under src, where the config looks: a link nothing names would prove nothing.
        const at = path.join(emptied(root), 'src', 'out');
        link(at, path.join(base, 'outside'));
        try
        {
            const { out, outside } = check(root, { 'Inside.azeroth': `export type Secret = '${ INSIDE }';\n` }, config());
            expect(out).not.toMatch(/Linked\.azeroth|Victim\.azeroth/);
            expect(out).not.toContain(OUTSIDE);
            expect(outside).toEqual([]);
            expect(out).toContain('Checked 1 file(s) (1 .azeroth, 0 .ts); no type errors.');
        }
        finally
        {
            unlink(at);
        }
    });

    it('neither reads nor names a component a pattern takes in from outside', { timeout: 60_000 }, () =>
    {
        const { out, outside } = check(emptied(root), { 'Inside.azeroth': `export type Secret = '${ INSIDE }';\n` }, JSON.stringify({
            ...JSON.parse(config()) as object, include: ['src', '../outside', '../*.azeroth']
        }));
        expect(outside).toEqual([]);
        expect(out).toBe('Checked 1 file(s) (1 .azeroth, 0 .ts); no type errors.\n');
    });

    it('answers alike for a component an extends entry names, there or not', { timeout: 60_000 }, () =>
    {
        // TypeScript reads a config's base as JSON: what does not parse in it would be printed with its place.
        const extending = (name: string): string =>
        {
            const { out, outside } = check(emptied(root), { 'Inside.azeroth': `export type Secret = '${ INSIDE }';\n` }, JSON.stringify({ ...JSON.parse(config()) as object, extends: name }));
            expect(outside).toEqual([]);
            return out.replaceAll(name, 'X');
        };
        const there = extending('../Secret.azeroth');
        expect(there).toMatch(/^tsconfig\.json\(1,\d+\): error TS6053: File 'X' not found\.$/m);
        expect(there).toBe(extending('../Absent.azeroth'));
        expect(extending('./src/Inside.azeroth')).toContain("error TS6053: File 'X' not found.");
        expect(extending('../Secret.AZEROTH')).toBe(there);
        if (process.platform === 'win32')
        {
            // Windows opens the same file by these names. One that ends otherwise would be asked for with `.json` after it.
            for (const spelled of ['../Secret.azeroth.', '../Secret.azeroth ', '../Secret.azeroth. .', `../${ path.basename(shortPath(path.join(base, 'Secret.azeroth')) ?? 'Secret.azeroth') }`])
            {
                expect(extending(spelled), spelled).toBe(there);
            }
        }
    });

    it('answers alike for a listed component with a declaration file\'s name, there or not', { timeout: 60_000 }, () =>
    {
        // Inside, such a component is an error that names the reason.
        write(path.join(base, 'There.d.azeroth'), `export type Secret = '${ OUTSIDE }';\n`);
        const listing = (name: string): string => check(emptied(root), { 'Inside.azeroth': `export type Secret = '${ INSIDE }';\n` }, JSON.stringify({
            ...JSON.parse(config()) as object, include: undefined, files: ['src/Inside.azeroth', name]
        })).out.replaceAll(name.slice(3), 'X');
        const there = listing('../There.d.azeroth');
        expect(there).toMatch(/error TS6053: File '[^']*X' not found\./);
        expect(there).toBe(listing('../Absent.d.azeroth'));
    });

    it('resolves an in-root component through node_modules when the root is spelled through a junction or 8.3 names', { timeout: 60_000 }, () =>
    {
        const files = {
            'Inside.azeroth': `export type Secret = '${ INSIDE }';\n`,
            'UseInner.azeroth': typeApp('UseInner', 'inner')
        };
        const linked = check(emptied(root), files, config(), path.join(base, 'rootlink'));
        expect(linked.out).toMatch(new RegExp(`UseInner\\.azeroth\\(2,\\d+\\): error TS2322: [^\\n]*${ INSIDE }`));
        const short = shortPath(root);
        if (short !== null)
        {
            const spelled = check(emptied(root), files, config(), short);
            expect(spelled.out).toMatch(new RegExp(`UseInner\\.azeroth\\(2,\\d+\\): error TS2322: [^\\n]*${ INSIDE }`));
        }
    });

    it('refuses a sibling directory that differs only in case, under a case-sensitive parent', { timeout: 60_000 }, (context) =>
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
        const dir = path.join(parent, 'project');
        mkdirSync(dir);
        write(path.join(parent, 'Project', 'Secret.azeroth'), `export type Secret = '${ OUTSIDE }';\n`);
        const files = { 'UseCase.azeroth': typeApp('UseCase', '../../Project/Secret.azeroth') };
        const { out, outside } = check(dir, files, config());
        expect(out).not.toContain(OUTSIDE);
        expect(outside).toEqual([]);
        expect(out).toMatch(/src\/UseCase\.azeroth\(1,29\): error TS2307/);
        // TypeScript takes both spellings for one file: having refused the one outside must not hide the one inside.
        write(path.join(dir, 'Secret.azeroth'), `export type Secret = '${ INSIDE }';\n`);
        const both = check(dir, { ...files, 'UseInside.azeroth': typeApp('UseInside', '../Secret.azeroth') }, config());
        expect(both.out).not.toContain(OUTSIDE);
        expect(both.outside).toEqual([]);
        expect(both.out).toMatch(new RegExp(`src/UseInside\\.azeroth\\(2,\\d+\\): error TS2322: [^\\n]*${ INSIDE }`));
    });

    it('judges a file by where it points when it is read, not when its folder was listed', { timeout: 60_000 }, () =>
    {
        const dir = path.join(base, 'swap');
        const swap = path.join(dir, 'src', 'swap');
        write(path.join(dir, 'tsconfig.json'), config());
        write(path.join(swap, 'Victim.azeroth'), `export const victim: '${ INSIDE }' = 'x';\n`);
        write(path.join(dir, 'src', 'Control.azeroth'), `export const control: '${ INSIDE }' = 'x';\n`);
        let swapped = false;
        // The listing judges the folder while it lies in the root; right after that, the folder becomes a junction to an
        // outside one, before any component is read.
        const hook = vi.spyOn(fs.realpathSync, 'native').mockImplementation((file, options) =>
        {
            const real = realpathNative(file, options);
            if (!swapped && slashes(String(file)).endsWith('/src/swap'))
            {
                swapped = true;
                expect(observed.reads.filter((each) => each.endsWith('Victim.azeroth'))).toEqual([]);
                renameSync(swap, `${ swap }-real`);
                link(swap, path.join(base, 'outside'));
            }
            return real;
        });
        const chunks: string[] = [];
        let outside: string[];
        observed.reads.length = 0;
        try
        {
            ({ outside } = observe(dir, () => runTsc({ cwd: dir, write: (text) =>
            {
                chunks.push(text);
            } })));
        }
        finally
        {
            hook.mockRestore();
            if (swapped)
            {
                unlink(swap);
                renameSync(`${ swap }-real`, swap);
            }
        }
        expect(swapped).toBe(true);
        expect(chunks.join('')).toMatch(new RegExp(`src/Control\\.azeroth\\(1,\\d+\\): error TS2322: [^\\n]*${ INSIDE }`));
        expect(chunks.join('')).not.toContain(OUTSIDE);
        expect(outside).toEqual([]);
        // Listed, and gone by the time it is read: not passed over in silence.
        expect(chunks.join('')).toMatch(/^error TS6053: File '[^']*\/src\/swap\/Victim\.azeroth' not found\./m);
    });

    it('re-checks a watch session after an empty first pass and follows a retargeted link only while it stays inside', { timeout: 90_000 }, () =>
    {
        const dir = path.join(base, 'watch');
        const at = path.join(dir, 'src', 'link');
        write(path.join(dir, 'tsconfig.json'), config());
        mkdirSync(path.join(dir, 'src'), { recursive: true });
        write(path.join(dir, 'dist', 'real', 'Real.azeroth'), `export const real: '${ INSIDE }' = 'x';\n`);
        let chunks: string[] = [];
        const watcher = watchTsc({ cwd: dir, write: (text) =>
        {
            chunks.push(text);
        } });
        const pass = (): { out: string; outside: string[] } =>
        {
            chunks = [];
            const { outside } = observe(dir, () => watcher.recheck());
            return { out: chunks.join(''), outside };
        };
        try
        {
            write(path.join(dir, 'src', 'Late.azeroth'), `export const late: '${ INSIDE }' = 'x';\nexport default component Late() { <p>ok</p> }\n`);
            const late = pass();
            expect(late.out).toMatch(new RegExp(`src/Late\\.azeroth\\(1,\\d+\\): error TS2322: [^\\n]*${ INSIDE }`));

            link(at, path.join(dir, 'dist', 'real'));
            expect(pass().out).toMatch(/src\/link\/Real\.azeroth\(1,\d+\): error TS2322/);

            unlink(at);
            link(at, path.join(base, 'outside'));
            const out = pass();
            expect(out.out).not.toContain(OUTSIDE);
            expect(out.out).not.toMatch(/Linked\.azeroth/);
            expect(out.outside).toEqual([]);

            unlink(at);
            link(at, path.join(dir, 'dist', 'real'));
            expect(pass().out).toMatch(/src\/link\/Real\.azeroth\(1,\d+\): error TS2322/);
        }
        finally
        {
            watcher.close();
            if (links.includes(at))
            {
                unlink(at);
            }
        }
    });

    it('never reads an outside twin a tsconfig files entry names', { timeout: 60_000 }, () =>
    {
        const { out, outside } = check(path.join(base, 'files'), { 'Inside.azeroth': `export type Secret = '${ INSIDE }';\n` }, JSON.stringify({
            compilerOptions: { strict: true, noEmit: true, skipLibCheck: true },
            files: ['../Secret.azeroth.ts', '../Absent.azeroth.ts'],
            include: ['src']
        }));
        expect(out).not.toContain(OUTSIDE);
        expect(outside).toEqual([]);
        // One that is there reads like one that is not.
        const said = (name: string): string | undefined => out.split('\n').find((line) => line.includes(`/${ name }.azeroth'`))?.replace(name, 'X');
        expect(said('Secret')).toMatch(/^error TS6053: File '[^']*\/X\.azeroth' not found\.$/);
        expect(said('Secret')).toBe(said('Absent'));
    });
});
