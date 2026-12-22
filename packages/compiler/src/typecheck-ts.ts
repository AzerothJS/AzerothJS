/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * The type-checking layer, over a real TypeScript program.
 *
 * A genuine TypeScript-backed checker. It lowers an `.azeroth` module to TypeScript through the SINGLE
 * shared projection ({@link generateVirtualCode} - the same one azeroth-tsc uses), checks it in a program on the
 * TypeScript 7 native compiler (native-check.ts), and uses its semantic diagnostics as the AUTHORITY on types. Diagnostics
 * are mapped back to `.azeroth` spans through the projection's {@link CodeMapping}. There is no second
 * lowering here: this module chooses WHICH of the real type errors to surface. Where TypeScript 7 reports a failure
 * without the code of the relation it failed in, typecheck-relations.ts restores that code.
 *
 * WHAT IT SURFACES:
 *   - COMPONENT PROPS: a wrong-typed `<Child a={x} />` is a real assignability error on `Child({ a: (x) })`,
 *     mapped to the attribute. Markup CHILDREN are an `any`-typed spread (`...__children`), so passing
 *     children to a component is never a false error.
 *   - MISSING required props: `<Card/>` projects to `Card({})`; the missing-prop error lands on the
 *     synthesized argument (generated scaffolding) and is anchored to the component tag.
 *   - EVENT HANDLERS on host elements: `onClick={...}` projects to `(...) satisfies AzerothHandler<'onClick'>`,
 *     so a non-function handler is a real `satisfies` failure (TS 1360).
 *
 *   - TEXT WRITTEN FOR AN ATTRIBUTE: a name in quotes, both props of a `bind:`, the key of a render callback. The
 *     projection records what each stands for, and an error over exactly that text is reported there.
 *
 * SOUNDNESS: only diagnostics that map to an ATTRIBUTE segment (a provided prop / handler value) or to text
 * that stands for one, a failure of the projection's own handler or ref contract (1360), or the missing-argument
 * scaffolding before a component TAG are surfaced; a diagnostic anywhere else (component body, an initializer, a
 * child render), an author's own `satisfies` there included, is dropped: `azeroth check` reports it. Combined with an
 * enforced-code allowlist ({@link ENFORCED_CODES}), the checker is designed never to report a false error. Known
 * false errors remain: a createRef box of a supertype, a Dynamic whose component is of a type parameter or chosen from
 * two of which one takes more values for the same prop, types a project declares globally, which the check does not see,
 * and, on Windows, two files whose names differ only in case, in a folder set to be case-sensitive, read as one file.
 *
 * KNOWN FALSE NEGATIVE - children are NOT checked against a component's declared `children` type.
 * Markup children reach a component through the `any`-typed `...__children` spread (project.ts,
 * childrenSpread), so `<Card><p/></Card>` type-checks even when Card declares `children` as a render
 * callback, a string, or nothing at all. This is a DELIBERATE trade, not an oversight: a real typed
 * children value would have to model every runtime child shape (a node, text, an array, a thunk, a
 * guarded hole) exactly, and any mismatch in that model would report a false error, which the checker
 * is designed never to do. Render-CALLBACK children (`<For>`'s row function and friends) ARE
 * typed - they pass as the real `children:` prop and their parameters infer from the component's
 * signature. Pinned by "children are an accepted false negative" in typecheck-ts.spec.ts; revisiting
 * the trade means deleting that test knowingly.
 *
 * Cross-file: an import of another `.azeroth` file resolves, through the real module resolver, to
 * that file's projection, so component prop types cross file boundaries.
 */

import { readFileSync } from 'node:fs';
import { isAbsolute, posix } from 'node:path';

import type { CodeMapping, StandIn } from './mapping.ts';
import type { AzerothDiagnostic } from './diagnostics.ts';

import { parseModule } from './parser.ts';
import { failedContract, generateVirtualCode, isUndeclaredName, UNCHECKED_KEY, UNCHECKED_KEY_DECL } from './project.ts';
import { createNativeIncrementalBackend, inNodeModules, type NativeCheckResult, type RawDiagnostic } from './native-check.ts';
import { relate } from './typecheck-relations.ts';

/** Optional inputs that enable cross-file resolution. */
export interface TypeCheckOptions
{
    /** Path of the `.azeroth` module being checked; relative imports resolve against its directory. */
    fileName?: string;
    /**
     * Reads a dependency `.azeroth` file (for tests / virtual filesystems). Default: the file on disk. Asked for `.azeroth`
     * files outside node_modules, and every folder outside node_modules is taken to exist; it returns undefined for a
     * file it does not have, and an error it throws is thrown by the check. It must not use a type checker, the one it
     * serves or another: that call throws.
     */
    readFile?: (path: string) => string | undefined;
}

/** A diagnostic class this checker surfaces, used as the public code. */
type CheckCode = 'azeroth/handler-type' | 'azeroth/ref-type' | 'azeroth/prop-type' | 'azeroth/prop-missing' | 'azeroth/syntax';

/** Human-readable prefix for each diagnostic class. */
const MESSAGE_PREFIX: Record<CheckCode, string> =
{
    'azeroth/handler-type': 'Event handler must be a function',
    'azeroth/ref-type': 'Element ref must be a callback or a createRef box',
    'azeroth/prop-type': 'Component prop type mismatch',
    'azeroth/prop-missing': 'Component is missing a required prop',
    'azeroth/syntax': 'Syntax error'
};

/**
 * The TypeScript diagnostic codes we ENFORCE - genuine type-safety failures only:
 *   1360 Type X does not satisfy the expected type   (a bad host handler or ref value, or an author's own in a prop)
 *   2322 Type X is not assignable to type Y           (wrong-typed prop / on* component prop)
 *   2345 Argument of type X not assignable to param   (missing/!assignable component props)
 *   2353 Object literal may only specify known props  (a typo'd / unknown component prop)
 *   2561 2353 with a "Did you mean" correction        (a misspelled prop name)
 *   2719 2322 where both types print alike            (two inferred types that differ past where their print is cut)
 *   2739 Type X is missing properties from type Y     (missing component props, member-level report)
 *   2741 Property P is missing in type X              (one missing component prop, member-level report)
 *   2769 No overload matches this call                (overloaded handler/prop signatures)
 *   2820 2322 with a "Did you mean" correction        (a misspelled literal value)
 * 2739/2741 are the codes TypeScript gives a missing member where no relation of its own is reported, as at an
 * attribute's value; at a call's argument they are 2345's reason, which relationAt restores. azeroth-tsc's
 * COMPONENT_PROP_CODES enforces all three, so the gate must too. TypeScript answers 2561 and 2820 where its
 * suggestion heuristic, which differs between versions, offers a correction; each is reported at its twin's node.
 * 2740 (2739 with six or more members) and 4104 (a readonly array) stay dropped: the check does not see a project's
 * own declarations, so a custom element declared globally reads as HTMLElement here, and the built-ins take only
 * mutable arrays. Everything else (e.g. "cannot find name" projection-gap noise, "property does not exist") is
 * dropped: the checker is designed never to report a false error, at the cost of some false negatives.
 */
const ENFORCED_CODES: ReadonlySet<number> = new Set([1360, 2322, 2345, 2353, 2561, 2719, 2739, 2741, 2769, 2820]);

function normalizeSlashes(p: string): string
{
    return p.replace(/\\/g, '/');
}

/**
 * The name the type-check server knows a module by: rooted, normalized, with forward slashes. A relative name, or a
 * Rollup virtual id (`\0...`), resolves against the working directory, as TypeScript resolved a relative root file.
 */
function serverPath(fileName: string): string
{
    const name = localName(fileName);
    // A name that is not absolute is joined to the working directory, a Windows one like `v:x` included, which Windows
    // would read against another drive.
    return posix.normalize(isAbsolute(name) ? normalizeSlashes(name) : posix.join(normalizeSlashes(process.cwd()), normalizeSlashes(name)));
}

/** A Windows device-namespace name of a local file (`\\?\C:\x`, `\\.\C:\x`) as the plain path it stands for. */
function localName(fileName: string): string
{
    return process.platform === 'win32' ? fileName.replace(/^[\\/]{2}[?.][\\/](?=[A-Za-z]:)/, '') : fileName;
}

/**
 * Why a file cannot reach the type-check server under its name, or null when it can. A module to check or prime must
 * also not be named like a declaration file.
 */
function unservable(fileName: string, asModule: boolean): string | null
{
    if (!fileName.isWellFormed())
    {
        return 'its name holds a lone surrogate';
    }
    // TypeScript takes a file whose name holds `.d.` for a declaration file and checks nothing in it. The check does not
    // serve `<x>.d.azeroth.ts`, the name TypeScript looks for first when it resolves `./<x>.azeroth`, so an import of a
    // module named so types as any.
    if (asModule && posix.basename(serverPath(fileName)).includes('.d.'))
    {
        return 'TypeScript reads a name holding ".d." as a declaration file and checks nothing in it; rename the file';
    }
    // TypeScript 7.1 never reads a file under a UNC root (\\server\share), and a device's name (\\.\pipe\x) is no file.
    const name = localName(fileName);
    if (process.platform !== 'win32' || !/^[\\/]{2}[^\\/]/.test(name))
    {
        return null;
    }
    return /^[\\/]{2}[?.][\\/](?!unc[\\/])/i.test(name) ? 'it names a device, not a file on a drive' : 'it is on a network share; map the share to a drive letter';
}

/**
 * A dependency's text on disk, decoded as TypeScript reads a file: UTF-16 by its byte-order mark, else UTF-8.
 * Undefined when it is missing or not a file.
 */
function readDisk(path: string): string | undefined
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
    return bytes.toString('utf8');
}

