/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * What TypeScript is shown of a project in one pass, beside what the disk holds:
 *   - each component, under the name of a `.ts` file, as its projection, read only where the check may read them;
 *   - each folder that holds components, with those files in their place, so the config's own patterns match them;
 *   - each config, under a config of the check's own that extends it and changes only what the check needs;
 *   - each package's manifest, whose entries lead to those files.
 */

import { readdirSync, statSync, type Dirent, type Stats } from 'node:fs';
import path from 'node:path';

import { serverFS, type FileSystemEntries } from 'typescript7/fs';
import { ModuleKind, ModuleResolutionKind, type API, type CompilerOptions, type Diagnostic as TypeScriptDiagnostic, type ParsedCommandLine } from 'typescript7/sync';

import { isComponentName, isDeclarationLike, keyOf, newSession, readDisk, realPath, type Session } from '../native-check.ts';
import { containedIn } from './containment.ts';
import { readComponent, type Component } from './document-diagnostics.ts';
import { isBelow } from './left-out.ts';

/** A config that exists only in the type-check server's filesystem callbacks. */
export interface DerivedConfig
{
    name: string;
    /** The project's config it extends. A folder without one has none. */
    own?: string;
    /** What is wrong in the project's config by itself. That no folder was listed for it is not. */
    errors: readonly TypeScriptDiagnostic[];
    /** The configs the project's own references, there or not. */
    references: readonly string[];
    /** Those that are there, as this one references them. */
    referenced: readonly DerivedConfig[];
    /** What TypeScript says of the project's own config in a program, once it is asked. */
    said?: readonly TypeScriptDiagnostic[];
}

/** "No inputs were found in config file". */
export const NO_INPUTS = 18003;

/** What every check needs of its config, whatever the project says. */
const CHECKED = { allowImportingTsExtensions: true, allowArbitraryExtensions: true, skipLibCheck: true, isolatedDeclarations: false };

/** The files that are sources by their name. */
export const SOURCE: RegExp = /\.(?:azeroth|[cm]?[jt]s|[jt]sx)$/;

/** A folder that seems to hold nothing. */
const NOTHING: FileSystemEntries = { files: [], directories: [], symlinks: undefined };

const namesComponents = (pattern: unknown): pattern is string => typeof pattern === 'string' && /\.azeroth$/i.test(pattern);

/** Whether TypeScript can read a config: a file that is there and not locked, and no component. */
export const isReadable = (config: string): boolean => !isComponentName(config) && readDisk(config) !== undefined;

/** Whether modules are looked for as Node does. */
const asNode = ({ module = ModuleKind.ESNext, moduleResolution }: CompilerOptions): boolean => (moduleResolution === undefined
    ? module >= ModuleKind.Node16 && module <= ModuleKind.NodeNext
    : moduleResolution === ModuleResolutionKind.Node16 || moduleResolution === ModuleResolutionKind.NodeNext);

/**
 * A manifest whose `exports` and `imports` lead to components as the `.ts` files they are shown as. A pattern that takes the
 * ending from the import gets a second one for that ending. A program that imports the manifest itself sees this text.
 */
function shownManifest(text: string): string
{
    /** What an entry leads to, each target `filled` with what a pattern takes from the import, or left out. */
    const shown = (value: unknown, filled: (target: string) => string | undefined = (target) => target): unknown =>
    {
        if (typeof value === 'string')
        {
            const target = filled(value);
            // One without a dot in front names another package, whose own manifest leads on. Both conditions hold and are tried in
            // turn: where there is no such component, TypeScript looks for a declaration somebody wrote.
            return target !== undefined && /^\.\/.*\.azeroth$/.test(target) ? { types: `${ target }.ts`, default: target } : target;
        }
        return Array.isArray(value) ? value.map((each) => shown(each, filled)).filter((each) => each !== undefined)
            : typeof value === 'object' && value !== null ? Object.fromEntries(Object.entries(value).map(([key, each]) => [key, shown(each, filled)])) : value;
    };
    const entries = (table: unknown): unknown =>
    {
        const direct = shown(table);
        if (typeof table !== 'object' || table === null || Array.isArray(table))
        {
            return direct;
        }
        // An entry for a folder, which ends in a slash and leads to one, is a pattern too. The longest key of a name holds.
        const patterns = Object.entries(table).filter(([key]) => /\*|\/$/.test(key)).toSorted(([a], [b]) => a.length - b.length).flatMap(([key, value]) =>
        {
            const [start = '', tail = ''] = key.split('*');
            const second = (star: string): [string, unknown] => [`${ start }${ star }${ tail }`, shown(value, (target) => (key.includes('*') ? target.replaceAll('*', star) : target.endsWith('/') ? `${ target }${ star }` : undefined))];
            // TypeScript fails on a name in which the ends of a pattern overlap, as those of `Card.*.azeroth` in `Card.azeroth`.
            const overlap = /\.(?:a|az|aze|azer|azero|azerot|azeroth)?$/.exec(start)?.[0];
            return [second('*.azeroth'), ...(overlap === undefined ? [] : [second('.azeroth'.slice(overlap.length))])];
        });
        return { ...Object.fromEntries(patterns), ...direct as object };
    };
    try
    {
        const manifest = JSON.parse(text) as Record<string, unknown>;
        return JSON.stringify({ ...manifest, exports: entries(manifest.exports), imports: entries(manifest.imports) });
    }
    catch
    {
        // TypeScript reads nothing of one that does not parse.
        return text;
    }
}

