// @vitest-environment node
//
// What the command line does with an argument no command takes: it names it and exits 2, and runs nothing.

import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanup, makeRoot, packageJson, write } from './fixtures.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

let dir: string;
beforeAll(() =>
{
    dir = makeRoot();
    write(dir, 'package.json', packageJson({ azerothjs: '^1.0.0' }));
    write(dir, 'vite.config.ts', 'export default {}');
    write(dir, 'node_modules/vite/bin/vite.js', '');
});
afterAll(() => cleanup(dir));

const azeroth = (...args: string[]): SpawnSyncReturns<string> => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8', shell: false });

describe('an argument no command takes', () =>
{
    it('is refused after `--` too, where it was dropped without a word', () =>
    {
        const plain = azeroth('build', '--print');
        expect(plain.status, plain.stderr).toBe(0);
        const { status, stdout, stderr } = azeroth('build', '--print', '--', '--locales', 'en,fa');
        expect(status).toBe(2);
        expect(stderr).toContain("azeroth: build takes no arguments, got '--locales en,fa'");
        expect(stdout).not.toContain('[web]');
        expect(stdout).toContain('Usage:');
    });

    it('is named when it is an unknown flag, with no advice to put it after `--`', () =>
    {
        const { status, stderr } = azeroth('build', '--locales');
        expect(status).toBe(2);
        expect(stderr).toContain("azeroth: Unknown option '--locales'");
        expect(stderr).not.toContain('positional');
    });

    it('is refused past the version `upgrade` takes', () =>
    {
        const { status, stderr } = azeroth('upgrade', '--print', '1.0.0', '2.0.0');
        expect(status).toBe(2);
        expect(stderr).toContain("azeroth: upgrade takes one argument, got '1.0.0 2.0.0'");
    });

    it('does not hide an unknown command', () =>
    {
        const { status, stderr } = azeroth('biuld', 'x');
        expect(status).toBe(2);
        expect(stderr).toContain("azeroth: unknown command 'biuld'");
    });
});
