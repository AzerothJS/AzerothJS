/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// What is wrong in one component, from three sources:
//   1. The compiler's own parser - a CompileError (mismatched/closing tag,
//      missing attribute value, ...) is reported at its exact offset.
//   2. The compiler's lint rules over parsed regions - warnings for the
//      mistakes the type system can't see (onClick={save()}, duplicate
//      attributes, lowercase event names) - and its semantic rules.
//   3. What TypeScript says of the virtual module, mapped back to original
//      ranges. What lands purely in generated scaffolding is dropped (there is
//      no original code to flag), EXCEPT an error over exactly a piece that
//      stands for the author's text (CodeMapping.standInAt), a syntax error,
//      and the two the projection deliberately checks there: a non-function
//      event handler (1360, on the `satisfies` keyword) and a component-tag
//      props mismatch (on the synthesized call args) - both anchored back to
//      the markup.

import { createMarkupSearch } from '../scanner.ts';
import { CompileError, parseMarkup } from '../markup-parser.ts';
import { lintMarkup } from '../lint.ts';
import { diagnoseModule } from '../diagnostics.ts';
import { asWritten, failedContract, generateVirtualCode, type VirtualCode } from '../project.ts';
import { projectionFailure } from '../native-check.ts';
import { rethrowParseServerError } from '../ts-parser.ts';
import type { Span } from '../types.ts';
import { DiagnosticSeverity, type Diagnostic, type Said } from './types.ts';
import { LineIndex } from './text.ts';

/** A component's text and its projection. It never changes, so one whose text is the same is kept from pass to pass. */
export interface Component extends VirtualCode
{
    source: string;
    /** The mistake in nested markup that kept the source from being projected; the module is then the source itself. */
    mistake: CompileError | null;
    lineIndex: LineIndex;
}

/** Projects a component's text. Markup nested in an expression is parsed only here, and its mistake must not end the check. */
export function readComponent(file: string, source: string): Component
{
    const lineIndex = new LineIndex(source);
    try
    {
        return { ...generateVirtualCode(source), source, mistake: null, lineIndex };
    }
    catch (error)
    {
        rethrowParseServerError(error);
        if (!(error instanceof CompileError))
        {
            throw projectionFailure(file, error);
        }
        return { ...asWritten(source), source, mistake: error, lineIndex };
    }
}

/** What the compiler itself finds in a component: mistakes in its markup, and everything else. */
interface OwnFindings
{
    mistakes: readonly Diagnostic[];
    others: readonly Diagnostic[];
    /** The markup that a mistake among the others makes TypeScript misread. */
    unreadable: readonly Span[];
}

const ownFindings = new WeakMap<Component, OwnFindings>();

/** Everything wrong in a component, given what TypeScript says of its projection. */
export function componentDiagnostics(component: Component, said: readonly Said[]): Diagnostic[]
{
    let own = ownFindings.get(component);
    if (own === undefined)
    {
        const { errors, warnings } = markupDiagnostics(component);
        if (errors.length === 0 && component.mistake !== null)
        {
            errors.push(markupError(component, component.mistake));
        }
        const { found, unreadable } = errors.length > 0 ? { found: [], unreadable: [] } : semanticDiagnostics(component);
        own = { mistakes: errors, others: errors.length > 0 ? [] : [...warnings, ...found], unreadable };
        ownFindings.set(component, own);
    }
    // A hard markup parse error means the virtual module is incomplete; what TypeScript
    // says of it would be noise, so report only the markup error. Lint
    // warnings are NOT errors and must never suppress type checking.
    if (own.mistakes.length > 0)
    {
        return [...own.mistakes];
    }
    // What TypeScript says of markup it misreads names the mistake again, and in a module that does not parse all it says may.
    const readable = own.unreadable.length > 0 && said.some(({ syntax }) => syntax) ? [] : said;
    return [...own.others, ...placed(component, readable, own.unreadable)];
}

/**
 * The compiler's own semantic rules (diagnoseModule) - the SAME findings, codes, and spans
 * the build gate enforces, so the checker can never bless a program `generateModule` rejects
 * (duplicate attrs/props, reserved on* names, content-property/children, setup handlers, ...),
 * and the markup that a mistake among them makes TypeScript misread.
 */
function semanticDiagnostics(component: Component): { found: Diagnostic[]; unreadable: Span[] }
{
    const { source, lineIndex } = component;
    let findings: ReturnType<typeof diagnoseModule>;
    try
    {
        findings = diagnoseModule(source);
    }
    catch (error)
    {
        rethrowParseServerError(error);
        // A mid-edit source that trips the analyzer must not take the whole diagnostics
        // pass down with it; the parse/type layers still report their own findings. Markup
        // in the options of a state is read by no other layer.
        return { found: error instanceof CompileError ? [markupError(component, error)] : [], unreadable: [] };
    }
    const found = findings.map((finding) => ({
        range: lineIndex.rangeAt(finding.start, Math.min(finding.end, source.length)),
        severity: finding.severity === 'error' ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning,
        message: finding.message,
        code: finding.code
    }));
    return { found, unreadable: findings.flatMap(({ unreadable }) => unreadable ?? []) };
}