/** The state of a file or folder, or of what a link leads to: undefined where there is none, or none that can be asked for. */
export function stateOf(file: string): Stats | undefined
{
    try
    {
        return statSync(file);
    }
    catch
    {
        return undefined;
    }
}

/** What one pass shows TypeScript. Only components whose text is what it was are kept from the pass before. */
export class ProjectFiles
{
    readonly session: Session;

    /** The components read in this pass, by the server's name for the file each is shown as. */
    readonly components: Map<string, Component> = new Map();

    /** The files beside sources TypeScript looked for, found or not: configs, which may have any ending, manifests, JSON modules. */
    readonly looked: Set<string> = new Set();

    /** The folders TypeScript listed for the patterns of a config, or looked for a module in. */
    readonly listed: Set<string> = new Set();

    /** The folders TypeScript asked for, there or not. */
    readonly asked: Set<string> = new Set();

    /** The check's own configs, by the server's name for each. */
    readonly configs: Map<string, DerivedConfig> = new Map();

    readonly #roots: readonly string[];

    readonly #inRoot: (file: string) => boolean;

    readonly #kept: ReadonlyMap<string, Component>;

    /** The manifests as they are shown, by path. */
    readonly #manifests: Map<string, string | undefined> = new Map();

    /** Off while a config is read for its options and patterns alone. */
    #listing = true;

    /** A config of this pass looks for modules as Node does. */
    #asNode = false;

    /** A config of this pass lets a file be named in another case than the disk's. */
    #anyCase = false;