/**
 * typeCheckModuleTS
 *
 * Returns every type error the real TypeChecker finds in a component-prop or handler position, mapped
 * back to `.azeroth` source spans. With `options.fileName`, relative imports of other `.azeroth` files are
 * resolved and checked.
 *
 * @param source - The `.azeroth` module source.
 * @param options - Optional file path + dependency reader enabling cross-file resolution.
 * @returns Type-level diagnostics (severity 'error'), located in the original source.
 * @throws when the TypeScript server fails, when the name of a module holding a component cannot reach it (a lone surrogate, a network share, a device, a name TypeScript reads as a declaration file), when `options.readFile` throws, when an imported `.azeroth` file cannot be projected for a reason other than its markup, and when it is called from inside a `readFile` of a check that is running
 */
export function typeCheckModuleTS(source: string, options: TypeCheckOptions = {}): AzerothDiagnostic[]
{
    const checker = createIncrementalChecker(options);
    try
    {
        return checker.check(options.fileName ?? '/virtual/__main__.azeroth', source);
    }
    finally
    {
        checker.dispose();
    }
}

/**
 * Maps a projected module's raw TypeScript semantic diagnostics back to located `.azeroth` diagnostics: keeps only the
 * ENFORCED codes and anchors each one (a handler `satisfies` failure [1360] -> the handler value; a wrong-typed provided
 * prop -> its attribute; a missing-prop error on generated scaffolding -> the component tag). `asIf` checks the module
 * again under another text.
 */
