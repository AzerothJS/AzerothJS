/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * The type-check server, on the TypeScript 7 native compiler, and the backend of the build's check. azeroth-tsc checks its
 * projects (check/project-check.ts) on the same server, through the same filesystem callbacks.
 *
 * One type-check server per thread, beside the parse server: its filesystem callbacks project `.azeroth` dependencies,
 * and a projection parses. The build's checker holds one program in a snapshot on that server; each check derives the next
 * snapshot from it, so unchanged files are reused server-side.
 *
 * How `.azeroth` files reach the checker without a module-resolution hook: the resolver, given
 * `import './child.azeroth'`, appends `.ts` and probes `child.azeroth.ts`, and the filesystem callbacks answer that probe
 * with the dependency's projection. An extensionless import (`./child` for `child.azeroth`) probes `child.ts`, which,
 * when no real file of that name exists, is answered with a re-export of `./child.azeroth.ts`, so both spellings reach one
 * module. A twin's real path is its component's, so a linked package's component is one module however it is imported.
 * Everything else is the server's own filesystem, so node_modules and lib files resolve natively.
 *
 * @internal Compiler support; not part of the package's public API.
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';

import { API, ModuleKind, ModuleResolutionKind, ScriptTarget, flattenDiagnosticMessage, type Diagnostic, type Program, type ProjectId, type RawCompilerOptions, type Snapshot, type SyntheticProjectId } from 'typescript7/sync';
import { serverFS, type FileSystemEntries } from 'typescript7/fs';
import { ScriptKind, SyntaxKind, isExportAssignment, isExportDeclaration, isImportDeclaration, isImportEqualsDeclaration, isNamedExports, isNamespaceExport, type ModuleExportName, type Statement } from 'typescript7/ast';

import { CompileError } from './markup-parser.ts';
import { generateVirtualCode } from './project.ts';
import { dropServer, isLoneSurrogate, literalText, parseSource, rethrowParseServerError, serverRequest, type ServerSlot } from './ts-parser.ts';

/** A raw (unmapped) diagnostic of the checked module, its message flattened as TypeScript prints it. */
export interface RawDiagnostic
{
    start: number;
    length: number;
    code: number;
    messageText: string;
    /** The codes of what TypeScript adds to it, such as "Did you mean to call this expression?". */
    related: readonly number[];
}

/** Raw diagnostics for one checked module. */
export interface NativeCheckResult
{
    syntactic: RawDiagnostic[];
    semantic: RawDiagnostic[];
}

/** Reads a `.azeroth` source by absolute path; undefined when there is none. */
type ReadAzeroth = (path: string) => string | undefined;

/** The compiler options every check runs under. */
const CHECK_OPTIONS: RawCompilerOptions =
{
    target: ScriptTarget.ESNext,
    lib: ['lib.esnext.d.ts', 'lib.dom.d.ts'],
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    moduleResolution: ModuleResolutionKind.Bundler,
    module: ModuleKind.ESNext
};

/** A path as TypeScript writes it. */
export const normalizeSlashes = (p: string): string => p.replace(/\\/g, '/');

/** Whether a path lies under a node_modules folder. */
export const inNodeModules = (path: string): boolean => /(^|\/)node_modules(\/|$)/.test(normalizeSlashes(path));

/** A Windows device-namespace name of a local file (`\\?\C:\x`, `\\.\C:\x`) as the plain path it stands for. */
export function localName(fileName: string): string
{
    return process.platform === 'win32' ? fileName.replace(/^[\\/]{2}[?.][\\/](?=[A-Za-z]:)/, '') : fileName;
}

/** The native real path of an existing file or folder, forward-slashed, or null. */
export function realPath(file: string): string | null
{
    try
    {
        return normalizeSlashes(realpathSync.native(file));
    }
    catch
    {
        return null;
    }
}

/** Whether TypeScript takes the file under a `.ts` name of its own for a declaration file, in which it checks nothing. */
export const isDeclarationLike = (file: string): boolean => (normalizeSlashes(file).split('/').at(-1) ?? '').includes('.d.');

