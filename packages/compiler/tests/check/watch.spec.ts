// @vitest-environment node
//
// When azeroth-tsc --watch checks again. The events a file system sends, and the changes of state it reports, are captured
// and replayed, so each row says which of them start a pass; the rows on real ones come last. What a pass answers is
// passes.spec.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync, type FSWatcher, type StatsListener, type WatchListener, type WatchOptionsWithStringEncoding } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pbkdf2 } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { watchTsc, type TscWatcher } from '../../src/check/tsc.ts';

interface Watched
{
    folder: string;
    recursive: boolean;
    closed: boolean;
    watcher: EventEmitter;
    fire: WatchListener<string>;
}

const state = vi.hoisted(() => ({
    captured: true,
    unavailable: false,
    watched: [] as Watched[],
    /** The files and folders whose state is asked for, each with what is told of a change. */
    asked: new Map<string, StatsListener>()
}));

vi.mock('node:fs', async (importOriginal) =>
{
    const real = await importOriginal<typeof import('node:fs')>();
    const { EventEmitter: Emitter } = await import('node:events');
    const watch = (folder: string, options: WatchOptionsWithStringEncoding, fire: WatchListener<string>): FSWatcher =>
    {
        if (!state.captured)
        {
            return real.watch(folder, options, fire);
        }
        if (state.unavailable || !real.existsSync(folder))
        {
            throw new Error('ERR_FEATURE_UNAVAILABLE_ON_PLATFORM');
        }
        const watched: Watched = { folder: folder.replace(/\\/g, '/'), recursive: options.recursive === true, closed: false, watcher: new Emitter(), fire };
        state.watched.push(watched);
        return Object.assign(watched.watcher, { close: () => void (watched.closed = true) }) as unknown as FSWatcher;
    };
    const watchFile = (file: string, options: { interval: number }, listener: StatsListener): void =>
    {
        if (!state.captured)
        {
            real.watchFile(file, options, listener);
            return;
        }
        state.asked.set(file.replace(/\\/g, '/'), listener);
    };
    const unwatchFile = (file: string, listener: StatsListener): void =>
    {
        if (!state.captured)
        {
            real.unwatchFile(file, listener);
        }
        else if (state.asked.get(file.replace(/\\/g, '/')) === listener)
        {
            state.asked.delete(file.replace(/\\/g, '/'));
        }
    };
    return { ...real, watch, watchFile, unwatchFile };
});

const OPTIONS = { strict: true, module: 'esnext', moduleResolution: 'bundler', target: 'es2022', lib: ['es2022'], types: [], resolveJsonModule: true };
const WRONG = "export const wrong: number = 'x';\n";

let base: string;
let app: string;
let printed: string;
let watcher: TscWatcher | undefined;

const put = (file: string, content: string | object): void =>
{
    const at = path.join(base, file);
    mkdirSync(path.dirname(at), { recursive: true });
    writeFileSync(at, typeof content === 'string' ? content : JSON.stringify(content));
};
const link = (at: string, target: string): void => symlinkSync(path.join(base, target), path.join(base, at), 'junction');
const passes = (): number => printed.split('checking...').length - 1;
/** Starts a watch of the app, of another directory, or, for null, of the process's. */
const start = ({ directory = app, project, onWrite }: { directory?: string | null; project?: string; onWrite?: (text: string) => void } = {}): TscWatcher =>
{
    watcher = watchTsc({ ...(directory === null ? {} : { cwd: directory }), ...(project === undefined ? {} : { project }), write: (text) =>
    {
        printed += text;
        onWrite?.(text);
    } });
    return watcher;
};

beforeEach(() =>
{
    base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'azeroth-watch-')));
    app = path.join(base, 'app');
    printed = '';
    Object.assign(state, { captured: true, unavailable: false, watched: [], asked: new Map() });
    put('Shared/Base.json', { compilerOptions: OPTIONS });
    // Not from just now: the clock a pass is timed by can be milliseconds behind the file system's.
    utimesSync(path.join(base, 'Shared', 'Base.json'), 1e9, 1e9);
    put('app/tsconfig.json', { extends: '../Shared/Base.json', include: ['src'] });
    put('app/src/parts/Card.azeroth', 'export default component Card()\n{\n    <p>x</p>\n}\n');
    put('app/src/main.ts', "import Card from './parts/Card.azeroth';\nimport data from './data.json';\nexport const all = [Card, data];\n");
    put('app/src/data.json', { a: 1 });
});