function mapDiagnostics(result: NativeCheckResult, code: string, mapping: CodeMapping, asIf: (text: string) => NativeCheckResult): AzerothDiagnostic[]
{
    const out: AzerothDiagnostic[] = [];
    const standInOf = ({ start, length }: RawDiagnostic): StandIn | null => mapping.standInAt(start, start + length);
    // TypeScript stops at the first name a component does not declare, which would hide a missing or a misspelled prop
    // behind a name the language allows. The module is checked again without those, once for each a tag has.
    const undeclared = result.semantic.filter((diagnostic) => isUndeclaredName(standInOf(diagnostic), diagnostic.code, diagnostic.messageText));
    if (undeclared.length > 0)
    {
        const text = undeclared.reduce((all, { start, length }) =>
        {
            const key = UNCHECKED_KEY.padEnd(length);
            return `${ all.slice(0, start) }${ key }${ all.slice(start + key.length) }`;
        }, code);
        const checked = text.endsWith(UNCHECKED_KEY_DECL) ? text : text + UNCHECKED_KEY_DECL;
        return mapDiagnostics(asIf(checked), checked, mapping, asIf);
    }
    // Only an attribute and generated scaffolding hold anything to report.
    const semantic = result.semantic.filter(({ start }) => (mapping.segmentAt(start)?.kind ?? 'attribute') === 'attribute');
    for (const { diagnostic, code: related } of relate({ ...result, semantic }, code, ENFORCED_CODES, asIf))
    {
        const start = diagnostic.start;
        const end = start + diagnostic.length;
        const standIn = standInOf(diagnostic);
        // An assertion (2352) that covers a stand-in is the projection's own, of what a callback gives a `bind:`.
        if (!ENFORCED_CODES.has(related) && !(standIn !== null && related === 2352))
        {
            continue;
        }
        const detail = diagnostic.messageText;
        if (standIn !== null)
        {
            // A name the projection wrote in its own words, or a value it wrapped. Only those of an attribute are covered.
            if (standIn.kind === 'attribute' || standIn.kind === 'name')
            {
                out.push(make('azeroth/prop-type', detail, standIn.sourceStart, standIn.sourceEnd));
            }
            continue;
        }
        const seg = mapping.segmentAt(start);

        // A `satisfies` failure (1360) of one of the projection's two contracts - the event handler or the element ref -
        // is reported at the `satisfies` keyword, generated scaffolding, so anchor it to the value, the attribute segment
        // immediately before. An author's own is judged by its place, like any other code.
        const contract = related === 1360 ? failedContract(detail) : null;
        if (contract !== null)
        {
            const valueSeg = seg ?? mapping.nearestSegmentBefore(start);
            if (valueSeg !== null)
            {
                const kind = contract === 'ref' ? 'azeroth/ref-type' : 'azeroth/handler-type';
                out.push(make(kind, detail, valueSeg.sourceStart, valueSeg.sourceEnd));
            }
            continue;
        }

        if (seg !== null)
        {
            // A wrong-typed PROVIDED prop (or handler) value -> the attribute it was written on.
            const range = mapping.toOriginalRange(start, end) ?? { start: seg.sourceStart, end: seg.sourceEnd };
            out.push(make('azeroth/prop-type', detail, range.start, range.end));
            continue;
        }

        // Generated scaffolding (e.g. the synthesized `({ ... })` of a component call missing a required
        // prop): anchor to the component tag that precedes it, widened to include the opening `<`.
        const anchor = mapping.nearestSegmentBefore(start);
        if (anchor !== null && anchor.kind === 'tag')
        {
            out.push(make('azeroth/prop-missing', detail, anchor.sourceStart - 1, anchor.sourceEnd));
        }
    }

    return out;
}