/** Why a component named so cannot be checked. */
export const DECLARATION_LIKE = 'TypeScript reads a name holding ".d." as a declaration file and checks nothing in it; rename the file';

/**
 * A component's text on disk, decoded as TypeScript reads a file: UTF-16 by its byte-order mark, else UTF-8, and the mark
 * is no part of the text. Undefined when the file is missing or cannot be read.
 */
export function readDisk(path: string): string | undefined
{
    let bytes: Buffer;
    try
    {
        bytes = readFileSync(path);
    }
    catch
    {
        return undefined;
    }
    if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF)
    {
        // Big-endian UTF-16, which Node does not decode: each pair swapped into little-endian.
        return Buffer.from(bytes.subarray(2, 2 + ((bytes.length - 2) & ~1))).swap16().toString('utf16le');
    }
    if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE)
    {
        return bytes.toString('utf16le', 2);
    }
    return bytes.toString('utf8').replace(/^\ufeff/, '');
}

/**
 * What a check serves TypeScript beside what the disk holds. The filesystem callbacks answer for whichever session is
 * asking: calls are synchronous and single-threaded, so a session installs itself for the length of its request.
 */
export interface Session
{
    /** The text handed over for each file the check writes itself, by the server's name for it. */
    store: Map<string, string>;
    /** A component as TypeScript, by its path: its projection, or undefined where there is none to serve. */
    component: (azerothPath: string) => string | undefined;
    /** The caller reads its own files, so every folder outside node_modules may hold one. */
    claimFolders: boolean;
    /** Present where a project is checked under its own config, whose patterns match files. */
    project?: {
        /** What a folder holds, its components included. */
        list(folder: string): FileSystemEntries | typeof serverFS.useOS;
        /** Told of each file TypeScript looks for, found or not. */
        looksFor(file: string): void;
        /** Told of each folder TypeScript asks for. In one that is not there it looks for no file. */
        looksIn(folder: string): void;
        /** A package's manifest as TypeScript is shown it, or undefined where that is what the disk holds. */
        manifest(file: string): string | undefined;
        /** Whether TypeScript may look for a component only as a declaration of an arbitrary extension. */
        declares(component: string): boolean;
        /** Whether a component is asked for by the name the disk has. */
        spelled(component: string): boolean;
    };
    /** The character served for each lone surrogate (JSON cannot carry one), one code unit each. */
    standIns: Map<number, string>;
    /** Stand-in candidates a served text holds itself, raw or escaped: never chosen. */
    reserved: Set<number>;
    /** A served text holds a character already chosen as a stand-in, so messages keep their stand-ins. */
    ambiguous: boolean;
    /** The first error a filesystem callback met, thrown by the check once the request returns. */
    failure?: { error: unknown };
}

/** A session that serves components and nothing else yet. */
export const newSession = (component: Session['component'], claimFolders: boolean): Session =>
    ({ store: new Map(), component, claimFolders, standIns: new Map(), reserved: new Set(), ambiguous: false });

let activeSession: Session | null = null;

/**
 * Refuses to use a checker while a check is running, which only a filesystem callback of that check can try. The check's
 * request holds a program, and TypeScript 7.1 can answer a request that adds a file to it with a program that lacks the
 * file when another request is sent from inside it.
 */
function idle(): void
{
    if (activeSession !== null)
    {
        throw new Error('AzerothJS cannot use a type checker from inside a readFile, while a check is running');
    }
}

// Stand-ins: the noncharacters U+FDD0 to U+FDEF first, reserved for a program's internal use, then the private-use area,
// which fonts of icons fill.
const STAND_INS: readonly [first: number, last: number][] = [[0xFDD0, 0xFDEF], [0xE000, 0xF8FF]];
const isCandidate = (code: number): boolean => STAND_INS.some(([first, last]) => code >= first && code <= last);