afterEach(() =>
{
    watcher?.close();
    watcher = undefined;
    vi.useRealTimers();
    rmSync(base, { recursive: true, force: true });
});

describe('an event under azeroth-tsc --watch', () =>
{
    beforeEach(() => vi.useFakeTimers());

    /** Whether an event the checked directory's watcher sends starts a pass. */
    const starts = (event: 'change' | 'rename', name: string | null): boolean =>
    {
        const before = passes();
        const open = state.watched.filter(({ closed }) => !closed);
        expect(open).toHaveLength(1);
        open[0]?.fire(event, name === null ? null : path.normalize(name));
        vi.advanceTimersByTime(1000);
        return passes() > before;
    };

    /**
     * What is asked for its state beside the checked directory, by its path from the base. TypeScript's own library lies
     * elsewhere: above the base, or on another drive of Windows, to which no relative path leads.
     */
    const asked = (): string[] => [...state.asked.keys()].map((file) => path.relative(base, file).replace(/\\/g, '/')).filter((file) => file !== 'app' && !file.startsWith('..') && !path.isAbsolute(file)).toSorted();

    const there = { nlink: 1 } as Parameters<StatsListener>[0];
    const missing = { nlink: 0 } as Parameters<StatsListener>[0];
    /** The state of a folder by which one is told from another, or of one that is gone. */
    const folder = (ino: bigint, birthtimeNs = 1n): Parameters<StatsListener>[0] => ({ ino, birthtimeNs, nlink: 1n }) as unknown as Parameters<StatsListener>[0];
    const gone = { ino: 0n, birthtimeNs: 0n, nlink: 0n } as unknown as Parameters<StatsListener>[0];

    /** Whether a change of state starts a pass. */
    const tells = (file: string, now = there, before = there): boolean =>
    {
        const earlier = passes();
        const listener = state.asked.get(path.join(base, file).replace(/\\/g, '/'));
        expect(listener, `the state of ${ file }, of ${ asked().join(', ') }`).toBeDefined();
        listener?.(now, before);
        vi.advanceTimersByTime(1000);
        return passes() > earlier;
    };

    it.each([
        ['change', 'src/parts/Card.azeroth'],
        ...['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs'].map((ending) => ['change', `src/any.${ ending }`]),
        ['rename', 'src/gone.ts'],
        ['change', 'tsconfig.json'],
        ['change', 'src/data.json'],
        // A folder that is moved or deleted sends only its own name.
        ['rename', 'src/parts'],
        ['rename', 'src/moved-in'],
        ['change', null]
    ] as ['change' | 'rename', string | null][])('starts a pass: %s of %s', (event, name) =>
    {
        start();
        mkdirSync(path.join(app, 'src', 'moved-in'));
        expect(passes()).toBe(1);
        if (name === 'src/parts')
        {
            renameSync(path.join(app, 'src', 'parts'), path.join(base, 'parts'));
        }
        expect(starts(event, name)).toBe(true);
    });

    it.each([
        ['change', 'src/logo.png'],
        ['change', 'README.md'],
        ['change', 'coverage/coverage-final.json'],
        ['rename', '.git/index.lock'],
        ['rename', '.git/objects/ab'],
        ['rename', 'src/gone.css'],
        ['change', 'src/parts']
    ] as ['change' | 'rename', string][])('starts none: %s of %s', (event, name) =>
    {
        start();
        mkdirSync(path.join(app, '.git', 'objects', 'ab'), { recursive: true });
        expect(starts(event, name)).toBe(false);
        // The watcher is alive: it still answers for a source.
        expect(starts('change', 'src/main.ts')).toBe(true);
    });

    it('starts a pass for a folder that is gone, however deep its files lay', () =>
    {
        put('app/src/a/b/deep.ts', WRONG);
        start();
        renameSync(path.join(app, 'src', 'a'), path.join(base, 'a'));
        printed = 'checking...';
        expect(starts('rename', 'src/a')).toBe(true);
        expect(printed).not.toContain('TS2322');
    });

    it('starts one pass for the events of one change', () =>
    {
        start();
        const [root] = state.watched;
        for (const event of ['rename', 'change', 'change'] as const)
        {
            root?.fire(event, 'src/main.ts');
            vi.advanceTimersByTime(20);
        }
        vi.advanceTimersByTime(1000);
        expect(passes()).toBe(2);
    });

    it('names the components left out when they change, not in every pass', () =>
    {
        const warnings = (): string[] => printed.match(/^warning: .*(?:\n {2}.*)*/gm) ?? [];
        put('app/Left.azeroth', WRONG);
        start();
        const first = 'warning: tsconfig.json leaves out 1 .azeroth file(s), which were not checked:\n  Left.azeroth';
        expect(warnings()).toEqual([first]);
        expect(starts('change', 'src/main.ts')).toBe(true);
        expect(warnings()).toEqual([first]);
        put('app/Other.azeroth', WRONG);
        expect(starts('rename', 'Other.azeroth')).toBe(true);
        expect(warnings()).toEqual([first, 'warning: tsconfig.json leaves out 2 .azeroth file(s), which were not checked:\n  Left.azeroth\n  Other.azeroth']);
        rmSync(path.join(app, 'Other.azeroth'));
        expect(starts('rename', 'Other.azeroth')).toBe(true);
        expect(warnings().slice(2)).toEqual([first]);
        // Gone, and back: the pass between had nothing to name.
        rmSync(path.join(app, 'Left.azeroth'));
        expect(starts('rename', 'Left.azeroth')).toBe(true);
        put('app/Left.azeroth', WRONG);
        expect(starts('rename', 'Left.azeroth')).toBe(true);
        expect(warnings().slice(3)).toEqual([first]);
    });

    it.each([
        ['the one that is named', 'later.json', { include: ['src'] }, 'TS5058'],
        ['the one of a folder that is named', 'half/tsconfig.json', { include: ['../src'] }, 'TS5081']
    ])('starts a pass when a config is there at last: %s', (_what, file, more, code) =>
    {
        put('app/half/note.txt', 'x');
        start({ project: path.join(app, file.replace('/tsconfig.json', '')) });
        expect(printed).toContain(`error ${ code }`);
        put(`app/${ file }`, { compilerOptions: OPTIONS, ...more });
        expect(starts('rename', file)).toBe(true);
        expect(printed).toContain('Checked 2 file(s)');
    });

    it('starts a pass when a directory without a config gets one', () =>
    {
        rmSync(path.join(app, 'tsconfig.json'));
        start();
        expect(printed).toContain('Checked 1 file(s) (1 .azeroth, 0 .ts)');
        put('app/tsconfig.json', { compilerOptions: { ...OPTIONS, strct: true }, include: ['src'] });
        expect(starts('rename', 'tsconfig.json')).toBe(true);
        expect(printed).toContain('error TS5025');
    });

    it('starts a pass when the config of a referenced project is edited', () =>
    {
        put('app/tsconfig.json', { compilerOptions: OPTIONS, include: ['src'], references: [{ path: './lib' }] });
        put('app/lib/tsconfig.json', { compilerOptions: { ...OPTIONS, composite: true } });
        put('app/lib/index.ts', 'export {};\n');
        start();
        expect(starts('change', 'lib/tsconfig.json')).toBe(true);
    });

    it('asks for the state of a config outside the checked directory for as long as it is extended', () =>
    {
        start();
        expect(state.watched.map(({ folder, recursive }) => [path.relative(base, folder), recursive])).toEqual([['app', true]]);
        expect(asked()).toEqual(['Shared/Base.json', 'node_modules']);
        put('Shared/Base.json', { compilerOptions: { ...OPTIONS, strct: true } });
        expect(tells('Shared/Base.json')).toBe(true);
        expect(printed).toContain('Shared/Base.json(1,');
        put('app/tsconfig.json', { compilerOptions: OPTIONS, include: ['src'] });
        expect(starts('change', 'tsconfig.json')).toBe(true);
        expect(asked()).toEqual(['node_modules']);
    });

    it('starts a pass when the folder of an extended config is moved away', () =>
    {
        put('app/configs/base.json', { compilerOptions: OPTIONS });
        put('app/tsconfig.json', { extends: './configs/base.json', include: ['src'] });
        start();
        expect(printed).toContain('no type errors');
        renameSync(path.join(app, 'configs'), path.join(base, 'moved'));
        expect(starts('rename', 'configs')).toBe(true);
        expect(printed).toContain('error TS5083');
    });

    it('waits for a folder that an import looked in, beside the config and far from it', () =>
    {
        // Of a folder that is not there TypeScript asks nothing but that.
        put('app/src/main.ts', "import Row from '../../ui/src/parts/Row.azeroth';\nexport const row = Row;\n");
        put('kit/src/parts/Row.azeroth', 'export default component Row()\n{\n    <p>x</p>\n}\n');
        start({ directory: base, project: app });
        expect(printed).toContain('app/src/main.ts(1,17): error TS2307');
        renameSync(path.join(base, 'kit'), path.join(base, 'ui'));
        expect(starts('rename', 'ui')).toBe(true);
        printed = 'checking...';
        renameSync(path.join(base, 'ui', 'src', 'parts'), path.join(base, 'ui', 'src', 'old'));
        expect(starts('rename', 'ui/src/parts')).toBe(true);
        expect(printed).toContain('error TS2307');
        printed = 'checking...';
        renameSync(path.join(base, 'ui', 'src', 'old'), path.join(base, 'ui', 'src', 'parts'));
        expect(starts('rename', 'ui/src/parts')).toBe(true);
        expect(printed).toContain('no type errors');
    });

    it('waits for a folder outside that is not there, however long it is away', () =>
    {
        put('app/src/main.ts', "import type { Api } from '../../server/generated/api';\nexport const api: Api = 1;\n");
        start();
        expect(printed).toContain('src/main.ts(1,26): error TS2307');
        expect(asked()).toEqual(['Shared/Base.json', 'node_modules', 'server/generated']);
        put('server/generated/api.ts', 'export type Api = number;\n');
        printed = 'checking...';
        expect(tells('server/generated', there, missing)).toBe(true);
        expect(printed).toContain('no type errors');
        expect(asked()).toEqual(['Shared/Base.json', 'node_modules', 'server/generated', 'server/generated/api.ts']);
        rmSync(path.join(base, 'server'), { recursive: true });
        expect(tells('server/generated/api.ts', missing)).toBe(true);
        expect(asked()).toEqual(['Shared/Base.json', 'node_modules', 'server/generated']);
    });

    it('waits for one behind a link too, and for none in the checked directory, whose watcher sees it', () =>
    {
        mkdirSync(path.join(base, 'elsewhere'));
        link('app/linked', 'elsewhere');
        put('app/src/main.ts', "import type { A } from '../linked/later/a';\nimport type { B } from '../later/b';\nexport type Both = A | B;\n");
        start();
        expect(asked()).toEqual(['Shared/Base.json', 'app/linked', 'app/linked/later', 'node_modules']);
    });

    it('waits for no folder inside an installed package', () =>
    {
        put('node_modules/ui/package.json', { name: 'ui', types: './index.d.ts' });
        put('node_modules/ui/index.d.ts', "import type { Dep } from 'dep';\nexport declare const value: Dep;\n");
        put('app/src/main.ts', "export { value } from 'ui';\n");
        start();
        expect(asked()).toContain('node_modules/ui/index.d.ts');
        expect(asked().filter((file) => file.startsWith('node_modules/ui/node_modules'))).toEqual([]);
    });

    it('starts a pass when what made one fail is mended', () =>
    {
        // TypeScript 7.1.2 itself fails on a name in which the ends of a pattern overlap.
        const manifest = (exports: object): void => put('app/node_modules/ui/package.json', { name: 'ui', exports });
        put('app/node_modules/ui/index.d.ts', 'export declare const value: number;\n');
        put('app/src/main.ts', "import { value } from 'ui/index';\nexport const n: number = value;\n");
        manifest({ './*/index': './*/index.d.ts' });
        start();
        expect(printed).toContain('check failed');
        manifest({ './index': './index.d.ts' });
        expect(starts('change', 'node_modules/ui/package.json')).toBe(true);
        expect(printed).toContain('no type errors');
    });

    it('starts a pass when a config is edited whose name ends otherwise', () =>
    {
        put('app/configs/base.jsonc', { compilerOptions: OPTIONS });
        put('Shared/more.jsonc', { compilerOptions: OPTIONS });
        put('app/tsconfig.json', { extends: ['./configs/base.jsonc', '../Shared/more.jsonc'], include: ['src'] });
        start();
        expect(printed).toContain('no type errors');
        expect(starts('change', 'configs/base.jsonc')).toBe(true);
        expect(tells('Shared/more.jsonc')).toBe(true);
    });

    it('starts a pass when a package in the directory is edited that a link leads to, though the directory is a link itself', () =>
    {
        put('app/packages/ui/package.json', { name: 'ui', types: './index.d.ts' });
        put('app/packages/ui/index.d.ts', 'export declare const value: number;\n');
        put('app/src/ui.ts', "export { value } from 'ui';\n");
        mkdirSync(path.join(app, 'node_modules'));
        link('app/node_modules/ui', 'app/packages/ui');
        link('named', 'app');
        start({ directory: path.join(base, 'named') });
        expect(printed).toContain('no type errors');
        expect(starts('change', 'packages/ui/package.json')).toBe(true);
    });

    it('starts a pass when a folder of components that are left out is gone', () =>
    {
        put('app/old/Left.azeroth', WRONG);
        start();
        expect(printed).toContain('leaves out 1 .azeroth file(s)');
        renameSync(path.join(app, 'old'), path.join(base, 'old'));
        printed = 'checking...';
        expect(starts('rename', 'old')).toBe(true);
        expect(printed).not.toContain('leaves out');
    });

    it('follows the components of a config that lies elsewhere, each by its own name', () =>
    {
        put('other/tsconfig.json', { compilerOptions: OPTIONS, include: ['src'] });
        put('other/src/Late.azeroth', 'export default component Late()\n{\n    <p>x</p>\n}\n');
        vi.spyOn(process, 'cwd').mockReturnValue(app);
        start({ directory: null, project: path.join(base, 'other') });
        expect(printed).toContain('Checked 1 file(s) (1 .azeroth, 0 .ts)');
        expect(asked().filter((file) => /^other\/(?!.*node_modules)/.test(file))).toEqual(['other/src', 'other/src/Late.azeroth', 'other/tsconfig.json']);
        put('other/src/Late.azeroth', WRONG);
        expect(tells('other/src/Late.azeroth')).toBe(true);
        expect(printed).toContain('../other/src/Late.azeroth(1,14): error TS2322');
        vi.restoreAllMocks();
    });

    it('waits for a config outside that is not there yet', () =>
    {
        put('app/tsconfig.json', { extends: '../late/Base.json', include: ['src'] });
        start();
        expect(printed).toContain('error TS5083');
        // A file that is missing is told of once, as it is.
        expect(tells('late/Base.json', missing, missing)).toBe(false);
        put('late/Base.json', { compilerOptions: OPTIONS });
        printed = 'checking...';
        expect(tells('late/Base.json', there, missing)).toBe(true);
        expect(printed).toContain('no type errors');
    });

    it('follows a linked package, its manifest included', () =>
    {
        put('ui/package.json', { name: 'ui', types: './first.d.ts' });
        put('ui/first.d.ts', 'export declare const value: number;\n');
        put('ui/second.d.ts', 'export declare const value: string;\n');
        put('app/src/ui.ts', "import { value } from 'ui';\nexport const n: number = value;\n");
        mkdirSync(path.join(app, 'node_modules'));
        link('app/node_modules/ui', 'ui');
        start();
        expect(printed).toContain('no type errors');
        expect(asked()).toEqual(['Shared/Base.json', 'app/node_modules/ui', 'app/node_modules/ui/package.json', 'node_modules', 'ui/first.d.ts', 'ui/package.json']);
        expect(tells('ui/first.d.ts')).toBe(true);
        put('ui/package.json', { name: 'ui', types: './second.d.ts' });
        expect(tells('ui/package.json')).toBe(true);
        expect(printed).toContain('src/ui.ts(2,14): error TS2322');
        expect(asked()).toEqual(['Shared/Base.json', 'app/node_modules/ui', 'app/node_modules/ui/package.json', 'node_modules', 'ui/package.json', 'ui/second.d.ts']);
    });

    it('waits for a package that is built again, however long that takes', () =>
    {
        // The pass between finds nothing of it: what is followed then are the folders where it was looked for.
        put('ui/package.json', { name: 'ui', types: './dist/index.d.ts' });
        put('ui/dist/index.d.ts', 'export declare const value: number;\n');
        put('app/src/ui.ts', "import { value } from 'ui';\nexport const n: number = value;\n");
        mkdirSync(path.join(app, 'node_modules'));
        link('app/node_modules/ui', 'ui');
        start();
        rmSync(path.join(base, 'ui', 'dist'), { recursive: true });
        expect(tells('ui/dist/index.d.ts', missing, there)).toBe(true);
        expect(printed).toContain('src/ui.ts(1,23): error TS2307');
        put('ui/dist/index.d.ts', 'export declare const value: string;\n');
        expect(asked().filter((file) => file.includes('ui'))).toContain('app/node_modules/ui');
        expect(tells('app/node_modules/ui')).toBe(true);
        expect(printed).toContain('src/ui.ts(2,14): error TS2322');
        expect(asked()).toContain('ui/dist/index.d.ts');
    });

    it('follows a linked source folder: its files, and each folder of it for one that comes', () =>
    {
        put('linked/deep/one.ts', 'export const one = 1;\n');
        mkdirSync(path.join(base, 'linked', 'empty'));
        link('app/src/link', 'linked');
        start();
        expect(printed).toContain('no type errors');
        expect(asked()).toEqual(['Shared/Base.json', 'app/src/link', 'app/src/link/deep', 'app/src/link/deep/one.ts', 'app/src/link/empty', 'node_modules']);
        put('linked/empty/first.ts', WRONG);
        expect(tells('app/src/link/empty')).toBe(true);
        expect(printed).toContain('src/link/empty/first.ts(1,14): error TS2322');
        unlinkSync(path.join(app, 'src', 'link'));
        expect(starts('change', 'src/main.ts')).toBe(true);
        expect(asked()).toEqual(['Shared/Base.json', 'node_modules']);
    });

    it('lets a file outside go once nothing imports it', () =>
    {
        put('shared/value.ts', 'export const value = 1;\n');
        put('app/src/main.ts', "export { value } from '../../shared/value';\n");
        start();
        expect(asked()).toEqual(['Shared/Base.json', 'node_modules', 'shared', 'shared/value.ts']);
        put('app/src/main.ts', 'export const value = 2;\n');
        expect(starts('change', 'src/main.ts')).toBe(true);
        expect(asked()).toEqual(['Shared/Base.json', 'node_modules']);
    });

    it('checks again what changed outside while the first pass ran', () =>
    {
        const shared = path.join(base, 'Shared', 'Base.json');
        const later = new Date(Date.now() + 5000);
        start({ onWrite: (text) =>
        {
            if (text.startsWith('Checked '))
            {
                utimesSync(shared, later, later);
            }
        } });
        expect(passes()).toBe(1);
        vi.advanceTimersByTime(1000);
        // Once: a file that is followed already is told of by its state.
        expect(passes()).toBe(2);
        vi.advanceTimersByTime(1000);
        expect(passes()).toBe(2);
    });

    it('checks again what changed outside before the file system told of its first state', () =>
    {
        // A change is told of against that first state: nothing is said of one that came before it.
        start();
        put('Shared/Base.json', { compilerOptions: { ...OPTIONS, strct: true } });
        vi.advanceTimersByTime(2000);
        expect(passes()).toBe(2);
        expect(printed).toContain('error TS5025');
        vi.advanceTimersByTime(5000);
        expect(passes()).toBe(2);
    });

    it('takes what was written in the millisecond the pass began in for read', () =>
    {
        // A file's time has parts of a millisecond, the clock has none.
        const began = (Date.now() + 0.6) / 1000;
        utimesSync(path.join(base, 'Shared', 'Base.json'), began, began);
        start();
        vi.advanceTimersByTime(1000);
        expect(passes()).toBe(1);
    });

    it('follows the checked directory when it is removed, or moved away, and made again', () =>
    {
        start();
        expect(tells('app', folder(1n), folder(1n))).toBe(false);
        const moved = path.join(base, 'moved');
        renameSync(app, moved);
        expect(tells('app', gone, folder(1n))).toBe(true);
        expect(printed).toContain('error TS5058');
        expect(state.watched.map(({ closed }) => closed)).toEqual([true]);
        put('app/tsconfig.json', { compilerOptions: OPTIONS, include: ['src'] });
        put('app/src/again.ts', WRONG);
        // What was there before is told of as the last folder there was, not as none.
        expect(tells('app', folder(2n), folder(1n))).toBe(true);
        expect(state.watched.map(({ closed }) => closed)).toEqual([true, false]);
        expect(printed).toContain('src/again.ts(1,14): error TS2322');
        // A file system may give a new folder the number of the one that was removed, or its time.
        expect(tells('app', folder(2n, 9n), folder(2n))).toBe(true);
        expect(tells('app', folder(3n, 9n), folder(2n, 9n))).toBe(true);
        expect(state.watched.map(({ closed }) => closed)).toEqual([true, true, true, false]);
    });

    it('follows the checked directory when it is moved away and back', () =>
    {
        start();
        const moved = path.join(base, 'moved');
        renameSync(app, moved);
        expect(tells('app', gone, folder(1n))).toBe(true);
        renameSync(moved, app);
        printed = 'checking...';
        expect(tells('app', folder(1n), folder(1n))).toBe(true);
        expect(printed).toContain('no type errors');
        expect(state.watched.map(({ closed }) => closed)).toEqual([true, false]);
        put('app/src/again.ts', WRONG);
        expect(starts('rename', 'src/again.ts')).toBe(true);
        expect(printed).toContain('src/again.ts(1,14): error TS2322');
    });

    it('lets go of the checked directory when it is told that it is gone', () =>
    {
        start();
        const moved = path.join(base, 'moved');
        renameSync(app, moved);
        expect(starts('rename', app)).toBe(true);
        expect(printed).toContain('error TS5058');
        expect(state.watched.map(({ closed }) => closed)).toEqual([true]);
        // Seen gone after that, it is no news.
        expect(tells('app', gone, folder(1n))).toBe(false);
        renameSync(moved, app);
        expect(tells('app', folder(1n), folder(1n))).toBe(true);
        expect(state.watched.map(({ closed }) => closed)).toEqual([true, false]);
    });

    it('waits for a checked directory that is not there', () =>
    {
        const moved = path.join(base, 'moved');
        renameSync(app, moved);
        start();
        expect(printed).toContain('error TS5058');
        expect(printed.split('\n').at(-2)).toBe(`[azeroth-tsc] watching ${ app } for changes (Ctrl+C to exit)`);
        // One that is missing is told of once, as it is.
        expect(tells('app', gone, gone)).toBe(false);
        renameSync(moved, app);
        expect(tells('app', folder(1n), gone)).toBe(true);
        expect(printed).toContain('no type errors');
        expect(starts('change', 'src/main.ts')).toBe(true);
    });

    it('waits for a config that is named in a folder that is not there', () =>
    {
        vi.spyOn(process, 'cwd').mockReturnValue(app);
        watcher = watchTsc({ project: '../later/tsconfig.json', write: (text) =>
        {
            printed += text;
        } });
        expect(printed).toContain('error TS5058');
        expect(printed).toContain(`watching ${ app }`);
        put('later/tsconfig.json', { compilerOptions: OPTIONS, include: ['../app/src'] });
        expect(tells('later/tsconfig.json', there, missing)).toBe(true);
        expect(printed).toContain('Checked 2 file(s)');
        vi.restoreAllMocks();
    });

    it('starts a pass for a folder below one a pattern names, though its name starts with a dot', () =>
    {
        put('app/tsconfig.json', { compilerOptions: OPTIONS, include: ['src', '.storybook/**/*'] });
        put('app/.storybook/main.ts', 'export {};\n');
        start();
        put('app/.storybook/parts/wrong.ts', WRONG);
        expect(starts('rename', '.storybook/parts')).toBe(true);
        expect(printed).toContain('.storybook/parts/wrong.ts(1,14): error TS2322');
    });

    it('survives a link that leads to itself', () =>
    {
        start();
        const loop = path.join(app, 'src', 'loop');
        symlinkSync(loop, loop, 'junction');
        expect(starts('rename', 'src/loop')).toBe(false);
        expect(starts('change', 'src/main.ts')).toBe(true);
    });

    it('says so when the checked directory can no longer be watched', () =>
    {
        start();
        const [root] = state.watched;
        root?.watcher.emit('error', new Error('EPERM: operation not permitted, watch'));
        expect(root?.closed).toBe(true);
        expect(printed.split('\n').at(-2)).toBe('[azeroth-tsc] watching ended: EPERM: operation not permitted, watch');
    });

    it('checks once where no folder can be watched', () =>
    {
        state.unavailable = true;
        start();
        expect(passes()).toBe(1);
        expect(printed.split('\n').at(-2)).toBe('[azeroth-tsc] file watching unavailable on this platform; ran a single check');
    });

    it('closes every watcher and starts no pass afterwards', () =>
    {
        const session = start();
        state.watched[0]?.fire('change', 'src/main.ts');
        session.close();
        vi.advanceTimersByTime(1000);
        expect(passes()).toBe(1);
        expect(state.watched.map(({ closed }) => closed)).toEqual([true]);
        expect(state.asked.size).toBe(0);
    });
});

