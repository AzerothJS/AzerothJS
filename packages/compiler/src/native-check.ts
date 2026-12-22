/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * The type-check backend, on the TypeScript 7 native compiler.
 *
 * One type-check server per thread, beside the parse server: its filesystem callbacks project `.azeroth` dependencies,
 * and a projection parses. A checker holds one program in a snapshot on that server; each check derives the next
 * snapshot from it, so unchanged files are reused server-side.
 *
 * How `.azeroth` files reach the checker without a module-resolution hook: the resolver, given
 * `import './child.azeroth'`, appends `.ts` and probes `child.azeroth.ts`, and the filesystem callbacks answer that probe
 * with the dependency's projection. An extensionless import (`./child` for `child.azeroth`) probes `child.ts`, which,
 * when no real file of that name exists, is answered with a re-export of `./child.azeroth`, so both spellings reach one
 * module. Everything else is the server's own filesystem, so node_modules and lib files resolve natively.
 *
 * @internal Compiler support; not part of the package's public API.
 */

import { existsSync } from 'node:fs';

import { API, ModuleKind, ModuleResolutionKind, ScriptTarget, flattenDiagnosticMessage, type Diagnostic, type Program, type RawCompilerOptions, type Snapshot, type SyntheticProjectId } from 'typescript7/sync';
import { serverFS } from 'typescript7/fs';
import { ScriptKind, SyntaxKind, isExportAssignment, isExportDeclaration, isNamedExports, isNamespaceExport, type ModuleExportName, type Statement } from 'typescript7/ast';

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

function normalizeSlashes(p: string): string
{
    return p.replace(/\\/g, '/');
}

/** Whether a path lies under a node_modules folder. */
export const inNodeModules = (path: string): boolean => /(^|\/)node_modules(\/|$)/.test(normalizeSlashes(path));

// The filesystem callbacks serve whichever session is checking: calls are synchronous and single-threaded, so a session
// installs itself, runs its request, and the store stays consistent for the whole call.
interface Session
{
    /** The text handed over for each checked file, by the server's name for it. */
    store: Map<string, string>;
    /** Reads dependency `.azeroth` sources for on-demand projection. */
    readAzeroth: ReadAzeroth;
    /** The caller reads its own files, so every folder outside node_modules may hold one. */
    claimFolders: boolean;
    /** Projections computed for this session, by the server's name for each `.ts` twin. */
    projections: Map<string, string | undefined>;
    /** The character served for each lone surrogate (JSON cannot carry one), one code unit each. */
    standIns: Map<number, string>;
    /** Stand-in candidates a served text holds itself, raw or escaped: never chosen. */
    reserved: Set<number>;
    /** A served text holds a character already chosen as a stand-in, so messages keep their stand-ins. */
    ambiguous: boolean;
    /** The first error a filesystem callback met, thrown by the check once the request returns. */
    failure?: { error: unknown };
}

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
function serve(session: Session, text: string): string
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
function unserve(session: Session, message: string): string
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

/** Projects the `.azeroth` source behind a probed `.ts` twin, caching per session. */
function projectionFor(session: Session, key: string, azerothPath: string): string | undefined
{
    if (session.projections.has(key))
    {
        return session.projections.get(key);
    }
    // A component whose markup does not compile projects to nothing, so its imports type as `any`: its own transform
    // reports the error. Anything else thrown here fails the check, naming the file, and nothing is cached.
    const source = session.readAzeroth(azerothPath);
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
                throw new Error(`AzerothJS could not project ${ azerothPath } for the type check: ${ error instanceof Error ? error.message : String(error) }`, { cause: error });
            }
        }
    }
    session.projections.set(key, code);
    return code;
}

/** A module's own text if it was handed over, else its projection. */
function twinText(session: Session, azerothPath: string): string | undefined
{
    const key = keyOf(`${ azerothPath }.ts`);
    return session.store.get(key) ?? projectionFor(session, key, azerothPath);
}