/** Notes a stand-in candidate a served text holds, so it is never chosen. */
function reserve(session: Session, code: number): void
{
    if (!isCandidate(code))
    {
        return;
    }
    session.reserved.add(code);
    for (const used of session.standIns.values())
    {
        if (used.charCodeAt(0) === code)
        {
            session.ambiguous = true;
        }
    }
}

function standInOf(session: Session, surrogate: number): string
{
    const known = session.standIns.get(surrogate);
    if (known !== undefined)
    {
        return known;
    }
    const taken = new Set([...session.standIns.values()].map((standIn) => standIn.charCodeAt(0)));
    for (const [first, last] of STAND_INS)
    {
        for (let code = first; code <= last; code++)
        {
            if (!session.reserved.has(code) && !taken.has(code))
            {
                const standIn = String.fromCharCode(code);
                session.standIns.set(surrogate, standIn);
                return standIn;
            }
        }
    }
    throw new Error('AzerothJS cannot type-check text that holds lone surrogates and every character it could stand them in with.');
}

/**
 * The text as the server can read it. A lone surrogate cannot cross the server's JSON and ends the server process, so
 * each one is served as a stand-in, one code unit, the same one for the same surrogate in every text of the session:
 * positions hold, and messages are mapped back.
 */
export function serve(session: Session, text: string): string
{
    for (const [, short, long] of text.matchAll(/\\u(?:([0-9a-fA-F]{4})|\{([0-9a-fA-F]+)\})/g))
    {
        reserve(session, Number.parseInt(short ?? long ?? '', 16));
    }
    for (let i = 0; i < text.length; i++)
    {
        reserve(session, text.charCodeAt(i));
    }
    if (text.isWellFormed())
    {
        return text;
    }
    let served = '';
    for (let i = 0; i < text.length; i++)
    {
        served += isLoneSurrogate(text, i) ? standInOf(session, text.charCodeAt(i)) : text[i];
    }
    return served;
}

/** A message with each stand-in back as its lone surrogate. */
export function unserve(session: Session, message: string): string
{
    if (session.standIns.size === 0 || session.ambiguous)
    {
        return message;
    }
    let out = message;
    for (const [surrogate, standIn] of session.standIns)
    {
        out = out.replaceAll(standIn, String.fromCharCode(surrogate));
    }
    return out;
}

/** A module that passes a component's exports on under another name. */
function passedOn(twin: string, code: string): string
{
    const specifier = JSON.stringify(`./${ twin.slice(twin.lastIndexOf('/') + 1) }`);
    const { statements } = parseSource(code, ScriptKind.TS);
    const modifiersOf = (statement: Statement): readonly { kind: SyntaxKind }[] => ('modifiers' in statement ? (statement.modifiers as readonly { kind: SyntaxKind }[] | undefined) ?? [] : []);
    const named = (name: ModuleExportName): boolean => (name.kind === SyntaxKind.Identifier ? name.text : literalText(name)) === 'default';
    // `export default`, `export =`, or `default` named in an export clause.
    const exportsDefault = (statement: Statement): boolean =>
    {
        if (isExportDeclaration(statement))
        {
            const clause = statement.exportClause;
            return clause !== undefined && (isNamespaceExport(clause) ? named(clause.name) : isNamedExports(clause) && clause.elements.some((element) => named(element.name)));
        }
        return isExportAssignment(statement) || modifiersOf(statement).some((modifier) => modifier.kind === SyntaxKind.DefaultKeyword);
    };
    const ofModule = (statement: Statement): boolean => isImportDeclaration(statement) || isImportEqualsDeclaration(statement) || isExportDeclaration(statement) || isExportAssignment(statement)
        || modifiersOf(statement).some((modifier) => modifier.kind === SyntaxKind.ExportKeyword);
    if (!statements.some(ofModule))
    {
        // No module: TypeScript says so where it is imported, as it does of the component under its own name.
        return `/// <reference path=${ specifier } />\n`;
    }
    // TypeScript takes a declaration file without a default export for a CommonJS module, whose default is the whole of it,
    // unless a name `__esModule` says otherwise. A library's type, so a barrel of several components has one such name.
    return `export * from ${ specifier };\n${ statements.some(exportsDefault) ? `export { default } from ${ specifier };` : 'export type { Partial as __esModule };' }\n`;
}