describe('a config outside the checked directory', () =>
{
    // Two names that differ only in case are two files on most systems, and can be on Windows.
    const caseSensitive = (): boolean =>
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
                return false;
            }
        }
        writeFileSync(path.join(parent, 'A'), '');
        writeFileSync(path.join(parent, 'a'), '');
        return realpathSync.native(path.join(parent, 'A')) !== realpathSync.native(path.join(parent, 'a'));
    };

    it('is followed where names differ by case', (context) =>
    {
        context.skip(!caseSensitive(), 'no case-sensitive folder can be made here');
        put('cs/Upper/Base.json', { compilerOptions: OPTIONS });
        put('app/tsconfig.json', { extends: '../cs/Upper/Base.json', include: ['src'] });
        start();
        expect(printed).toContain('no type errors');
        expect([...state.asked.keys()].map((file) => path.relative(base, file).replace(/\\/g, '/'))).toContain('cs/Upper/Base.json');
    });
});

describe('azeroth-tsc --watch on real file events', () =>
{
    beforeEach(() =>
    {
        state.captured = false;
    });

    /** Waits for a pass whose output a check accepts. */
    const until = (accepted: () => void): Promise<void> => vi.waitFor(accepted, { timeout: 20_000, interval: 20 });

    it('sees an edit made while the first pass runs', { timeout: 30_000 }, async () =>
    {
        // Every file is read by the time the pass prints what it found.
        let edited = false;
        start({ onWrite: (text) =>
        {
            if (!edited && text.startsWith('Checked '))
            {
                edited = true;
                put('app/src/late.ts', WRONG);
            }
        } });
        await until(() => expect(printed).toContain('src/late.ts(1,14): error TS2322'));
    });

    it('sees a folder that is renamed', { timeout: 30_000 }, async () =>
    {
        start();
        expect(printed).toContain('no type errors');
        renameSync(path.join(app, 'src', 'parts'), path.join(app, 'src', 'pieces'));
        await until(() => expect(printed).toContain('src/main.ts(1,18): error TS2307'));
    });

    it('sees a package outside that is moved away, made again and edited', { timeout: 60_000 }, async () =>
    {
        // What an install and a clean build of a workspace package do. A watcher of the folder would refuse the move on Windows,
        // and see nothing of the folder made again.
        const make = (type: string): void =>
        {
            put('ui/dist/inner/more.d.ts', `export declare const value: ${ type };\n`);
            put('ui/dist/index.d.ts', "export * from './inner/more';\n");
        };
        put('ui/package.json', { name: 'ui', types: './dist/index.d.ts' });
        make('number');
        put('app/src/ui.ts', "import { value } from 'ui';\nexport const n: number = value;\n");
        mkdirSync(path.join(app, 'node_modules'));
        link('app/node_modules/ui', 'ui');
        start();
        expect(printed).toContain('no type errors');
        renameSync(path.join(base, 'ui', 'dist'), path.join(base, 'ui', 'old'));
        make('number');
        const before = passes();
        await until(() => expect(passes()).toBeGreaterThan(before));
        make('string');
        await until(() => expect(printed).toContain('src/ui.ts(2,14): error TS2322'));
    });

    it('sees a checked directory that was removed and made again, and takes no processor time between', { timeout: 60_000 }, async () =>
    {
        // Windows reports a watched folder that is gone without end, by the hundred thousand a second.
        start();
        rmSync(app, { recursive: true });
        await until(() => expect(printed).toContain('error TS5058'));
        const before = process.cpuUsage();
        await new Promise((resolve) => setTimeout(resolve, 500));
        const { user, system } = process.cpuUsage(before);
        expect((user + system) / 1000).toBeLessThan(300);
        put('app/tsconfig.json', { compilerOptions: OPTIONS, include: ['src'] });
        put('app/src/again.ts', WRONG);
        await until(() => expect(printed).toContain('src/again.ts(1,14): error TS2322'));
        // The new directory is the one that is watched.
        put('app/src/more.ts', WRONG);
        await until(() => expect(printed).toContain('src/more.ts(1,14): error TS2322'));
    });

    it('sees an edit made outside while the system is too busy to tell the first state', { timeout: 30_000 }, async () =>
    {
        // Node asks for a file's state on the threads that these take up.
        start({ onWrite: (text) =>
        {
            if (text.startsWith('Checked ') && passes() === 1)
            {
                for (let i = 0; i < 4; i++)
                {
                    pbkdf2('x', 'y', 400_000, 64, 'sha512', () => undefined);
                }
            }
        } });
        put('Shared/Base.json', { compilerOptions: { ...OPTIONS, strct: true } });
        await until(() => expect(printed).toContain('error TS5025'));
    });

    it('sees an edit of a config outside the checked directory', { timeout: 30_000 }, async () =>
    {
        start();
        put('Shared/Base.json', { compilerOptions: { ...OPTIONS, strct: true } });
        await until(() => expect(printed).toContain('error TS5025'));
    });
});