/** A mistake the markup parser found, at its offset. */
function markupError({ source, lineIndex }: Component, mistake: CompileError): Diagnostic
{
    const at = Math.min(mistake.offset, source.length);
    return {
        range: lineIndex.rangeAt(at, Math.min(at + 1, source.length)),
        severity: DiagnosticSeverity.Error,
        message: mistake.message
    };
}

/**
 * Walks the markup regions once: an unparseable region becomes a
 * CompileError diagnostic (and stops the walk - everything after it is
 * unreliable); each parsed region is linted for warnings.
 */
function markupDiagnostics(component: Component): { errors: Diagnostic[]; warnings: Diagnostic[] }
{
    const { source, lineIndex } = component;
    const errors: Diagnostic[] = [];
    const warnings: Diagnostic[] = [];
    const nextMarkup = createMarkupSearch(source, 0, source.length);
    let i = 0;
    for (;;)
    {
        const start = nextMarkup(i);
        if (start === -1)
        {
            break;
        }
        try
        {
            const { node, end } = parseMarkup(source, start);
            // Passing the source enables the style rules that need raw text (interpolation-spacing
            // inspects the bytes between an expression's braces, which the AST does not carry).
            for (const finding of lintMarkup(node, source))
            {
                warnings.push({
                    range: lineIndex.rangeAt(finding.start, Math.min(finding.end, source.length)),
                    severity: DiagnosticSeverity.Warning,
                    message: finding.message,
                    code: finding.code
                });
            }
            i = end;
        }
        catch (err)
        {
            rethrowParseServerError(err);
            if (err instanceof CompileError)
            {
                errors.push(markupError(component, err));
            }
            break;
        }
    }
    return { errors, warnings };
}

/** What TypeScript says of a component's projection, where the author wrote it, apart from what it says of `unreadable` markup. */
export function placed({ mapping, lineIndex, source }: Component, said: readonly Said[], unreadable: readonly Span[] = []): Diagnostic[]
{
    const out: Diagnostic[] = [];
    for (const { start, length, severity, message, code, syntax } of said)
    {
        const report = (from: number, to: number, text = message): void =>
        {
            if (!unreadable.some((markup) => markup.start <= from && to <= markup.end))
            {
                out.push({ range: lineIndex.rangeAt(from, Math.min(to, source.length)), severity, message: text, code });
            }
        };
        // A `satisfies` failure (TS 1360) of one of the projection's two contracts - the event
        // handler or the element ref - is reported on the generated `satisfies` keyword, which is
        // scaffolding; anchor it to the value segment and present it under the same label the
        // build's type check uses. An author's own is reported like any other error.
        const contract = code === 1360 ? failedContract(message) : null;
        if (contract !== null)
        {
            const value = mapping.segmentAt(start) ?? mapping.nearestSegmentBefore(start);
            if (value !== null)
            {
                report(value.sourceStart, value.sourceEnd, `${ contract === 'ref' ? 'Element ref must be a callback or a createRef box' : 'Event handler must be a function' }: ${ message }`);
            }
            continue;
        }
        const standIn = mapping.standInAt(start, start + length);
        const mapped = standIn === null ? mapping.toOriginalRange(start, start + length) : { start: standIn.sourceStart, end: standIn.sourceEnd };
        const holding = mapped === null ? mapping.segmentAt(start) : null;
        const before = mapping.nearestSegmentBefore(start);
        if (mapped !== null)
        {
            report(mapped.start, mapped.end);
        }
        else if (holding !== null)
        {
            // A range that starts in the author's text and runs into generated text, as over an expression
            // that holds markup or a reactive block: report the author's text it starts in.
            report(holding.sourceStart + (start - holding.generatedStart), holding.sourceEnd);
        }
        else if (syntax)
        {
            // What the author left open is missed where the module ends or goes on in generated text.
            report(before?.sourceEnd ?? 0, before?.sourceEnd ?? 0);
        }
        else if (before !== null && (ARGUMENT_CODES.has(code) || (before.kind === 'tag' && TAG_CODES.has(code))))
        {
            // A component-tag props mismatch (a missing required prop, or a
            // wrong props shape) is reported by TypeScript on the generated
            // `({ ... })` argument, which is unmapped scaffolding. Rather than
            // drop it, anchor it to the component tag that precedes the call so
            // `<Modal/>` missing a required prop surfaces on the markup. Scoped
            // to these codes so ordinary scaffolding noise is still dropped.
            report(before.sourceStart, before.sourceStart + 1);
        }
    }
    return out;
}

/**
 * TypeScript error codes for a call argument not matching the callee's
 * parameter type, which a component tag's props raise on the lowered
 * `Comp({ ... })` call and a wrong child on its parent's: a wrong shape (2345)
 * and missing members (2739, 2740, 2741). Anchored to the author's text before
 * it when they land in generated scaffolding.
 */
const ARGUMENT_CODES = new Set<number>([2345, 2739, 2740, 2741]);

/**
 * The other codes of a props mismatch, which are anchored to a tag only: an
 * undefined prop under exactOptionalPropertyTypes (2379), a spread with nothing
 * in common with the props (2559), and a component whose overloads all refuse
 * them (2769).
 */
const TAG_CODES = new Set<number>([2379, 2559, 2769]);