/** The component a served name stands for, and what the name ends in where the component's ends in `.azeroth`. */
function servedAs(session: Session, name: string): { component: string; ending: string } | undefined
{
    const { project } = session;
    const as = (ending: string): { component: string; ending: string } => ({ component: `${ name.slice(0, -ending.length) }.azeroth`, ending });
    // An error TypeScript places where a file is imported, such as a name in the wrong case, lies in a re-export where one is
    // served, and nobody reads it there. So one is served only for Node's resolution, where an ES module finds nothing else.
    if (name.endsWith('.d.azeroth.ts'))
    {
        const served = as('.d.azeroth.ts');
        return project?.declares(served.component) === true && project.spelled(served.component) ? served : undefined;
    }
    if (name.endsWith('.azeroth.ts'))
    {
        return as('.azeroth.ts');
    }
    if (!name.endsWith('.ts') || name.endsWith('.d.ts') || existsSync(name))
    {
        return undefined;
    }
    const served = as('.ts');
    return project?.spelled(served.component) === false ? undefined : served;
}

/** A component as its twin holds it: the text handed over for the twin, else the projection. */
const twinText = (session: Session, component: string): string | undefined => session.store.get(keyOf(`${ component }.ts`)) ?? session.component(component);

/** Whether a session serves a file under a name. */
const isServed = (session: Session, name: string): boolean => session.store.has(keyOf(name)) || componentOf(session, name) !== undefined;

/** A declaration somebody wrote for a component that is served itself. TypeScript would look for it first. */
const isReplaced = (session: Session, name: string): boolean =>
    name.endsWith('.d.azeroth.ts') && !isServed(session, name) && twinText(session, `${ name.slice(0, -'.d.azeroth.ts'.length) }.azeroth`) !== undefined;

/**
 * The active session's text for a virtual path, or undefined when the server's own filesystem answers. Beside the texts
 * handed over there are three families: `<x>.azeroth.ts` (a projection twin, probed when the import names `.azeroth`),
 * `<x>.ts` where only `<x>.azeroth` exists (an extensionless import; a real `<x>.ts` always wins) and, where the project
 * needs it, `<x>.d.azeroth.ts`, the last two answered with a re-export of the twin.
 */
function virtualRead(session: Session, name: string): string | undefined
{
    const stored = session.store.get(keyOf(name));
    const served = stored === undefined ? servedAs(session, name) : undefined;
    if (served === undefined)
    {
        return stored;
    }
    const text = twinText(session, served.component);
    return text === undefined || served.ending === '.azeroth.ts' ? text : passedOn(`${ served.component }.ts`, text);
}

/** The component a session serves under a name, or undefined for any other file. */
export function componentOf(session: Session, name: string): string | undefined
{
    const served = servedAs(session, name);
    return served !== undefined && twinText(session, served.component) !== undefined ? served.component : undefined;
}

/** The real path of a served name: its component's, with the same ending. Undefined where the disk answers for itself. */
function virtualRealPath(session: Session, name: string): string | undefined
{
    const served = servedAs(session, name);
    const real = served === undefined || !isServed(session, name) ? null : realPath(served.component);
    return real?.endsWith('.azeroth') === true ? `${ real.slice(0, -'.azeroth'.length) }${ served?.ending }` : undefined;
}

/**
 * Whether a file is a component by its own name, which TypeScript is never shown: it knows a component by its twin, and
 * reads one that a config's `extends` names as JSON.
 */
export function isComponentName(name: string): boolean
{
    // Windows opens a file by its name with dots and spaces after it, and by its short name.
    const plain = process.platform === 'win32' ? name.replace(/[. ]+$/, '') : name;
    return /\.azeroth$/i.test(plain) || (!/\.(?:[cm]?[jt]sx?|json)$/i.test(plain) && /\.azeroth$/i.test(realPath(plain) ?? ''));
}

