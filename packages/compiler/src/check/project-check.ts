/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * The check of one project, in passes.
 *
 * A pass reads the project anew: its config, the files that config matches, and every one of them, in a snapshot of the
 * type-check server that is taken for the pass alone. An update of the last one would keep its file list and its options.
 * What a pass takes over from the one before it is each component whose text is the same, and what the server still holds
 * of files that are the same, which is why the last snapshot is released after the next one is taken.
 */

import path from 'node:path';

import {
    DiagnosticCategory, flattenDiagnosticMessage, sortAndDeduplicateDiagnostics, type API, type ConfiguredProjectId, type Diagnostic as TypeScriptDiagnostic, type Program,
    type Project, type Snapshot
} from 'typescript7/sync';

import { ask, componentOf, DECLARATION_LIKE, inNodeModules, isDeclarationLike, keyOf, localName, normalizeSlashes, programOf, realPath, release, serve, unserve } from '../native-check.ts';
import { withoutUndeclaredNames } from '../project.ts';
import { containedIn } from './containment.ts';
import { componentDiagnostics, placed, type Component } from './document-diagnostics.ts';
import { folderOfAll, isBelow, leftOutWarning } from './left-out.ts';
import { isReadable, NO_INPUTS, ProjectFiles, stateOf, type DerivedConfig } from './project-files.ts';
import { DiagnosticSeverity, type Finding, type Said } from './types.ts';

/** What one pass found. */
export interface PassResult
{
    /** What is wrong, each once: with the project as a whole first, then file by file. */
    findings: readonly Finding[];
    /** The files checked, as their author knows them. */
    files: readonly string[];
    /** The warning that names the components the config leaves out, if it leaves out any. */
    leftOut?: string;
}

/** A file of a program that is checked. */
interface CheckedFile
{
    /** The program's name for it. */
    name: string;
    /** The file as its author knows it. */
    file: string;
    /** Present for a component. */
    component: Component | undefined;
}

/** What TypeScript says of files, by the server's name for each. */
type SaidOfFiles = Map<string, TypeScriptDiagnostic[]>;

/** A program of a snapshot, and the checked files it answers for. */
interface Asked
{
    snapshot: Snapshot;
    program: Program<ConfiguredProjectId>;
    files: readonly CheckedFile[];
}

/** What TypeScript answers about one config of a pass. */
interface ProgramAnswer
{
    /** The config's own program, for all of its files, then those of the projects it references, each for the files it lists. */
    asked: readonly Asked[];
    /** What is wrong with the config, or with the program as a whole. */
    general: Finding[];
    files: CheckedFile[];
    syntactic: SaidOfFiles;
    semantic: SaidOfFiles;
}

/** "File not found". */
const NOT_FOUND = 6053;

/** What a file listed without its ending may be. */
const ENDINGS = ['', '.ts', '.tsx', '.d.ts', '.js', '.jsx'];

const isFile = (file: string): boolean => stateOf(file)?.isFile() === true;
const isFolder = (file: string): boolean => stateOf(file)?.isDirectory() === true;
const isNetworkPath = (file: string): boolean => process.platform === 'win32' && /^[\\/]{2}/.test(file);
const problem = (code: number, message: string): Finding => ({ severity: DiagnosticSeverity.Error, code, message });
/** The component a `.azeroth.ts` name is written over. */
const componentName = (name: string): string => name.slice(0, -'.ts'.length);
const isDeclarationFile = (file: string): boolean => /\.d\.(?:[^/]+\.)?[cm]?ts$/.test(file);

const byLowerCase = (files: Iterable<string>): Map<string, string> => new Map([...files].map((file) => [normalizeSlashes(file).toLowerCase(), file]));

/** Every folder above files, by its name in lower case. */
function foldersAbove(files: readonly string[]): Set<string>
{
    const folders = new Set<string>();
    for (const file of files)
    {
        for (let folder = path.posix.dirname(file.toLowerCase()); !folders.has(folder); folder = path.posix.dirname(folder))
        {
            folders.add(folder);
        }
    }
    return folders;
}

/** The project a snapshot holds for a config. */
function projectOf(snapshot: Snapshot, config: string): Project<ConfiguredProjectId>
{
    const project = snapshot.getConfiguredProject(config);
    if (project === undefined)
    {
        throw new Error(`TypeScript opened no project for ${ config }`);
    }
    return project;
}

