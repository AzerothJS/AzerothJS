// Projects on disk for the specs that read what a run of azeroth-tsc prints: each a folder below one in the OS temp
// directory, which is removed when the spec file ends.
import { afterAll, beforeAll } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { runTsc } from '../../src/check/tsc.ts';

export const OPTIONS: object = { strict: true, module: 'esnext', moduleResolution: 'bundler', target: 'es2022', lib: ['es2022', 'dom'], types: [] };
export const CARD = 'export default component Card(props: { label: string })\n{\n    <p>{ props.label }</p>\n}\n';
export const BAD = "export const bad: number = 'x';\n";

/** A config over the options above that takes in `src`. */
export const config = (options: object = {}, more: object = {}): object => ({ compilerOptions: { ...OPTIONS, ...options }, include: ['src'], ...more });

let base = '';

beforeAll(() =>
{
    base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'azeroth-projects-')));
});

afterAll(() =>
{
    rmSync(base, { recursive: true, force: true });
});

/** A path below the folder all projects lie in. */
export const at = (...parts: string[]): string => path.join(base, ...parts);

/** Writes a project and returns its folder. */
export function project(name: string, files: Record<string, string | Buffer | object>): string
{
    for (const [file, content] of Object.entries(files))
    {
        mkdirSync(path.dirname(at(name, file)), { recursive: true });
        writeFileSync(at(name, file), typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content));
    }
    return at(name);
}

/** Links a folder to another one, both by their paths below the folder all projects lie in. */
export function link(from: string, to: string): void
{
    mkdirSync(path.dirname(at(from)), { recursive: true });
    symlinkSync(at(to), at(from), 'junction');
}

/** What a run prints. */
export function run(cwd: string | undefined, named?: string): string
{
    let printed = '';
    runTsc({ ...(cwd === undefined ? {} : { cwd }), ...(named === undefined ? {} : { project: named }), write: (text) =>
    {
        printed += text;
    } });
    return printed;
}

/** Where a run found errors, each with its code. */
export const errors = (printed: string): string[] => printed.split('\n').flatMap((line) =>
{
    const [, place = '', code = ''] = /^(.*?)(?:: )?error(?: (TS\d+))?: /.exec(line) ?? [];
    return place + code === '' ? [] : [`${ place } ${ code }`.trim()];
});
