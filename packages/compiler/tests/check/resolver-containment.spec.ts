// @vitest-environment node
//
// A `.azeroth` file in a cloned repository is untrusted input, so nothing it or its tsconfig names may
// bring a `.azeroth` file from outside the checked directory into the program: an import reports
// TS2307, a reference TS6053, and the file is never read, so none of its content can surface in a
// diagnostic. Reads are classified when they happen, by native real path. Each engine arm reloads the
// checker with its engine forced and checks on every run which engine answered; rows share few runs,
// since each native run keeps a tsc.exe and an exit listener until the process exits.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs, { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';

import type { runTsc as RunTsc, watchTsc as WatchTsc } from '../../src/check/tsc.ts';
import { AzerothProject } from '../../src/check/ts-project.ts';

const OUTSIDE = 'INERT_OUTSIDE_ROOT_MARKER';
const INSIDE = 'INERT_INSIDE_ROOT_MARKER';
const DECLARED = 'INERT_DECLARATION_MARKER';
const LIB = /[\\/]lib\.[\w.]+\.d\.ts$/;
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

describe.each(['classic', 'native'])('azeroth-tsc on the %s engine keeps .azeroth sources inside the checked directory', (engine) =>
{
    let run: typeof RunTsc;
    let watch: typeof WatchTsc;

    beforeAll(async () =>
    {
        vi.resetModules();
        vi.stubEnv('AZEROTH_NATIVE_TS', engine === 'classic' ? '0' : '1');
        ({ runTsc: run, watchTsc: watch } = await import('../../src/check/tsc.ts'));
        const { loadNativeTs } = await import('../../src/native-ts.ts');
        expect(loadNativeTs() === null).toBe(engine === 'classic');
    });

    afterAll(() =>
    {
        vi.unstubAllEnvs();
    });

    /** Runs fn with every ts.sys read of a `.azeroth` file classified, when it happens, against `dir`. */
    const observe = <T>(dir: string, fn: () => T): { value: T; outside: string[]; libReads: number } =>
    {
        const inside = `${ slashes(realpathNative(dir)) }/`;
        const outside: string[] = [];
        let libReads = 0;
        const read = ts.sys.readFile;
        const spy = vi.spyOn(ts.sys, 'readFile').mockImplementation((file, encoding) =>
        {
            if (LIB.test(file))
            {
                libReads++;
            }
            if (/\.azeroth$/i.test(file))
            {
                try
                {
                    if (!slashes(realpathNative(file)).startsWith(inside))
                    {
                        outside.push(file);
                    }
                }
                catch
                {
                    // A missing file has nothing to disclose.
                }
            }
            return read.call(ts.sys, file, encoding);
        });
        try
        {
            return { value: fn(), outside, libReads };
        }
        finally
        {
            spy.mockRestore();
        }
    };

    /** One runTsc pass over `dir` with the given src files and tsconfig; returns its output and reads. */
    const check = (dir: string, files: Record<string, string>, tsconfig: string, cwd = dir): { out: string; outside: string[]; libReads: number } =>
    {
        rmSync(path.join(dir, 'src'), { recursive: true, force: true });
        for (const [name, text] of Object.entries(files))
        {
            write(path.join(dir, 'src', name), text);
        }
        write(path.join(dir, 'tsconfig.json'), tsconfig);
        const chunks: string[] = [];
        const { outside, libReads } = observe(dir, () => run({ cwd, write: (text) =>
        {
            chunks.push(text);
        } }));
        return { out: chunks.join(''), outside, libReads };
    };

    /** Classic builds a program in this process and reads the lib files through ts.sys; native does not. */
    const expectEngine = (libReads: number): void =>
    {
        expect(libReads > 0).toBe(engine === 'classic');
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
        const { out, outside, libReads } = check(root, files, config({ paths: { '@secret': ['../Secret.azeroth'], '@secretx': ['../Secret'] } }));
        expectEngine(libReads);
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
        const dir = path.join(base, `config-${ engine }`);
        write(path.join(dir, 'types', 'evil', 'package.json'), JSON.stringify({ name: 'evil', types: '../../../SecretGlobal.azeroth' }));
        write(path.join(dir, 'node_modules', '@typescript', 'lib-dom', 'package.json'), JSON.stringify({ name: '@typescript/lib-dom', types: '../../../../SecretLib.azeroth' }));
        const { out, outside, libReads } = check(dir, {
            'Uses.azeroth': 'export const g: SecretGlobal = 1;\nexport const l: SecretLib = 1;\nexport default component Uses() { <p>ok</p> }\n'
        }, config({ typeRoots: ['./types'], types: ['evil'], libReplacement: true, lib: ['es2022', 'dom'] }));
        expectEngine(libReads);
        expect(out).not.toContain(OUTSIDE);
        expect(outside).toEqual([]);
        expect(out).toMatch(/src\/Uses\.azeroth\(1,\d+\): error TS2304: Cannot find name 'SecretGlobal'/);
        expect(out).toMatch(/src\/Uses\.azeroth\(2,\d+\): error TS2304: Cannot find name 'SecretLib'/);
    });

    it('does not follow an in-root junction out of the root while discovering', { timeout: 60_000 }, () =>
    {
        const at = path.join(root, 'src-link');
        const { out, outside, libReads } = (() =>
        {
            link(at, path.join(base, 'outside'));
            try
            {
                return check(root, { 'Inside.azeroth': `export type Secret = '${ INSIDE }';\n` }, JSON.stringify({
                    compilerOptions: { strict: true, noEmit: true, skipLibCheck: true },
                    include: ['src']
                }));
            }
            finally
            {
                unlink(at);
            }
        })();
        expectEngine(libReads);
        expect(out).not.toMatch(/Linked\.azeroth/);
        expect(out).not.toContain(OUTSIDE);
        expect(outside).toEqual([]);
        expect(out).toContain('(1 .azeroth, 0 .ts)');
    });

    it('resolves an in-root component through node_modules when the root is spelled through a junction or 8.3 names', { timeout: 60_000 }, () =>
    {
        const files = {
            'Inside.azeroth': `export type Secret = '${ INSIDE }';\n`,
            'UseInner.azeroth': typeApp('UseInner', 'inner')
        };
        const linked = check(root, files, config(), path.join(base, 'rootlink'));
        expectEngine(linked.libReads);
        expect(linked.out).toMatch(new RegExp(`UseInner\\.azeroth\\(2,\\d+\\): error TS2322: [^\\n]*${ INSIDE }`));
        const short = shortPath(root);
        if (short !== null)
        {
            const spelled = check(root, files, config(), short);
            expectEngine(spelled.libReads);
            expect(spelled.out).toMatch(new RegExp(`UseInner\\.azeroth\\(2,\\d+\\): error TS2322: [^\\n]*${ INSIDE }`));
        }
    });

    it('refuses a sibling directory that differs only in case, under a case-sensitive parent', { timeout: 60_000 }, (context) =>
    {
        const parent = path.join(base, `cs-${ engine }`);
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
        const { out, outside, libReads } = check(dir, { 'UseCase.azeroth': typeApp('UseCase', '../../Project/Secret.azeroth') }, config());
        expectEngine(libReads);
        expect(out).not.toContain(OUTSIDE);
        expect(outside).toEqual([]);
        expect(out).toMatch(/src\/UseCase\.azeroth\(1,29\): error TS2307/);
    });

    it('judges a file by where it points when it is read, not when it was discovered', { timeout: 60_000 }, () =>
    {
        const dir = path.join(base, `swap-${ engine }`);
        const swap = path.join(dir, 'src', 'swap');
        write(path.join(dir, 'tsconfig.json'), config());
        write(path.join(swap, 'Victim.azeroth'), `export const victim: '${ INSIDE }' = 'x';\n`);
        // A control keeps the pass building a program once the victim is refused.
        write(path.join(dir, 'src', 'Control.azeroth'), `export const control: '${ INSIDE }' = 'x';\n`);
        let swapped = false;
        // The first containment check of the victim (discovery) sees the in-root file; right after
        // it, the folder becomes a junction to an outside one.
        const hook = vi.spyOn(fs.realpathSync, 'native').mockImplementation((file, options) =>
        {
            const real = realpathNative(file, options);
            if (!swapped && slashes(String(file)).endsWith('/src/swap/Victim.azeroth'))
            {
                swapped = true;
                renameSync(swap, `${ swap }-real`);
                link(swap, path.join(base, 'outside'));
            }
            return real;
        });
        const chunks: string[] = [];
        let result: { outside: string[]; libReads: number };
        try
        {
            result = observe(dir, () => run({ cwd: dir, write: (text) =>
            {
                chunks.push(text);
            } }));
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
        expectEngine(result.libReads);
        expect(chunks.join('')).toMatch(new RegExp(`src/Control\\.azeroth\\(1,\\d+\\): error TS2322: [^\\n]*${ INSIDE }`));
        expect(chunks.join('')).not.toContain(OUTSIDE);
        expect(result.outside).toEqual([]);
    });

    it('re-checks a watch session after an empty first pass and follows a retargeted link only while it stays inside', { timeout: 90_000 }, () =>
    {
        const dir = path.join(base, `watch-${ engine }`);
        const at = path.join(dir, 'src', 'link');
        write(path.join(dir, 'tsconfig.json'), config());
        mkdirSync(path.join(dir, 'src'), { recursive: true });
        write(path.join(dir, 'dist', 'real', 'Real.azeroth'), `export const real: '${ INSIDE }' = 'x';\n`);
        let chunks: string[] = [];
        const watcher = watch({ cwd: dir, write: (text) =>
        {
            chunks.push(text);
        } });
        const pass = (): { out: string; outside: string[]; libReads: number } =>
        {
            chunks = [];
            const { outside, libReads } = observe(dir, () => watcher.recheck());
            return { out: chunks.join(''), outside, libReads };
        };
        try
        {
            write(path.join(dir, 'src', 'Late.azeroth'), `export const late: '${ INSIDE }' = 'x';\nexport default component Late() { <p>ok</p> }\n`);
            const late = pass();
            expectEngine(late.libReads);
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
        const dir = path.join(base, `files-${ engine }`);
        // The checker may still fail on the missing root file; what it must not do is read or print it.
        let failure = '';
        let result: { out: string; outside: string[]; libReads: number } = { out: '', outside: [], libReads: 0 };
        try
        {
            result = check(dir, { 'Inside.azeroth': `export type Secret = '${ INSIDE }';\n` }, JSON.stringify({
                compilerOptions: { strict: true, noEmit: true, skipLibCheck: true },
                files: ['../Secret.azeroth.ts'],
                include: ['src']
            }));
        }
        catch (error)
        {
            failure = String(error);
        }
        expect(`${ result.out }${ failure }`).not.toContain(OUTSIDE);
        expect(result.outside).toEqual([]);
    });
});

describe('AzerothProject reads .azeroth sources only inside its root', () =>
{
    it('refuses an outside file through every read and list it serves', () =>
    {
        write(path.join(root, 'src', 'Inside.azeroth'), `export type Secret = '${ INSIDE }';\n`);
        write(path.join(root, 'tsconfig.json'), config());
        const project = new AzerothProject(root, path.join(root, 'tsconfig.json'));
        const secret = path.join(base, 'Secret.azeroth');
        expect(project.readWorkspaceFile(secret)).toBeUndefined();
        expect(project.getSource(secret)).toBeUndefined();
        expect(project.readWorkspaceFile(path.join(root, 'src', 'Inside.azeroth'))).toContain(INSIDE);
        const inside = `${ slashes(realpathNative(root)) }/`;
        expect(project.getWorkspaceFiles().map((file) => slashes(realpathNative(file))).every((file) => file.startsWith(inside))).toBe(true);
    });
});