/** Whether a projection exports a default: `export default`, `export =`, or `default` named in an export clause. */
function hasDefaultExport(code: string): boolean
{
    const exportsDefault = (statement: Statement): boolean =>
    {
        if (isExportAssignment(statement))
        {
            return true;
        }
        if (isExportDeclaration(statement))
        {
            const clause = statement.exportClause;
            const named = (name: ModuleExportName): boolean => (name.kind === SyntaxKind.Identifier ? name.text : literalText(name)) === 'default';
            return clause !== undefined && (isNamespaceExport(clause) ? named(clause.name) : isNamedExports(clause) && clause.elements.some((element) => named(element.name)));
        }
        const modifiers = 'modifiers' in statement ? (statement.modifiers as readonly { kind: SyntaxKind }[] | undefined) : undefined;
        return modifiers?.some((modifier) => modifier.kind === SyntaxKind.DefaultKeyword) === true;
    };
    return parseSource(code, ScriptKind.TS).statements.some(exportsDefault);
}

/**
 * The active session's text for a virtual path, or undefined when the server's own filesystem answers. Two virtual
 * families: `<x>.azeroth.ts` (a projection twin, probed when the import names `.azeroth`) and `<x>.ts` where only
 * `<x>.azeroth` exists (an extensionless import, answered with a re-export of the twin; a real `<x>.ts` always wins).
 */
function virtualRead(session: Session, fileName: string): string | undefined
{
    const name = normalizeSlashes(fileName);
    const stored = session.store.get(keyOf(name));
    if (stored !== undefined)
    {
        return stored;
    }
    if (name.endsWith('.azeroth.ts'))
    {
        const azerothPath = name.slice(0, -'.ts'.length);
        // A `.d.azeroth.ts` probe looks for declarations of an arbitrary extension; no component is named that way.
        return azerothPath.endsWith('.d.azeroth') ? undefined : projectionFor(session, keyOf(name), azerothPath);
    }
    if (name.endsWith('.ts') && !name.endsWith('.d.ts') && !existsSync(fileName))
    {
        const twin = `${ name.slice(0, -'.ts'.length) }.azeroth`;
        const text = twinText(session, twin);
        if (text !== undefined)
        {
            const specifier = JSON.stringify(`./${ twin.slice(twin.lastIndexOf('/') + 1) }`);
            return `export * from ${ specifier };\n${ hasDefaultExport(text) ? `export { default } from ${ specifier };\n` : '' }`;
        }
    }
    return undefined;
}

/**
 * The key a session keeps a file's text under: the server's own name for the file. Where the file system ignores case,
 * the server takes every spelling of a path for one file and reads it under whichever it met first.
 */
function keyOf(name: string): string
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
            fileExists: (f) => guard(false, (session) => (virtualRead(session, f) !== undefined ? true : serverFS.useOS)),
            readFile: (f) => guard(undefined, (session) =>
            {
                const text = virtualRead(session, f);
                return text === undefined ? serverFS.useOS : serve(session, text);
            }),
            directoryExists: (d) => guard(false, (session) => (session.claimFolders && !inNodeModules(d) ? true : serverFS.useOS)),
            getAccessibleEntries: serverFS.useOS,
            realpath: serverFS.useOS,
            stat: serverFS.useOS,
            writeFile: serverFS.noop,
            removeFile: serverFS.noop
        }
    },
    api: undefined,
    startFailure: undefined
};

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
function programOf(snapshot: Snapshot, id: SyntheticProjectId): Program<SyntheticProjectId>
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
function release(snapshot: Snapshot | null, server: API | undefined): void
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
    const session: Session = { store: new Map(), readAzeroth, claimFolders, projections: new Map(), standIns: new Map(), reserved: new Set(), ambiguous: false };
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

    // Sends one request with the callbacks serving this session. An error a callback met is thrown once the request
    // returns: the server took the file for missing and keeps that answer, so the next check rereads everything.
    const ask = <T>(request: (api: API) => T): T =>
    {
        activeSession = session;
        let failure: { error: unknown } | undefined;
        let answer: T;
        try
        {
            answer = serverRequest(checkServer, request);
        }
        finally
        {
            // A failure recorded in a request the server then failed goes with that server's snapshot.
            failure = session.failure;
            delete session.failure;
            activeSession = null;
        }
        if (failure !== undefined)
        {
            rereadAll = true;
            throw failure.error;
        }
        return answer;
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
                const { result, base, id } = ask((api) =>
                {
                    const changed = [...pendingChanged];
                    for (const file of changed)
                    {
                        session.store.delete(keyOf(file));
                        session.projections.delete(keyOf(file));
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
                        return ask(() =>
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
            session.projections.clear();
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