/**
 * The key a session keeps a file's text under: the server's own name for the file. Where the file system ignores case,
 * the server takes every spelling of a path for one file and reads it under whichever it met first.
 */
export function keyOf(name: string): string
{
    return checkServer.api?.getCanonicalFileName(name) ?? name;
}

/**
 * One filesystem answer for the active session. A callback must not throw: the server would refuse every later
 * request. An error is kept for the check to throw once the request returns, and the file reads as missing.
 */
function guard<T>(missing: T, answer: (session: Session) => T | typeof serverFS.useOS): T | typeof serverFS.useOS
{
    const session = activeSession;
    if (session === null)
    {
        return serverFS.useOS;
    }
    try
    {
        return answer(session);
    }
    catch (error)
    {
        session.failure ??= { error };
        return missing;
    }
}

const checkServer: ServerSlot =
{
    task: 'type-check',
    options:
    {
        fs:
        {
            fileExists: (f) => guard(false, (session) =>
            {
                const name = normalizeSlashes(f);
                session.project?.looksFor(name);
                return isComponentName(f) || isReplaced(session, name) ? false : isServed(session, name) ? true : serverFS.useOS;
            }),
            readFile: (f) => guard(undefined, (session) =>
            {
                if (isComponentName(f))
                {
                    return undefined;
                }
                const name = normalizeSlashes(f);
                const text = virtualRead(session, name) ?? (name.endsWith('/package.json') ? session.project?.manifest(name) : undefined);
                return text === undefined ? serverFS.useOS : serve(session, text);
            }),
            directoryExists: (d) => guard(false, (session) =>
            {
                session.project?.looksIn(normalizeSlashes(d));
                return session.claimFolders && !inNodeModules(d) ? true : serverFS.useOS;
            }),
            getAccessibleEntries: (d) => guard<FileSystemEntries>({ files: [], directories: [], symlinks: undefined }, (session) => session.project?.list(normalizeSlashes(d)) ?? serverFS.useOS),
            realpath: (f) => guard<string>(f, (session) => virtualRealPath(session, normalizeSlashes(f)) ?? serverFS.useOS),
            stat: serverFS.useOS,
            writeFile: serverFS.noop,
            removeFile: serverFS.noop
        }
    },
    api: undefined,
    startFailure: undefined
};

/**
 * Sends one request, or several, with the callbacks serving a session. An error a callback met is thrown once they return.
 */
export function ask<T>(session: Session, request: (api: API) => T): T
{
    idle();
    activeSession = session;
    let failure: { error: unknown } | undefined;
    let answer: T;
    try
    {
        answer = serverRequest(checkServer, request);
    }
    finally
    {
        failure = session.failure;
        delete session.failure;
        activeSession = null;
    }
    if (failure !== undefined)
    {
        throw failure.error;
    }
    return answer;
}

function diagnosticsOf(diagnostics: readonly Diagnostic[], session: Session): RawDiagnostic[]
{
    return diagnostics.map((diagnostic) => ({
        start: diagnostic.pos,
        length: diagnostic.end - diagnostic.pos,
        code: diagnostic.code,
        messageText: unserve(session, flattenDiagnosticMessage(diagnostic, ' ')),
        related: diagnostic.relatedInformation?.map(({ code }) => code) ?? []
    }));
}

/** A module's raw diagnostics in a program. */
function resultOf(program: Program<SyntheticProjectId>, name: string, session: Session): NativeCheckResult
{
    return {
        syntactic: diagnosticsOf(program.getSyntacticDiagnostics(name), session),
        semantic: diagnosticsOf(program.getSemanticDiagnostics(name), session)
    };
}

/** The program a snapshot derived from another one holds under the same id. */
export function programOf<Id extends ProjectId>(snapshot: Snapshot, id: Id): Program<Id>
{
    const program = snapshot.getProgram(id);
    if (program === undefined)
    {
        throw new Error(`the snapshot lost its program ${ id }`);
    }
    return program;
}

/**
 * Releases a snapshot of a server. One of a server that is gone went with it, and a release sent there must not cost the
 * live one; a failed release costs the server it was sent to, not the answer.
 */
