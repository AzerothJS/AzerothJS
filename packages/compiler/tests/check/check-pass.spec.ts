// @vitest-environment node
//
// One azeroth-tsc pass opens every `.azeroth` file and closes every vanished one before its first
// diagnosis, so it builds the program once, reads each file from disk once, and checks every file
// against the current content of the others, watch passes included. The engine is picked once per
// module graph, so each arm reloads the checker with its engine forced and checks which one answered.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';

import type { TscResult, runTsc as RunTsc, watchTsc as WatchTsc } from '../../src/check/tsc.ts';
import type { NativeApi } from '../../src/native-ts.ts';

// Row sorts after Card and imports it, as App does, so a change to Card reaches a file diagnosed
// before it and one diagnosed after it.
const PARTS = ['Card', 'Footer', 'Header', 'List'];
const FILES = ['App', ...PARTS, 'Row'].map((name) => `${ name }.azeroth`);
const LIB = /[\\/]lib\.[\w.]+\.d\.ts$/;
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

describe.each(['classic', 'native'])('one azeroth-tsc pass on the %s engine', (engine) =>
{
    let run: typeof RunTsc;
    let watch: typeof WatchTsc;
    let api: { prototype: NativeApi } | null;

    beforeAll(async () =>
    {
        vi.resetModules();
        vi.stubEnv('AZEROTH_NATIVE_TS', engine === 'classic' ? '0' : '1');
        ({ runTsc: run, watchTsc: watch } = await import('../../src/check/tsc.ts'));
        const { loadNativeTs } = await import('../../src/native-ts.ts');
        const native = loadNativeTs();
        expect(native === null).toBe(engine === 'classic');
        // The spawned client's class: every program build is one updateSnapshot call on it.
        api = native === null ? null : native.API as unknown as { prototype: NativeApi };
    });

    afterAll(() =>
    {
        vi.unstubAllEnvs();
    });

    /** Runs one pass, with `unreadable` failing to read; returns its result, the files ts.sys returned content for, and the native builds. */
    const pass = <T>(fn: () => T, unreadable?: string): { value: T; reads: string[]; snapshots: number } =>
    {
        const read = ts.sys.readFile;
        const readFile = vi.spyOn(ts.sys, 'readFile');
        if (unreadable !== undefined)
        {
            readFile.mockImplementation((file, encoding) => (path.basename(file) === unreadable ? undefined : read.call(ts.sys, file, encoding)));
        }
        const snapshot = api === null ? null : vi.spyOn(api.prototype, 'updateSnapshot');
        try
        {
            const value = fn();
            // A probe for a missing file (native looks up `Card.d.azeroth.ts`) reads nothing.
            const reads = readFile.mock.calls.flatMap(([file], index) => (readFile.mock.results[index]?.value === undefined ? [] : [file]));
            return { value, reads, snapshots: snapshot?.mock.calls.length ?? 0 };
        }
        finally
        {
            readFile.mockRestore();
            snapshot?.mockRestore();
        }
    };

    /** One program build answered by the expected engine: classic reads each lib file once, native takes one snapshot. */
    const expectOneBuild = (reads: string[], snapshots: number): void =>
    {
        const lib = reads.filter((file) => LIB.test(file));
        expect(lib.length > 0).toBe(engine === 'classic');
        expect(lib.length).toBe(new Set(lib).size);
        expect(snapshots).toBe(engine === 'native' ? 1 : 0);
    };

    /** The files a pass reported errors in, in output order. */
    const errorFiles = (out: string): string[] => out.split('\n').filter((line) => / error TS\d+: /.test(line)).map((line) => line.replace(/\(.*/, ''));

    it('builds the program once and reads each .azeroth file from disk once', { timeout: 60_000 }, () =>
    {
        const chunks: string[] = [];
        const { value: result, reads, snapshots } = pass((): TscResult => run({ cwd: root, project: path.join(root, 'tsconfig.json'), write: (text) =>
        {
            chunks.push(text);
        } }));
        expect(chunks.join('')).toContain(`Checked ${ FILES.length } file(s) (${ FILES.length } .azeroth, 0 .ts); no type errors.`);
        expect(result).toMatchObject({ errorCount: 0, fileCount: FILES.length });
        expectOneBuild(reads, snapshots);
        const counts: Record<string, number> = {};
        for (const file of reads.filter((name) => name.endsWith('.azeroth')))
        {
            const name = path.basename(file);
            counts[name] = (counts[name] ?? 0) + 1;
        }
        expect(counts).toEqual(Object.fromEntries(FILES.map((name) => [name, 1])));
    });

    it.each([
        ['a changed prop type', (): void => writeFileSync(card, part('Card', 'number')), / error TS2322: /],
        ['a deleted component', (): void => unlinkSync(card), / error TS2307: /]
    ])('checks a watch pass against %s at once', { timeout: 60_000 }, (_label, edit, code) =>
    {
        const chunks: string[] = [];
        const watcher = watch({ cwd: root, project: path.join(root, 'tsconfig.json'), write: (text) =>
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
            expectOneBuild(reads, snapshots);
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
        const watcher = watch({ cwd: root, project: path.join(root, 'tsconfig.json'), write: (text) =>
        {
            chunks.push(text);
        } });
        try
        {
            expect(chunks.join('')).toContain('no type errors');
            const start = chunks.length;
            const { value: result, reads, snapshots } = pass(() => watcher.recheck(), 'Card.azeroth');
            const out = chunks.slice(start).join('');
            expect(errorFiles(out)).toEqual(['src/App.azeroth', 'src/Row.azeroth']);
            expect(out).toContain(`(${ FILES.length - 1 } .azeroth, 0 .ts)`);
            expect(result).toMatchObject({ errorCount: 2, fileCount: FILES.length - 1 });
            expectOneBuild(reads, snapshots);
            // Readable again: the next pass is clean and counts every file.
            expect(watcher.recheck()).toMatchObject({ errorCount: 0, fileCount: FILES.length });
        }
        finally
        {
            watcher.close();
        }
    });
});
