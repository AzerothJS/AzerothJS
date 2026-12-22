// @vitest-environment node
//
// One azeroth-tsc pass takes one snapshot of the project, reads each `.azeroth` file from disk once, and checks every file
// against the current content of the others, watch passes included. A file that cannot be read is an error, not a file
// left out, and one failing folder does not end the check.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { runTsc, watchTsc, type TscResult } from '../../src/check/tsc.ts';
import { observed } from './observed.ts';

vi.mock('node:fs', async (original) => (await import('./observed.ts')).observedFs(await original()));
vi.mock('typescript7/sync', async (original) => (await import('./observed.ts')).observedApi(await original()));

// Row sorts after Card and imports it, as App does, so a change to Card reaches a file diagnosed
// before it and one diagnosed after it.
const PARTS = ['Card', 'Footer', 'Header', 'List'];
const FILES = ['App', ...PARTS, 'Row'].map((name) => `${ name }.azeroth`);
const part = (name: string, type: string): string => `export default component ${ name }(props: { label: ${ type } }) { <p>{ props.label }</p> }\n`;

let root: string;
let card: string;

beforeAll(() =>
{
    root = mkdtempSync(path.join(tmpdir(), 'azeroth-check-pass-'));
    card = path.join(root, 'src', 'Card.azeroth');
    mkdirSync(path.join(root, 'src'));
    for (const name of PARTS)
    {
        writeFileSync(path.join(root, 'src', `${ name }.azeroth`), part(name, 'string'));
    }
    writeFileSync(path.join(root, 'src', 'App.azeroth'), [
        ...PARTS.map((name) => `import ${ name } from './${ name }.azeroth';`),
        `export default component App() { <main>${ PARTS.map((name) => `<${ name } label="x" />`).join('') }</main> }`,
        ''
    ].join('\n'));
    writeFileSync(path.join(root, 'src', 'Row.azeroth'), `import Card from './Card.azeroth';\nexport default component Row() { <li><Card label="y" /></li> }\n`);
    writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({
        compilerOptions: { strict: true, noEmit: true, skipLibCheck: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler' },
        include: ['src']
    }));
});

afterAll(() =>
{
    rmSync(root, { recursive: true, force: true });
});

beforeEach(() =>
{
    observed.unreadable = undefined;
});