export function release(snapshot: Snapshot | null, server: API | undefined): void
{
    if (snapshot === null || server !== checkServer.api)
    {
        return;
    }
    try
    {
        snapshot.dispose();
    }
    catch
    {
        dropServer(checkServer);
    }
}

/** A fault of the projection in a component that TypeScript asked for, naming the file. */
export const projectionFailure = (azerothPath: string, error: unknown): Error =>
    new Error(`AzerothJS could not project ${ azerothPath } for the type check: ${ error instanceof Error ? error.message : String(error) }`, { cause: error });

/** The incremental backend: one long-lived program whose roots and contents evolve. */
export interface NativeIncrementalBackend
{
    /** Registers root paths (the `<x>.azeroth.ts` twins) without checking them. */
    prime(tsPaths: readonly string[]): void;

    /**
     * Checks one module from its current projection and returns what `read` makes of its raw diagnostics. `read` may ask
     * for the module's diagnostics as if its text were another, in the same program, which stays as it was.
     */
    check<T>(tsPath: string, code: string, read: (result: NativeCheckResult, asIf: (text: string) => NativeCheckResult) => T): T;

    /**
     * A number that changes whenever what a check reads may have: a text handed over, a primed root, a notice.
     * Like every other call, it is refused from inside a readFile of a running check.
     */
    revision(): number;

    /** Marks one file changed on disk; the next check tells the server to re-read it. */
    invalidate(tsPath: string): void;

    /** Releases what the backend holds on the server and forgets every file; a later check starts over. */
    dispose(): void;
}

/**
 * Builds the incremental backend. Roots accumulate in one program, each check derives the next snapshot from the
 * previous one, and a content change notifies just that file.
 *
 * @param readAzeroth - Reads a dependency `.azeroth` source.
 * @param claimFolders - The reader serves files of its own, so folders outside node_modules are taken to exist.
 */