function byFile(diagnostics: readonly TypeScriptDiagnostic[]): SaidOfFiles
{
    const files: SaidOfFiles = new Map();
    for (const diagnostic of diagnostics)
    {
        const key = keyOf(diagnostic.fileName ?? '');
        files.set(key, [...files.get(key) ?? [], diagnostic]);
    }
    return files;
}

/** The check of one project, whose passes share what has not changed. */
export class ProjectCheck
{
    /** The checked directory, as the caller names it. */
    readonly #cwd: string;

    readonly #project: string | undefined;

    readonly #besideProject: boolean;

    /** The folders whose components the last pass could read, none inside another. */
    #roots: readonly string[] = [];

    /** The checked directory by its real path, by which TypeScript names what a link leads to. */
    #real = '';

    /** The components of the last pass, by the server's name for the file each is shown as. */
    #components: ReadonlyMap<string, Component> = new Map();

    /** The snapshots a pass has taken: its own, and those of its second checks. */
    #snapshots: { snapshot: Snapshot; server: API }[] = [];

    /** Every file the programs of the last pass held. */
    #held: readonly string[] = [];

    /** The configs, manifests and other files beside sources the last pass looked for, by their names in lower case. */
    #looked: ReadonlyMap<string, string> = new Map();

    /** The folders the last pass listed or looked for a module in, by their names in lower case. */
    #listed: ReadonlyMap<string, string> = new Map();

    /** The folders the last pass asked for, there or not, those inside installed packages aside. */
    #asked: readonly string[] = [];

    /** The folders it asked for and those above all it held or looked for, by their names in lower case. */
    #above: ReadonlySet<string> = new Set();

    /**
     * @param cwd - The directory to check, whose components may be read.
     * @param project - The config to check under, or its folder, from the process's directory. The nearest one otherwise.
     * @param besideProject - The components in the folder of that config may be read too, wherever it lies.
     */
    constructor(cwd: string, project?: string, besideProject = false)
    {
        this.#cwd = normalizeSlashes(cwd);
        this.#project = project;
        this.#besideProject = besideProject;
    }

