// A project on disk for the specs that ask what azeroth-tsc finds in one component: its passes, over a folder in the OS temp
// directory that is removed when the spec file ends. Outside the repository no package resolves by itself, so the config
// names the live azerothjs source: without its types `h()` is any, and a row that expects no error passes for nothing.
// The canary in on-disk.spec.ts fails then.
import { afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ProjectCheck } from '../../src/check/project-check.ts';
import type { Diagnostic } from '../../src/check/types.ts';

const file = (url: string): string => fileURLToPath(new URL(url, import.meta.url)).replace(/\\/g, '/');

/** The specs' plain strict config. */
export const STRICT: string = file('./diagnostics/fixtures/tsconfig.json');

/** The repository's own config, with every package at its live source. */
export const WORKSPACE: string = file('../../../../tsconfig.json');

const made: { dir: string; project: ProjectCheck }[] = [];

afterAll(() =>
{
    for (const { dir, project } of made.splice(0))
    {
        project.dispose();
        rmSync(dir, { recursive: true, force: true });
    }
});

export class OnDisk
{
    readonly #config: string | null;

    readonly #files: Record<string, string>;

    #opened: { dir: string; project: ProjectCheck } | undefined;

    #checked: string | undefined;

    /**
     * @param config - The config the project extends, or null for a folder without one.
     * @param files - Files that stay beside the component that is checked.
     */
    constructor(config: string | null = STRICT, files: Record<string, string> = {})
    {
        this.#config = config;
        this.#files = files;
    }

    /** The project, written by the first row that asks: a run that skips every row removes nothing. */
    #open(): { dir: string; project: ProjectCheck }
    {
        if (this.#opened === undefined)
        {
            const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'azeroth-on-disk-')));
            this.#opened = { dir, project: new ProjectCheck(dir) };
            made.push(this.#opened);
            for (const [name, text] of Object.entries(this.#files))
            {
                this.#write(dir, name, text);
            }
            if (this.#config !== null)
            {
                // The workspace's own `types` are looked up from this folder, where they are not installed.
                const compilerOptions = this.#config === WORKSPACE ? { types: [] } : { paths: { azerothjs: [file('../../../azerothjs/src/index.ts')] } };
                this.#write(dir, 'tsconfig.json', JSON.stringify({ extends: this.#config, compilerOptions, include: ['**/*'], exclude: [] }));
            }
        }
        return this.#opened;
    }

    #write(dir: string, name: string, text: string): void
    {
        mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        writeFileSync(path.join(dir, name), text);
    }

    /** Puts a component in the project, in place of the last one, and returns what a pass finds in it. */
    check(name: string, source: string): Diagnostic[]
    {
        const { dir, project } = this.#open();
        if (this.#checked !== undefined && this.#checked !== name)
        {
            rmSync(path.join(dir, this.#checked));
        }
        this.#checked = name;
        this.#write(dir, name, source);
        const { findings, files } = project.pass();
        const own = files.filter((each) => path.basename(each) === name);
        if (own.length !== 1)
        {
            throw new Error(`the pass checked ${ files.join(', ') || 'nothing' }, not ${ name }`);
        }
        return findings.flatMap(({ file: at, range, ...finding }) => (at === own[0] && range !== undefined ? [{ ...finding, range }] : []));
    }
}