export function createNativeIncrementalBackend(readAzeroth: ReadAzeroth, claimFolders: boolean): NativeIncrementalBackend
{
    const roots = new Set<string>();
    // Projections computed for dependencies, by the server's name for each twin.
    const projections = new Map<string, string | undefined>();
    const session = newSession((azerothPath) =>
    {
        const key = keyOf(`${ azerothPath }.ts`);
        if (projections.has(key))
        {
            return projections.get(key);
        }
        // A component whose markup does not compile projects to nothing, so its imports type as `any`: its own transform
        // reports the error. Anything else thrown here fails the check, naming the file, and nothing is cached.
        const source = readAzeroth(azerothPath);
        let code: string | undefined;
        if (source !== undefined)
        {
            try
            {
                code = generateVirtualCode(source).code;
            }
            catch (error)
            {
                rethrowParseServerError(error);
                if (!(error instanceof CompileError))
                {
                    throw projectionFailure(azerothPath, error);
                }
            }
        }
        projections.set(key, code);
        return code;
    }, claimFolders);
    let snapshot: Snapshot | null = null;
    // The server the snapshot lives on; a snapshot dies with its server.
    let owner: API | undefined;
    let program: SyntheticProjectId | undefined;
    let rootsDirty = true;
    // A failed read was answered as a missing file, and the server keeps that answer: the next check rereads everything.
    let rereadAll = false;
    // Files invalidated between checks (a dependency edited on disk). The next check drops what the session holds for
    // them and reports them changed, so the server re-reads them.
    const pendingChanged = new Set<string>();
    let revision = 0;

    const next = (api: API, changed: string[]): { snapshot: Snapshot; program: Program<SyntheticProjectId> } =>
    {
        if (snapshot === null || owner !== api || program === undefined)
        {
            const created = api.createSnapshot({ createPrograms: [{ rootFiles: [...roots], compilerOptions: CHECK_OPTIONS }] });
            const [first] = created.operation.createdPrograms;
            return { snapshot: created, program: first };
        }
        const id = program;
        // An update only marks a program dirty; ensurePrograms rebuilds it, or it answers from before the change.
        const updated = snapshot.update({
            ...(rootsDirty ? { reconfigurePrograms: [{ id, rootFiles: [...roots], compilerOptions: CHECK_OPTIONS }] } : {}),
            ...(rereadAll ? { fileNotifications: { invalidateAll: true } } : changed.length > 0 ? { fileNotifications: { changed } } : {}),
            ensurePrograms: [id]
        });
        return { snapshot: updated, program: programOf(updated, id) };
    };

    // A file whose read failed was taken for missing, and the server keeps that answer: the next check rereads everything.
    const send = <T>(request: (api: API) => T): T =>
    {
        try
        {
            return ask(session, request);
        }
        catch (error)
        {
            rereadAll = true;
            throw error;
        }
    };

    // An extensionless import of a module is the `<x>.ts` re-export, which reads the module's text too.
    const withReexport = (name: string): string[] =>
    {
        const stem = name.endsWith('.azeroth.ts') ? name.slice(0, -'.azeroth.ts'.length) : null;
        return stem !== null && !stem.endsWith('.azeroth') ? [name, `${ stem }.ts`] : [name];
    };

    return {
        prime(tsPaths: readonly string[]): void
        {
            idle();
            for (const tsPath of tsPaths)
            {
                const name = normalizeSlashes(tsPath);
                if (!roots.has(name))
                {
                    roots.add(name);
                    rootsDirty = true;
                    revision++;
                }
            }
        },

        check<T>(tsPath: string, code: string, read: (result: NativeCheckResult, asIf: (text: string) => NativeCheckResult) => T): T
        {
            idle();
            const name = normalizeSlashes(tsPath);
            if (!roots.has(name))
            {
                roots.add(name);
                rootsDirty = true;
            }

            let replaced: Snapshot | null = null;
            try
            {
                const { result, base, id } = send((api) =>
                {
                    const changed = [...pendingChanged];
                    for (const file of changed)
                    {
                        session.store.delete(keyOf(file));
                        projections.delete(keyOf(file));
                    }
                    const key = keyOf(name);
                    if (session.store.get(key) !== code)
                    {
                        changed.push(...withReexport(name));
                        revision++;
                    }
                    session.store.set(key, code);
                    const derived = next(api, changed);
                    // An update may answer the snapshot it started from.
                    if (derived.snapshot !== snapshot)
                    {
                        replaced = owner === api ? snapshot : null;
                        snapshot = derived.snapshot;
                        owner = api;
                    }
                    program = derived.program.id;
                    rootsDirty = false;
                    rereadAll = false;
                    pendingChanged.clear();
                    return { result: resultOf(derived.program, name, session), base: derived.snapshot, id: derived.program.id };
                });
                // The module's diagnostics as if its text were another, from a snapshot over the check's, released at once.
                return read(result, (text) =>
                {
                    let temporary: Snapshot | null = null;
                    try
                    {
                        return send(() =>
                        {
                            temporary = base.update({ fileSystem: { kind: 'layer', files: { [name]: serve(session, text) } }, ensurePrograms: [id] });
                            return resultOf(programOf(temporary, id), name, session);
                        });
                    }
                    finally
                    {
                        release(temporary, owner);
                    }
                });
            }
            finally
            {
                release(replaced, owner);
            }
        },

        revision(): number
        {
            idle();
            return revision;
        },

        invalidate(tsPath: string): void
        {
            idle();
            for (const name of withReexport(normalizeSlashes(tsPath)))
            {
                pendingChanged.add(name);
            }
            revision++;
        },

        dispose(): void
        {
            idle();
            const held = snapshot;
            const heldOwner = owner;
            roots.clear();
            pendingChanged.clear();
            session.store.clear();
            projections.clear();
            session.standIns.clear();
            session.reserved.clear();
            session.ambiguous = false;
            snapshot = null;
            owner = undefined;
            program = undefined;
            rootsDirty = true;
            rereadAll = false;
            revision++;
            release(held, heldOwner);
        }
    };
}