describe('one azeroth-tsc pass', () =>
{
    /** Runs one pass, with `unreadable` failing to read; returns its result, how often each component was read, and the snapshots taken. */
    const pass = <T>(fn: () => T, unreadable?: string): { value: T; reads: Record<string, number>; snapshots: string[] } =>
    {
        observed.reads.length = 0;
        observed.requests.length = 0;
        observed.unreadable = unreadable;
        try
        {
            const value = fn();
            const reads: Record<string, number> = {};
            for (const name of observed.reads.map((file) => path.basename(file)))
            {
                reads[name] = (reads[name] ?? 0) + 1;
            }
            return { value, reads, snapshots: observed.requests.filter((method) => /snapshot/i.test(method)) };
        }
        finally
        {
            observed.unreadable = undefined;
        }
    };

    /** The files a pass reported errors in, in output order. */
    const errorFiles = (out: string): string[] => out.split('\n').filter((line) => /\): error TS\d+: /.test(line)).map((line) => line.replace(/\(.*/, ''));

    it('builds the program once and reads each .azeroth file from disk once', { timeout: 60_000 }, () =>
    {
        const chunks: string[] = [];
        const { value: result, reads, snapshots } = pass((): TscResult => runTsc({ cwd: root, project: path.join(root, 'tsconfig.json'), write: (text) =>
        {
            chunks.push(text);
        } }));
        expect(chunks.join('')).toContain(`Checked ${ FILES.length } file(s) (${ FILES.length } .azeroth, 0 .ts); no type errors.`);
        expect(result).toMatchObject({ errorCount: 0, fileCount: FILES.length });
        expect(snapshots).toEqual(['createSnapshot']);
        expect(reads).toEqual(Object.fromEntries(FILES.map((name) => [name, 1])));
    });

    it('lists a folder for the config that is checked and for what that one leaves out, and for nothing else', { timeout: 60_000 }, () =>
    {
        observed.listed.length = 0;
        pass(() => runTsc({ cwd: root, write: () => undefined }));
        expect(observed.listed.filter((folder) => folder.endsWith('/src'))).toHaveLength(2);
    });

    it('opens the program of the config itself only where something is wrong with it', { timeout: 60_000 }, () =>
    {
        const lib = path.join(root, 'lib');
        const config = path.join(root, 'referencing.json');
        const compilerOptions = { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler' };
        mkdirSync(lib);
        writeFileSync(path.join(lib, 'Shared.azeroth'), part('Shared', 'string'));
        writeFileSync(path.join(root, 'src', 'use.ts'), "export { default } from '../lib/Shared.azeroth';\n");
        writeFileSync(path.join(lib, 'tsconfig.json'), JSON.stringify({ compilerOptions: { ...compilerOptions, composite: true } }));
        try
        {
            const check = (options: object): { value: TscResult; snapshots: string[] } =>
            {
                writeFileSync(config, JSON.stringify({ compilerOptions: { ...compilerOptions, ...options }, include: ['src'], references: [{ path: './lib' }] }));
                return pass(() => runTsc({ cwd: root, project: config, write: () => undefined }));
            };
            // The pass and, for the library's own file, the library's program.
            expect(check({})).toMatchObject({ value: { errorCount: 0 }, snapshots: ['createSnapshot', 'updateSnapshot'] });
            expect(check({ baseUrl: '.' })).toMatchObject({ value: { errorCount: 1 }, snapshots: ['createSnapshot', 'createSnapshot', 'updateSnapshot'] });
        }
        finally
        {
            rmSync(lib, { recursive: true });
            rmSync(config);
            rmSync(path.join(root, 'src', 'use.ts'));
        }
    });

    it.each([
        ['a changed prop type', (): void => writeFileSync(card, part('Card', 'number')), / error TS2322: /, FILES],
        ['a deleted component', (): void => unlinkSync(card), / error TS2307: /, FILES.filter((name) => name !== 'Card.azeroth')]
    ])('checks a watch pass against %s at once', { timeout: 60_000 }, (_label, edit, code, read) =>
    {
        const chunks: string[] = [];
        const watcher = watchTsc({ cwd: root, project: path.join(root, 'tsconfig.json'), write: (text) =>
        {
            chunks.push(text);
        } });
        try
        {
            expect(chunks.join('')).toContain('no type errors');
            edit();
            const start = chunks.length;
            const { value: result, reads, snapshots } = pass(() => watcher.recheck());
            const out = chunks.slice(start).join('');
            expect(errorFiles(out)).toEqual(['src/App.azeroth', 'src/Row.azeroth']);
            expect(out.split('\n').filter((line) => code.test(line))).toHaveLength(2);
            expect(result.errorCount).toBe(2);
            expect(snapshots).toEqual(['createSnapshot']);
            expect(reads).toEqual(Object.fromEntries(read.map((name) => [name, 1])));
        }
        finally
        {
            watcher.close();
            writeFileSync(card, part('Card', 'string'));
        }
    });

    it('neither counts nor serves a file that cannot be read in a watch pass', { timeout: 60_000 }, () =>
    {
        const chunks: string[] = [];
        const watcher = watchTsc({ cwd: root, project: path.join(root, 'tsconfig.json'), write: (text) =>
        {
            chunks.push(text);
        } });
        try
        {
            expect(chunks.join('')).toContain('no type errors');
            const start = chunks.length;
            const { value: result } = pass(() => watcher.recheck(), '/Card.azeroth');
            const out = chunks.slice(start).join('');
            // The file itself is an error, beside every import of it.
            expect(out).toMatch(/^error TS6053: File '[^']*\/src\/Card\.azeroth' not found\.$/m);
            expect(errorFiles(out)).toEqual(['src/App.azeroth', 'src/Row.azeroth']);
            expect(out).toContain(`(${ FILES.length - 1 } .azeroth, 0 .ts)`);
            expect(out).not.toContain('leaves out');
            expect(result).toMatchObject({ errorCount: 3, fileCount: FILES.length - 1 });
            // Readable again: the next pass is clean and counts every file.
            expect(watcher.recheck()).toMatchObject({ errorCount: 0, fileCount: FILES.length });
        }
        finally
        {
            watcher.close();
        }
    });

    it('says that a listed .ts file cannot be read, which TypeScript passes over without a word', { timeout: 60_000 }, () =>
    {
        const held = path.join(root, 'src', 'held.ts');
        writeFileSync(held, "export const held: number = 'x';\n");
        const chunks: string[] = [];
        try
        {
            const { value: result } = pass(() => runTsc({ cwd: root, write: (text) =>
            {
                chunks.push(text);
            } }), '/src/held.ts');
            expect(chunks.join('')).toMatch(/^error TS6053: File '[^']*\/src\/held\.ts' not found\.\n\nFound 1 error\(s\) across /);
            expect(result).toMatchObject({ errorCount: 1, fileCount: FILES.length });
        }
        finally
        {
            rmSync(held);
        }
    });

    it('checks the rest of a project one folder of which cannot be listed', { timeout: 60_000 }, () =>
    {
        const closed = path.join(root, 'src', 'closed');
        mkdirSync(closed);
        writeFileSync(path.join(closed, 'Hidden.azeroth'), part('Hidden', 'string'));
        writeFileSync(path.join(root, 'src', 'plain.ts'), "export const plain: number = 'x';\n");
        const chunks: string[] = [];
        try
        {
            pass(() => runTsc({ cwd: root, write: (text) =>
            {
                chunks.push(text);
            } }), '/src/closed');
            expect(errorFiles(chunks.join(''))).toEqual(['src/plain.ts']);
            expect(chunks.join('')).toContain(`(${ FILES.length } .azeroth, 1 .ts)`);
        }
        finally
        {
            rmSync(closed, { recursive: true });
            rmSync(path.join(root, 'src', 'plain.ts'));
        }
    });
});