    /**
     * @param roots - The folders whose components may be read.
     * @param kept - The components of the pass before.
     */
    constructor(roots: readonly string[], kept: ReadonlyMap<string, Component>)
    {
        const within = roots.map(containedIn);
        this.#roots = roots;
        this.#inRoot = (file) => within.some((contains) => contains(file));
        this.#kept = kept;
        this.session = newSession((file) => this.#component(file), false);
        this.session.project = {
            list: (folder) => (this.#listing ? this.#list(folder) : NOTHING),
            looksFor: (file) => void (SOURCE.test(file) ? this.listed.add(path.posix.dirname(file)) : this.looked.add(file)),
            looksIn: (folder) => void this.asked.add(folder),
            manifest: (file) => this.#manifest(file),
            // One with a declaration file's name is not found under this one either.
            declares: (component) => this.#asNode && !isDeclarationLike(component),
            spelled: (component) => this.#anyCase || this.#isSpelled(component)
        };
    }

    #manifest(file: string): string | undefined
    {
        if (!this.#manifests.has(file))
        {
            const text = readDisk(file);
            this.#manifests.set(file, text !== undefined && /"(?:exports|imports)"/.test(text) ? shownManifest(text) : undefined);
        }
        return this.#manifests.get(file);
    }

    /** Whether the part of a component's path below the folder it may be read in is the disk's. A path through a link is another's. */
    #isSpelled(component: string): boolean
    {
        const root = this.#roots.find((each) => isBelow(component, each)) ?? component;
        const below = component.slice(root.length);
        const real = realPath(component) ?? '';
        return real.endsWith(below) || !real.toLowerCase().endsWith(below.toLowerCase());
    }

    /**
     * The config a project is checked under. A project that another one references has to be able to emit, and is
     * referenced under a config of the check's own too, so its components are found and no build has to come first.
     */
    derive(api: API, own: string, asReference = false): DerivedConfig
    {
        const name = `${ own }.azeroth-tsc${ asReference ? '-reference' : '' }.json`;
        const known = this.configs.get(keyOf(name));
        if (known !== undefined)
        {
            return known;
        }
        const parsed = this.#parse(api, own);
        this.#asNode ||= asNode(parsed.options);
        this.#anyCase ||= parsed.options.forceConsistentCasingInFileNames === false;
        const folder = path.dirname(own);
        const references = (parsed.projectReferences ?? []).map((each) => (each.path.endsWith('.json') ? each.path : `${ each.path }/tsconfig.json`));
        const referenced: DerivedConfig[] = [];
        const config: DerivedConfig = { name, own, errors: parsed.errors.filter(({ code }) => code !== NO_INPUTS), references, referenced };
        // Known before its references are derived, which may lead back to it.
        this.configs.set(keyOf(name), config);
        referenced.push(...references.filter(isReadable).map((each) => this.derive(api, each, true)));
        const raw = (parsed.raw ?? {}) as Record<string, unknown>;
        const patterns = ['include', 'exclude', 'files'].flatMap((key): [string, unknown[]][] =>
        {
            const written = raw[key];
            return Array.isArray(written) && written.some(namesComponents) ? [[key, written.map((each) => (namesComponents(each) ? `${ each }.ts` : each))]] : [];
        });
        const types = parsed.options.types ?? [];
        const vite = this.#vite(api, folder);
        this.#write(name, {
            extends: `./${ path.posix.basename(own) }`,
            compilerOptions: { ...CHECKED, ...(asReference ? { emitDeclarationOnly: true } : { noEmit: true }), ...(vite === undefined ? {} : { types: [...types, vite] }) },
            ...Object.fromEntries(patterns),
            ...(references.length === 0 ? {} : { references: references.map((each) => ({ path: referenced.find((there) => there.own === each)?.name ?? each })) })
        });
        return config;
    }

    /** The config of a folder without one: its components, and what they import. */
    alone(api: API, folder: string): DerivedConfig
    {
        const config: DerivedConfig = { name: path.posix.join(folder, 'azeroth-tsc.json'), errors: [], references: [], referenced: [] };
        const vite = this.#vite(api, folder);
        this.configs.set(keyOf(config.name), config);
        this.#write(config.name, {
            compilerOptions: { ...CHECKED, noEmit: true, target: 'esnext', lib: ['esnext', 'dom', 'dom.iterable'], ...(vite === undefined ? {} : { types: [vite] }) },
            include: ['**/*.azeroth.ts'],
            exclude: ['**/dist']
        });
        return config;
    }

    /** The project's own config, for its options, its patterns and what is wrong in it: no folder is listed for it. */
    #parse(api: API, own: string): ParsedCommandLine
    {
        this.#listing = false;
        try
        {
            return api.parseConfigFile(own);
        }
        finally
        {
            this.#listing = true;
        }
    }

    #write(name: string, config: object): void
    {
        this.session.store.set(keyOf(name), JSON.stringify(config));
    }

    /** Vite's globals, where Vite is installed, by their path: with `typeRoots` set, a name is looked up in those folders only. */
    #vite(api: API, folder: string): string | undefined
    {
        const resolver = api.createModuleResolver({ moduleResolution: ModuleResolutionKind.Bundler, module: ModuleKind.ESNext });
        try
        {
            const { resolvedTypeReferenceDirective } = resolver.resolveTypeReferenceDirective('vite/client', path.posix.join(folder, 'tsconfig.json'));
            return resolvedTypeReferenceDirective?.resolvedFileName?.replace(/\.d\.ts$/, '');
        }
        finally
        {
            resolver.dispose();
        }
    }

    /**
     * The one read of a component: imports, references, tsconfig entries and links can name any path, so where the file
     * points is asked each time it is read.
     */
    #component(file: string): string | undefined
    {
        const key = keyOf(`${ file }.ts`);
        const known = this.components.get(key);
        if (known !== undefined)
        {
            return known.code;
        }
        const source = this.#inRoot(file) ? readDisk(file) : undefined;
        if (source === undefined)
        {
            // Not kept: where names differ by case, another spelling of this one may be a file inside.
            return undefined;
        }
        const kept = this.#kept.get(key);
        const component = kept?.source === source ? kept : readComponent(file, source);
        this.components.set(key, component);
        return component.code;
    }

    /**
     * A folder's entries, each component as the `.ts` file it is shown as. TypeScript lists a folder itself where that
     * changes nothing: one without components, one it may not see components of, and one that cannot be read.
     */
    #list(folder: string): FileSystemEntries | typeof serverFS.useOS
    {
        this.listed.add(folder);
        let entries: Dirent[];
        try
        {
            entries = readdirSync(folder, { withFileTypes: true });
        }
        catch
        {
            return serverFS.useOS;
        }
        const names = new Set(entries.map(({ name }) => name));
        if (!entries.some(({ name }) => name.endsWith('.azeroth')) || !this.#inRoot(folder))
        {
            return serverFS.useOS;
        }
        const files: string[] = [];
        const directories: string[] = [];
        const symlinks: string[] = [];
        for (const entry of entries)
        {
            if (entry.name.endsWith('.d.azeroth.ts') && names.has(entry.name.replace(/\.d\.azeroth\.ts$/, '.azeroth')))
            {
                // A declaration somebody wrote for the component beside it, which is served itself.
                continue;
            }
            const at = path.posix.join(folder, entry.name);
            const link = entry.isSymbolicLink();
            const target = link ? stateOf(at) : entry;
            const component = target?.isFile() === true && entry.name.endsWith('.azeroth');
            if (target === undefined || (component && link && !this.#inRoot(at)))
            {
                continue;
            }
            const name = component ? `${ entry.name }.ts` : entry.name;
            if (target.isDirectory())
            {
                directories.push(name);
            }
            else if (target.isFile())
            {
                files.push(name);
            }
            // Every link is named: TypeScript follows one by its real path, and would follow one that loops for ever.
            if (link)
            {
                symlinks.push(name);
            }
        }
        return { files, directories, symlinks };
    }
}