/**
 * Maps the projection's SYNTACTIC diagnostics back to source. A syntax error in the user's code (an
 * unterminated string/template/comment, a stray token, a malformed expression) makes the projected
 * TypeScript fail to parse; without this the build gate - which only consulted semantic diagnostics -
 * passed silently and emitted broken JS. Unlike semantic diagnostics these are NOT code-filtered (a
 * parse error is unconditionally fatal) and need no prop/handler anchoring: the failing token maps
 * straight back through the verbatim segment it sits in. Diagnostics that land purely in generated
 * scaffolding (no source mapping and no preceding source segment) are dropped - they reflect an
 * internal projection issue, not the user's code.
 */
function mapSyntacticDiagnostics(diagnostics: readonly RawDiagnostic[], mapping: CodeMapping): AzerothDiagnostic[]
{
    const out: AzerothDiagnostic[] = [];
    for (const diagnostic of diagnostics)
    {
        const start = diagnostic.start;
        const end = start + diagnostic.length;
        const detail = diagnostic.messageText;

        const range = mapping.toOriginalRange(start, end);
        if (range !== null)
        {
            out.push(make('azeroth/syntax', detail, range.start, range.end));
            continue;
        }

        // The exact span didn't map (it straddles a boundary or sits in scaffolding); anchor to the
        // nearest preceding source segment so the error still lands near its cause rather than nowhere.
        const anchor = mapping.nearestSegmentBefore(start);
        if (anchor !== null)
        {
            out.push(make('azeroth/syntax', detail, anchor.sourceStart, anchor.sourceEnd));
        }
    }
    return out;
}

/**
 * An INCREMENTAL `.azeroth` type-checker backed by one program on the TypeScript 7 type-check server. Checking a
 * project of N files costs ~one program build + N cheap incremental checks instead of N full program builds. The Vite
 * plugin holds one per build cycle in a build and one per dev server in dev, and calls
 * {@link AzerothTypeChecker.check} per file. Diagnostics are identical to {@link typeCheckModuleTS}, which is one check
 * on a checker of its own.
 */
export interface AzerothTypeChecker
{
    /**
     * Registers files as roots WITHOUT checking them, so the first {@link check} builds ONE program over
     * the whole set (lib + every file bound once) rather than growing the root set check-by-check (which
     * forces an incremental rebuild each time). Call with all the project's `.azeroth` files up front.
     */
    prime(fileNames: readonly string[]): void;