    /** Checks the project as it is now. */
    pass(): PassResult
    {
        const { config, refused, looked } = this.#config();
        this.#held = [];
        if (refused !== undefined)
        {
            this.#note(looked);
            return { findings: [refused], files: [] };
        }
        this.#real = realPath(this.#cwd) ?? this.#cwd;
        // A config that is only found above, which nobody named, opens nothing.
        const folder = this.#besideProject && this.#project !== undefined && config !== undefined ? path.dirname(config) : this.#cwd;
        this.#roots = isBelow(`${ folder }/`, this.#cwd) ? [this.#cwd] : isBelow(`${ this.#cwd }/`, folder) ? [folder] : [folder, this.#cwd];
        const files = new ProjectFiles(this.#roots, this.#components);
        const before = this.#snapshots;
        this.#snapshots = [];
        try
        {
            const { answers, general, leftOut } = ask(files.session, (api) => this.#answers(api, files, config));
            this.#components = files.components;
            // One line for one mistake: a projection can hold a text twice, and two projects a file.
            const once = new Map<string, Finding>();
            for (const finding of [...general, ...answers.flatMap((answer) => this.#findings(files, answer))])
            {
                once.set(JSON.stringify([finding.file, finding.range?.start, finding.message]), finding);
            }
            const checked = new Set(answers.flatMap((answer) => answer.files).map(({ file }) => file).filter((file) => !isDeclarationFile(file)));
            const of = ({ file = '' }: Finding): string => file;
            return {
                findings: [...once.values()].toSorted((a, b) => (of(a) < of(b) ? -1 : of(a) > of(b) ? 1 : 0)),
                files: [...checked],
                ...(leftOut === undefined ? {} : { leftOut })
            };
        }
        finally
        {
            // A pass that failed may be mended by a change of what it read.
            this.#note(looked, files);
            for (const { snapshot, server } of [...before, ...this.#snapshots.splice(1)])
            {
                release(snapshot, server);
            }
        }
    }

    /** Notes what a pass looked for, by which a change is known to concern the next one. */
    #note(looked: readonly string[], files?: ProjectFiles): void
    {
        this.#looked = byLowerCase([...looked, ...files?.looked ?? []]);
        this.#listed = byLowerCase(files?.listed ?? []);
        this.#asked = [...files?.asked ?? []].filter((folder) => !inNodeModules(path.posix.dirname(folder)));
        this.#above = foldersAbove([...this.#held, ...this.#looked.values(), ...this.#asked.map((folder) => `${ folder }/.`)]);
    }

    /**
     * Whether a change in the checked directory may change what the next pass finds, beside the sources a check always
     * reacts to.
     *
     * @param name - The path below it of what has changed.
     * @param moved - It was created, renamed or deleted.
     */
    concerns(name: string, moved: boolean): boolean
    {
        return [this.#cwd, this.#real].some((folder) =>
        {
            const file = normalizeSlashes(path.join(folder, name));
            const known = file.toLowerCase();
            // A folder that is renamed or moved in or out reports only itself: one that a file was in or was looked for in, one
            // that was listed, or one in a folder that was.
            return this.#looked.has(known) || (moved && (this.#above.has(known) || this.#listed.has(known) || (this.#listed.has(path.posix.dirname(known)) && isFolder(file))));
        });
    }

    /**
     * What the last pass read outside the checked directory, by a path that lies there or that a link leads there: each file,
     * each config it looked for, found or not, each folder it listed or looked for a module in, and each it did not find.
     */
    outside(): string[]
    {
        const inRoot = containedIn(this.#cwd);
        const known = new Map<string, boolean>();
        const isOutside = (folder: string): boolean =>
        {
            // A folder that is not there lies where the one above it does.
            const outside = known.get(folder) ?? (isFolder(folder) || path.dirname(folder) === folder ? !inRoot(folder) : isOutside(path.dirname(folder)));
            known.set(folder, outside);
            return outside;
        };
        const looked = [...this.#looked.values()].filter((file) => path.posix.basename(file) !== 'package.json' || isFile(file));
        const folders = [...this.#listed.values(), ...this.#asked.filter((folder) => !isFolder(folder))];
        return [...[...this.#held, ...looked].filter((file) => isOutside(path.dirname(file))), ...folders.filter(isOutside)];
    }

    /** Releases what the last pass holds on the server. A later pass starts over. */
    dispose(): void
    {
        for (const { snapshot, server } of this.#snapshots.splice(0))
        {
            release(snapshot, server);
        }
    }

    /** The config this run is about, what is wrong with the way it was named, and the files looked for on the way. */
    #config(): { config?: string; refused?: Finding; looked: string[] }
    {
        const refuse = (code: number, message: string, looked: string[] = []): { refused: Finding; looked: string[] } => ({ refused: problem(code, message), looked });
        const found = (config: string, looked: string[]): { config?: string; refused?: Finding; looked: string[] } => (isReadable(config) ? { config, looked } : refuse(5083, `Cannot read file '${ config }'.`, looked));
        if (this.#project === '')
        {
            return refuse(6044, "Compiler option 'project' expects an argument.");
        }
        const named = this.#project === undefined ? undefined : localName(path.resolve(this.#project));
        const network = [this.#cwd, named].find((each) => each !== undefined && isNetworkPath(each));
        if (network !== undefined)
        {
            // TypeScript 7 reads nothing under one.
            return refuse(5116, `Network path '${ network }' is not supported.`);
        }
        if (!isFolder(this.#cwd))
        {
            return refuse(5058, `The specified path does not exist: '${ this.#cwd }'.`);
        }
        if (named !== undefined)
        {
            const config = isFolder(named) ? path.posix.join(normalizeSlashes(named), 'tsconfig.json') : normalizeSlashes(named);
            if (isFile(config))
            {
                return found(config, [config]);
            }
            return isFolder(named)
                ? refuse(5081, `Cannot find a tsconfig.json file at the current directory: ${ config }.`, [config])
                : refuse(5058, `The specified path does not exist: '${ config }'.`, [config]);
        }
        const looked: string[] = [];
        for (let folder = this.#cwd; ; folder = path.dirname(folder))
        {
            const config = path.posix.join(folder, 'tsconfig.json');
            looked.push(config);
            if (isFile(config))
            {
                return found(config, looked);
            }
            if (path.dirname(folder) === folder)
            {
                return { looked };
            }
        }
    }

    /** Everything a pass asks the server about a config, or about a folder without one. */
    #answers(api: API, files: ProjectFiles, own: string | undefined): { answers: ProgramAnswer[]; general: Finding[]; leftOut: string | undefined }
    {
        const general: Finding[] = [];
        const configs = own === undefined ? [files.alone(api, this.#cwd)] : this.#standing(api, files, own, general, new Set());
        const snapshot = api.createSnapshot({ openProjects: configs.map(({ name }) => name), fileNotifications: { invalidateAll: true } });
        this.#snapshots.push({ snapshot, server: api });
        const taken = new Set<string>();
        const answers = configs.map((config) =>
        {
            const project = projectOf(snapshot, config.name);
            const held = project.program.getSourceFileNames();
            this.#held = [...this.#held, ...held.map((name) => this.#fileOf(files, name))];
            for (const name of project.parsedCommandLine.fileNames)
            {
                taken.add(keyOf(name));
            }
            return this.#answer(api, files, snapshot, config, project, held);
        });
        return { answers, general, leftOut: own === undefined ? undefined : this.#leftOut(api, own, answers, taken) };
    }

    /** The configs that are checked for one: itself, or, where it takes in no file and references others, those. */
    #standing(api: API, files: ProjectFiles, own: string, general: Finding[], seen: Set<string>): DerivedConfig[]
    {
        if (seen.has(keyOf(own)))
        {
            return [];
        }
        seen.add(keyOf(own));
        const config = files.derive(api, own);
        const parsed = config.references.length === 0 ? undefined : api.parseConfigFile(config.name);
        if (parsed === undefined || parsed.fileNames.length > 0)
        {
            return [config];
        }
        general.push(...this.#general(files, [...config.errors, ...parsed.errors, ...this.#saidOf(api, config)]));
        return config.references.filter(isReadable).flatMap((each) => this.#standing(api, files, each, general, seen));
    }

    /** What TypeScript says of a program under the project's own config, placed in that config. A folder without one has none. */
    #saidOf(api: API, config: DerivedConfig): readonly TypeScriptDiagnostic[]
    {
        if (config.said === undefined && config.own !== undefined)
        {
            const snapshot = api.createSnapshot({ openProjects: [config.own] });
            try
            {
                config.said = projectOf(snapshot, config.own).program.getProgramDiagnostics();
            }
            finally
            {
                snapshot.dispose();
            }
        }
        return config.said ?? [];
    }

    /** What TypeScript says of one config's program. */
    #answer(api: API, files: ProjectFiles, snapshot: Snapshot, config: DerivedConfig, project: Project<ConfiguredProjectId>, held: readonly string[]): ProgramAnswer
    {
        const { program, parsedCommandLine: { fileNames: listed, errors } } = project;
        const { noLib, lib } = program.getCompilerOptions();
        const said = [
            // What does not parse in the project's config is said only where that one is extended. A folder without a config
            // that holds no component has nothing to check.
            ...config.errors, ...errors.filter(({ code }) => code !== NO_INPUTS || config.own !== undefined),
            ...program.getProgramDiagnostics(),
            // TypeScript checks every file of the program to answer this, and with a library it says nothing new.
            ...(noLib === true || lib?.length === 0 ? program.getGlobalDiagnostics() : [])
        ];
        // An error in one of the check's own configs is one in the project's, unless it is about what the check alone says.
        const general = this.#general(files, said.flatMap((each) =>
        {
            const derived = files.configs.get(keyOf(each.fileName ?? ''));
            return derived === undefined ? [each] : this.#saidOf(api, derived).filter(({ code }) => code === each.code);
        }));

        // A component TypeScript takes for a declaration file, in which it checks nothing.
        const declarationLike = (name: string): boolean => name.endsWith('.azeroth.ts') && isDeclarationLike(name) && files.session.component(componentName(name)) !== undefined;
        const refused = listed.filter(declarationLike).map(componentName);
        const names = (message: string, all: readonly string[]): boolean => all.some((file) => message.includes(`'${ file }'`));
        const present = new Set(held.map(keyOf));
        const heldAs = (name: string): string | undefined => ENDINGS.map((ending) => keyOf(`${ name }${ ending }`)).find((each) => present.has(each));
        const lacking = listed.filter((name) => heldAs(name) === undefined).map((name) => this.#fileOf(files, name));
        const findings = [
            ...general.filter(({ code, message }) => code !== NOT_FOUND || !names(message, refused)),
            ...lacking.filter((file) => !general.some(({ message }) => names(message, [file]))).map((file) => problem(NOT_FOUND, `File '${ file }' not found.`)),
            ...refused.map((file): Finding => ({ file, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: DiagnosticSeverity.Error, message: DECLARATION_LIKE }))
        ];

        const inList = new Set(listed.map(heldAs));
        const checked = held.flatMap((name): CheckedFile[] =>
        {
            const component = name.endsWith('.azeroth.ts') ? files.components.get(keyOf(name)) : undefined;
            // A re-export is held beside its component, and nothing is checked in what TypeScript takes for a declaration file.
            const passedOver = component === undefined ? componentOf(files.session, name) !== undefined : declarationLike(name);
            const taken = !passedOver && (inList.has(keyOf(name)) || (component !== undefined && !this.#isInstalled(name)));
            return taken ? [{ name, file: component === undefined ? name : componentName(name), component }] : [];
        });
        const syntactic = byFile(program.getSyntacticDiagnostics(checked.map(({ name }) => name)));
        const asked = [{ snapshot, program, files: checked }, ...this.#ofReferences(api, snapshot, config, checked)];
        const semantic = new Map(asked.flatMap((each) => [...this.#semantic(api, files, each)]));
        return { asked, general: findings, files: checked, syntactic, semantic };
    }

    /**
     * The projects a config references that list files of its program, each with those. TypeScript says nothing of such a
     * file where it is only referenced: it is asked of its own project.
     */
    #ofReferences(api: API, snapshot: Snapshot, config: DerivedConfig, checked: readonly CheckedFile[]): Asked[]
    {
        const references = new Set(config.referenced);
        for (const reference of references)
        {
            for (const further of reference.referenced)
            {
                references.add(further);
            }
        }
        const asked = [...references].flatMap(({ name }): { name: string; theirs: CheckedFile[] }[] =>
        {
            const listed = new Set(api.parseConfigFile(name).fileNames.map(keyOf));
            const theirs = checked.filter((file) => listed.has(keyOf(file.name)));
            return theirs.length === 0 ? [] : [{ name, theirs }];
        });
        if (asked.length === 0)
        {
            return [];
        }
        const opened = snapshot.update({ openProjects: asked.map(({ name }) => name) });
        this.#snapshots.push({ snapshot: opened, server: api });
        return asked.map(({ name, theirs }) => ({ snapshot: opened, program: projectOf(opened, name).program, files: theirs }));
    }

    /**
     * The semantic errors of a program's files. A component is checked again as long as TypeScript stops at a name it may
     * leave undeclared, in snapshots over the pass's own.
     */
    #semantic(api: API, files: ProjectFiles, { snapshot, program, files: checked }: Asked): SaidOfFiles
    {
        const errors = byFile(program.getSemanticDiagnostics(checked.map(({ name }) => name)));
        const texts = new Map<string, string>();
        for (;;)
        {
            const again = checked.flatMap(({ name, component }): [name: string, text: string][] =>
            {
                const found = (errors.get(keyOf(name)) ?? []).map((each) => ({ start: each.pos, length: each.end - each.pos, code: each.code, messageText: flattenDiagnosticMessage(each, ' ') }));
                const text = component === undefined ? null : withoutUndeclaredNames(texts.get(name) ?? component.code, component.mapping, found);
                return text === null ? [] : [[name, text]];
            });
            if (again.length === 0)
            {
                return errors;
            }
            const over = snapshot.update({
                fileSystem: { kind: 'layer', files: Object.fromEntries(again.map(([name, text]) => [name, serve(files.session, text)])) },
                ensurePrograms: [program.id]
            });
            this.#snapshots.push({ snapshot: over, server: api });
            const found = byFile(programOf(over, program.id).getSemanticDiagnostics(again.map(([name]) => name)));
            for (const [name, text] of again)
            {
                texts.set(name, text);
                errors.set(keyOf(name), found.get(keyOf(name)) ?? []);
            }
        }
    }

    /** What is wrong in one program: with its config, in its files and, where nothing is, in what they declare. */
    #findings(files: ProjectFiles, { asked, general, files: checked, syntactic, semantic }: ProgramAnswer): Finding[]
    {
        const findings = [...general, ...checked.flatMap(({ name, file, component }): Finding[] =>
        {
            const [syntax, types] = [syntactic, semantic].map((said) => said.get(keyOf(name)) ?? []) as [TypeScriptDiagnostic[], TypeScriptDiagnostic[]];
            if (component === undefined)
            {
                return [...syntax, ...types].map((each) => this.#finding(files, each));
            }
            const said = [...syntax.map((each) => this.#said(files, each, true)), ...types.map((each) => this.#said(files, each))];
            return componentDiagnostics(component, said).map((each) => ({ ...each, file }));
        })];
        const declaring = asked.filter(({ program }) =>
        {
            const { declaration, composite } = program.getCompilerOptions();
            return declaration === true || composite === true;
        });
        if (declaring.length === 0 || findings.some(({ severity }) => severity === DiagnosticSeverity.Error))
        {
            return findings;
        }
        const declared = byFile(ask(files.session, () => declaring.flatMap(({ program, files: theirs }) => program.getDeclarationDiagnostics(theirs.map(({ name }) => name)))));
        return [...findings, ...checked.flatMap(({ name, file, component }): Finding[] =>
        {
            const found = declared.get(keyOf(name)) ?? [];
            return component === undefined
                ? found.map((each) => this.#finding(files, each))
                : placed(component, found.map((each) => this.#said(files, each))).map((each) => ({ ...each, file }));
        })];
    }

    /** The components below the project that it leaves out, as a warning. */
    #leftOut(api: API, own: string, answers: readonly ProgramAnswer[], taken: ReadonlySet<string>): string | undefined
    {
        const checked = answers.flatMap((answer) => answer.files);
        const components = checked.filter(({ component }) => component !== undefined).map(({ file }) => file);
        // A config that lies elsewhere may take in something of its own folder, of the checked directory, or of both.
        const taking = this.#roots.length === 1 ? [] : this.#roots.filter((root) => checked.some(({ file }) => isBelow(file, root) && !isDeclarationFile(file)));
        const folders = taking.length > 0 ? taking : [folderOfAll(path.dirname(own), components, this.#roots.at(-1) ?? this.#cwd)];
        const found = folders.flatMap((folder) => api.parseJsonConfigFileContent({ include: ['**/*.azeroth.ts'], exclude: ['**/dist'] }, { configDirectory: folder }).fileNames);
        const others = found.filter((name) => !taken.has(keyOf(name))).map(componentName).filter(isFile);
        // A component that is checked through a link is not left out where it really is.
        const real = new Set(others.length === 0 ? [] : components.map(realPath));
        const leftOut = others.filter((file) => !real.has(realPath(file)));
        return leftOut.length === 0 ? undefined : leftOutWarning(normalizeSlashes(path.relative(this.#cwd, own)), folders, leftOut, checked.map(({ file }) => file), this.#cwd);
    }

    /** Whether a file belongs to an installed package. The checked directory may itself lie in a node_modules folder. */
    #isInstalled(name: string): boolean
    {
        const root = this.#roots.map((each) => realPath(each) ?? each).find((each) => isBelow(name, each)) ?? this.#cwd;
        return inNodeModules(path.relative(root, name));
    }

    #general(files: ProjectFiles, said: readonly TypeScriptDiagnostic[]): Finding[]
    {
        return sortAndDeduplicateDiagnostics(said).map((each) => this.#finding(files, each));
    }

    /** What TypeScript says, where it says it. */
    #finding(files: ProjectFiles, diagnostic: TypeScriptDiagnostic): Finding
    {
        const { fileName, startPosition, endPosition } = diagnostic;
        const { severity, message, code } = this.#said(files, diagnostic);
        return {
            ...(fileName === undefined ? {} : { file: this.#fileOf(files, fileName) }),
            ...(startPosition === undefined || endPosition === undefined ? {} : { range: { start: startPosition, end: endPosition } }),
            severity, message, code
        };
    }

    #said(files: ProjectFiles, diagnostic: TypeScriptDiagnostic, syntax = false): Said
    {
        return {
            start: diagnostic.pos,
            length: diagnostic.end - diagnostic.pos,
            severity: diagnostic.category === DiagnosticCategory.Error ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning,
            message: this.#authored(files, unserve(files.session, flattenDiagnosticMessage(diagnostic, '\n'))),
            code: diagnostic.code,
            syntax
        };
    }

    /** A message that names files as their author knows them. */
    #authored(files: ProjectFiles, message: string): string
    {
        // A file is named in quotes, by its whole path, which may hold an apostrophe.
        const named = message.replace(/(?<=['"])(?:[A-Za-z]:)?\/[^"\n]*?\.ts(?=['"])/g, (name) => this.#fileOf(files, name));
        return [...files.configs.values()].reduce((text, { name, own }) => (own === undefined ? text : text.replaceAll(path.posix.basename(name), path.posix.basename(own))), named)
            // A module is named without its ending: one found through a re-export, by that.
            .replace(/\.d\.azeroth(?=")/g, '.azeroth')
            // A pattern that names components was written without the ending.
            .replace(/\.azeroth\.ts(?=")/g, '.azeroth');
    }

    /** A file as its author knows it: a component, there or not, for a name TypeScript has one under. */
    #fileOf(files: ProjectFiles, name: string): string
    {
        return componentOf(files.session, name) ?? (name.endsWith('.azeroth.ts') ? componentName(name) : name);
    }
}
