/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * What TypeScript is shown of a project in one pass, beside what the disk holds:
 *   - each component, under the name of a `.ts` file, as its projection, read only inside the checked directory;
 *   - each folder that holds components, with those files in their place, so the config's own patterns match them;
 *   - each config, under a config of the check's own that extends it and changes only what the check needs;
 *   - each package's manifest, whose entries lead to those files.
 */

import { readdirSync, statSync, type Dirent, type Stats } from 'node:fs';
import path from 'node:path';

import { serverFS, type FileSystemEntries } from 'typescript7/fs';
import { ModuleKind, ModuleResolutionKind, type API, type CompilerOptions, type Diagnostic as TypeScriptDiagnostic, type ParsedCommandLine } from 'typescript7/sync';

import { isComponentName, isDeclarationLike, keyOf, newSession, readDisk, realPath, type Session } from '../native-check.ts';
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
 * ending from the import gets a second one for that ending.
 */
function shownManifest(text: string): string
{
    const changed = (value: unknown, change: (target: string) => string): unknown => (typeof value === 'string' ? change(value)
        : Array.isArray(value) ? value.map((each) => changed(each, change))
            : typeof value === 'object' && value !== null ? Object.fromEntries(Object.entries(value).map(([key, each]) => [key, changed(each, change)])) : value);
    const shown = (target: string): string => target.replace(/\.azeroth$/, '.azeroth.ts');
    const entries = (table: unknown): unknown =>
    {
        const direct = changed(table, shown);
        if (typeof direct !== 'object' || direct === null || Array.isArray(direct))
        {
            return direct;
        }
        // A folder's entry, which ends in a slash, is a pattern too.
        const patterns = Object.entries(table as object).filter(([key]) => /[*/]$/.test(key))
            .map(([key, value]) => [key.replace(/\*?$/, '*.azeroth'), changed(value, (target) => shown(target.replace(/\/$/, '/*').replaceAll('*', '*.azeroth')))]);
        return { ...Object.fromEntries(patterns), ...direct };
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

    /** The `.json` files TypeScript looked for, found or not. */
    readonly looked: Set<string> = new Set();

    /** The folders TypeScript listed for the patterns of a config, or looked for a module in. */
    readonly listed: Set<string> = new Set();

    /** The check's own configs, by the server's name for each. */
    readonly configs: Map<string, DerivedConfig> = new Map();

    readonly #cwd: string;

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

    constructor(cwd: string, inRoot: (file: string) => boolean, kept: ReadonlyMap<string, Component>)
    {
        this.#cwd = cwd;
        this.#inRoot = inRoot;
        this.#kept = kept;
        this.session = newSession((file) => this.#component(file), false);
        this.session.project = {
            list: (folder) => (this.#listing ? this.#list(folder) : NOTHING),
            looksFor: (file) => void (file.endsWith('.json') ? this.looked.add(file) : this.listed.add(path.posix.dirname(file))),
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

    /** Whether the part of a component's path below the checked directory is the disk's. A path through a link is another's. */
    #isSpelled(component: string): boolean
    {
        const below = isBelow(component, this.#cwd) ? component.slice(this.#cwd.length) : '';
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