    /** Type-checks one `.azeroth` module from its current `source`, returning located `.azeroth` diagnostics. */
    check(fileName: string, source: string): AzerothDiagnostic[];

    /**
     * Marks one file as changed on disk, so the next {@link check} re-reads it instead of reusing
     * the program's cached copy: the path's live copy is dropped and the file is projected from
     * disk until it is checked again. Wire this to the dev server's file watcher: without it, a
     * dependency edited mid-session stays PINNED at its first snapshot for the checker's lifetime,
     * and every later check resolves imports against the stale copy.
     */
    invalidate(fileName: string): void;

    /**
     * Releases what the checker holds in the type-check server and forgets every file it was given: a later
     * {@link check} starts over. The Vite plugin calls it at the end of each build cycle and when the dev server closes.
     */
    dispose(): void;
}

/**
 * Builds an {@link AzerothTypeChecker}. Use this (over calling {@link typeCheckModuleTS} per file) to check several
 * files in a build: `prime()` the file set once, then `check()` each, so the lib and program are bound a single time,
 * and `dispose()` it when the build is done.
 *
 * @param options - Cross-file resolution options (see {@link TypeCheckOptions}).
 * @returns A reusable incremental checker.
 */
export function createIncrementalChecker(options: TypeCheckOptions = {}): AzerothTypeChecker
{
    const { readFile } = options;
    // A caller's reader serves its own files; a package's `.azeroth` file is read from disk.
    const backend = readFile === undefined
        ? createNativeIncrementalBackend(readDisk, false)
        : createNativeIncrementalBackend((path) => (inNodeModules(path) ? readDisk(path) : readFile(path)), true);
    // The last answer for each module, by the name the server checks, kept while nothing a check reads has changed: a
    // second environment of a dev server transforms the same text. Each caller gets findings of its own.
    const answers = new Map<string, { source: string; revision: number; findings: AzerothDiagnostic[] }>();
    const copies = (findings: readonly AzerothDiagnostic[]): AzerothDiagnostic[] => findings.map((finding) => ({ ...finding }));
    // A name the server cannot take is left out of the roots, and its module is refused when it is checked.
    return {
        prime(fileNames: readonly string[]): void
        {
            backend.prime(fileNames.filter((fileName) => unservable(fileName, true) === null).map((fileName) => `${ serverPath(fileName) }.ts`));
        },

        check(fileName: string, source: string): AzerothDiagnostic[]
        {
            // Refused inside a readFile of a running check, as every call is.
            const revision = backend.revision();
            const refused = unservable(fileName, true);
            // A relative name is the file it names in this check's working directory.
            const name = serverPath(fileName);
            const known = refused === null ? answers.get(name) : undefined;
            if (known !== undefined && known.source === source && known.revision === revision)
            {
                return copies(known.findings);
            }
            const module = parseModule(source);
            if (!module.items.some((i) => i.kind === 'component'))
            {
                return [];
            }
            if (refused !== null)
            {
                throw new Error(`AzerothJS cannot type-check ${ JSON.stringify(fileName) }: ${ refused }`);
            }
            const { code, mapping } = generateVirtualCode(source);
            const findings = backend.check(`${ name }.ts`, code, (result, asIf) => [
                ...mapSyntacticDiagnostics(result.syntactic, mapping),
                ...mapDiagnostics(result, code, mapping, asIf)
            ]);
            answers.set(name, { source, revision: backend.revision(), findings: copies(findings) });
            return findings;
        },

        invalidate(fileName: string): void
        {
            // Refused inside a readFile of a running check, as every call is. Any file the server reads may change, a
            // declaration file of the project's own included.
            backend.revision();
            if (unservable(fileName, false) !== null)
            {
                return;
            }
            const name = serverPath(fileName);
            // A changed `.azeroth` dependency lives in the program as its `.ts` twin; plain
            // `.ts`/`.tsx` files are themselves the program's files.
            backend.invalidate(name.endsWith('.azeroth') ? `${ name }.ts` : name);
        },

        dispose(): void
        {
            answers.clear();
            backend.dispose();
        }
    };
}

/** Builds a diagnostic with the class's human-readable prefix. */
function make(code: CheckCode, detail: string, start: number, end: number): AzerothDiagnostic
{
    return { code, severity: 'error', message: `${ MESSAGE_PREFIX[code] }: ${ detail }`, start, end };
}
