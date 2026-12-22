// @vitest-environment node
//
// `azeroth upgrade` end to end: it resolves a version, rewrites the user's own manifests, installs and
// runs the doctor. npm is a stand-in script, found the way the command finds the real one, that
// records how it was called - so nothing here reaches the network or installs anything.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runUpgrade } from '../src/upgrade.ts';

let dir = '';
let app = '';
let printed = '';

/** What the stand-in npm answers: `view` prints this, `install` exits with this. */
function npmAnswers(answers: { view: string; viewStatus?: number; installStatus?: number }): void
{
    writeFileSync(join(dir, 'npm-cli.js'), `
        const fs = require('node:fs');
        const [command, ...rest] = process.argv.slice(2);
        const pins = JSON.parse(fs.readFileSync(${ JSON.stringify(join(app, 'package.json')) }, 'utf8')).dependencies;
        fs.appendFileSync(${ JSON.stringify(join(dir, 'calls.jsonl')) }, JSON.stringify({ command, rest, cwd: process.cwd(), pins }) + '\\n');
        if (command === 'view') { process.stdout.write(${ JSON.stringify(answers.view) }); process.exit(${ answers.viewStatus ?? 0 }); }
        process.exit(${ answers.installStatus ?? 0 });
    `);
}

interface Call { command: string; rest: string[]; cwd: string; pins: Record<string, string> }

function calls(): Call[]
{
    try
    {
        return readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Call);
    }
    catch
    {
        return [];
    }
}

const manifest = (folder = '.'): string => readFileSync(join(app, folder, 'package.json'), 'utf8');

beforeEach(() =>
{
    dir = mkdtempSync(join(tmpdir(), 'az-upgrade-run-'));
    app = join(dir, 'app');
    mkdirSync(join(app, 'server'), { recursive: true });
    writeFileSync(join(app, 'package.json'), JSON.stringify({
        name: 'app',
        workspaces: ['server'],
        dependencies: { azerothjs: '^2.0.0', left: '1.0.0' },
        devDependencies: { '@azerothjs/compiler': '^2.0.0' }
    }, null, 4));
    writeFileSync(join(app, 'server', 'package.json'), JSON.stringify({ name: 'server', dependencies: { '@azerothjs/http': '^2.0.0' } }, null, 4));
    vi.stubEnv('npm_execpath', join(dir, 'npm-cli.js'));
    printed = '';
    const collect = (chunk: unknown): boolean =>
    {
        printed += String(chunk);
        return true;
    };
    vi.spyOn(process.stdout, 'write').mockImplementation(collect);
    vi.spyOn(process.stderr, 'write').mockImplementation(collect);
});

afterEach(() =>
{
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
});

describe('azeroth upgrade', () =>
{
    it('moves every AzerothJS pin, installs once with the new pins in place, then runs the doctor', () =>
    {
        npmAnswers({ view: '2.1.0\n' });
        const doctor = vi.fn(() => 0);

        expect(runUpgrade(app, 'latest', { dryRun: false, doctor })).toBe(0);

        expect(JSON.parse(manifest())).toMatchObject({
            dependencies: { azerothjs: '^2.1.0', left: '1.0.0' },
            devDependencies: { '@azerothjs/compiler': '^2.1.0' }
        });
        expect(JSON.parse(manifest('server'))).toMatchObject({ dependencies: { '@azerothjs/http': '^2.1.0' } });
        const [view, install, ...more] = calls();
        expect(view).toMatchObject({ command: 'view', rest: ['azerothjs@latest', 'version'] });
        expect(install).toMatchObject({ command: 'install', rest: [], pins: { azerothjs: '^2.1.0' } });
        expect(more).toEqual([]);
        expect(doctor).toHaveBeenCalledOnce();
    });

    it("returns the doctor's verdict", () =>
    {
        npmAnswers({ view: '2.1.0' });
        expect(runUpgrade(app, 'latest', { dryRun: false, doctor: () => 1 })).toBe(1);
    });

    it('takes the highest version when a range lists several', () =>
    {
        npmAnswers({ view: "azerothjs@2.0.1 '2.0.1'\nazerothjs@2.1.0 '2.1.0'\n" });
        expect(runUpgrade(app, '2', { dryRun: false, doctor: () => 0 })).toBe(0);
        expect(manifest()).toContain('"azerothjs": "^2.1.0"');
    });

    it('with dryRun, shows the change and writes, installs and checks nothing', () =>
    {
        npmAnswers({ view: '2.1.0' });
        const doctor = vi.fn(() => 0);
        const before = [manifest(), manifest('server')];

        expect(runUpgrade(app, 'latest', { dryRun: true, doctor })).toBe(0);

        expect([manifest(), manifest('server')]).toEqual(before);
        expect(calls().map((call) => call.command)).toEqual(['view']);
        expect(doctor).not.toHaveBeenCalled();
        expect(printed).toContain('2.1.0');
    });

    it('leaves the manifests alone when the registry does not know the target', () =>
    {
        npmAnswers({ view: '', viewStatus: 1 });
        const before = manifest();

        expect(runUpgrade(app, 'no-such-tag', { dryRun: false, doctor: () => 0 })).toBe(1);

        expect(manifest()).toBe(before);
        expect(calls().map((call) => call.command)).toEqual(['view']);
        expect(printed).toContain('could not resolve azerothjs@no-such-tag');
    });

    it('does nothing when every pin is already there', () =>
    {
        npmAnswers({ view: '2.0.0' });
        const before = manifest();

        expect(runUpgrade(app, 'latest', { dryRun: false, doctor: () => 1 })).toBe(0);

        expect(manifest()).toBe(before);
        expect(calls().map((call) => call.command)).toEqual(['view']);
        expect(printed).toContain('nothing to do');
    });

    it('says what state the project is in when the install fails, and does not run the doctor', () =>
    {
        npmAnswers({ view: '2.1.0', installStatus: 1 });
        const doctor = vi.fn(() => 0);

        expect(runUpgrade(app, 'latest', { dryRun: false, doctor })).toBe(1);

        expect(manifest()).toContain('"azerothjs": "^2.1.0"');
        expect(doctor).not.toHaveBeenCalled();
        expect(printed).toContain('the pins are rewritten');
    });
});
