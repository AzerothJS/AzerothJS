/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Diagnostics from three sources:
//   1. The compiler's own parser - a CompileError (mismatched/closing tag,
//      missing attribute value, ...) is reported at its exact offset.
//   2. The compiler's lint rules over parsed regions - warnings for the
//      mistakes the type system can't see (onClick={save()}, duplicate
//      attributes, lowercase event names).
//   3. TypeScript's syntactic + semantic diagnostics over the virtual module,
//      mapped back to original ranges. Diagnostics that land purely in
//      generated scaffolding are dropped (there is no original code to flag),
//      EXCEPT an error over exactly a piece that stands for the author's text
//      (CodeMapping.standInAt), and the two the projection deliberately checks
//      there: a non-function event handler (1360, on the `satisfies` keyword)
//      and a component-tag props mismatch (on the synthesized call args) - both
//      anchored back to the markup.

import ts from 'typescript';
import { createMarkupSearch } from '../scanner.ts';
import { CompileError, parseMarkup } from '../markup-parser.ts';
import { lintMarkup } from '../lint.ts';
import { diagnoseModule } from '../diagnostics.ts';
import { failedContract, isUndeclaredName } from '../project.ts';
import { DiagnosticSeverity, type Diagnostic, type DiagnosticSeverityValue } from './types.ts';
import type { AzerothProject, DocumentModule } from './ts-project.ts';
import type { LineIndex } from './text.ts';
import { rethrowParseServerError } from '../ts-parser.ts';

/** Everything the diagnostics pipeline needs about one document. */
export interface DocumentContext
{
    project: AzerothProject;
    /** Synthetic virtual TS file name TypeScript knows the document by. */
    virtualFile: string;
    /** Original source text. */
    source: string;
    /** Compiled virtual module and its offset mapping. */
    virtual: DocumentModule;
    /** Line index over the original source. */
    lineIndex: LineIndex;
}

/** All diagnostics for the document. */
export function getDiagnostics(ctx: DocumentContext): Diagnostic[]
{
    const { errors, warnings } = markupDiagnostics(ctx);
    if (errors.length === 0 && ctx.virtual.mistake !== null)
    {
        errors.push(markupError(ctx, ctx.virtual.mistake));
    }
    // A hard markup parse error means the virtual module is incomplete; TS
    // diagnostics would be noise, so report only the markup error. Lint
    // warnings are NOT errors and must never suppress type checking.
    if (errors.length > 0)
    {
        return errors;
    }
    return [...warnings, ...semanticDiagnostics(ctx), ...typeScriptDiagnostics(ctx)];
}

/**
 * The compiler's own semantic rules (diagnoseModule) - the SAME findings, codes, and spans
 * the build gate enforces, so the checker can never bless a program `generateModule` rejects
 * (duplicate attrs/props, reserved on* names, content-property/children, setup handlers, ...).
 */
function semanticDiagnostics(ctx: DocumentContext): Diagnostic[]
{
    let findings: ReturnType<typeof diagnoseModule>;
    try
    {
        findings = diagnoseModule(ctx.source);
    }
    catch (error)
    {
        rethrowParseServerError(error);
        // A mid-edit source that trips the analyzer must not take the whole diagnostics
        // pass down with it; the parse/type layers still report their own findings. Markup
        // in the options of a state is read by no other layer.
        return error instanceof CompileError ? [markupError(ctx, error)] : [];
    }
    return findings.map((finding) => ({
        range: ctx.lineIndex.rangeAt(finding.start, Math.min(finding.end, ctx.source.length)),
        severity: finding.severity === 'error' ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning,
        message: finding.message,
        code: finding.code
    }));
}

/** A mistake the markup parser found, at its offset. */
function markupError(ctx: DocumentContext, mistake: CompileError): Diagnostic
{
    const at = Math.min(mistake.offset, ctx.source.length);
    return {
        range: ctx.lineIndex.rangeAt(at, Math.min(at + 1, ctx.source.length)),
        severity: DiagnosticSeverity.Error,
        message: mistake.message
    };
}

/**
 * Walks the markup regions once: an unparseable region becomes a
 * CompileError diagnostic (and stops the walk - everything after it is
 * unreliable); each parsed region is linted for warnings.
 */
function markupDiagnostics(ctx: DocumentContext): { errors: Diagnostic[]; warnings: Diagnostic[] }
{
    const errors: Diagnostic[] = [];
    const warnings: Diagnostic[] = [];
    const nextMarkup = createMarkupSearch(ctx.source, 0, ctx.source.length);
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
            const { node, end } = parseMarkup(ctx.source, start);
            // Passing the source enables the style rules that need raw text (interpolation-spacing
            // inspects the bytes between an expression's braces, which the AST does not carry).
            for (const finding of lintMarkup(node, ctx.source))
            {
                warnings.push({
                    range: ctx.lineIndex.rangeAt(finding.start, Math.min(finding.end, ctx.source.length)),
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
                errors.push(markupError(ctx, err));
            }
            break;
        }
    }
    return { errors, warnings };
}

/** TypeScript syntactic + semantic diagnostics, mapped to original ranges. */
function typeScriptDiagnostics(ctx: DocumentContext): Diagnostic[]
{
    // One raw-diagnostics primitive serves both engines (classic service or native compiler);
    // everything below is engine-agnostic mapping.
    const raw = ctx.project.rawTsDiagnostics(ctx.virtualFile);

    const out: Diagnostic[] = [];
    for (const diag of raw)
    {
        if (diag.start === undefined || diag.length === undefined)
        {
            continue;
        }
        // A `satisfies` failure (TS 1360) of one of the projection's two contracts - the event
        // handler or the element ref - is reported on the generated `satisfies` keyword, which is
        // scaffolding; anchor it to the value segment and present it under the same label the
        // build's type check uses. An author's own is reported like any other error.
        const contract = diag.code === 1360 ? failedContract(ts.flattenDiagnosticMessageText(diag.messageText, '\n')) : null;
        if (contract !== null)
        {
            const handler = ctx.virtual.mapping.segmentAt(diag.start)
                ?? ctx.virtual.mapping.nearestSegmentBefore(diag.start);
            if (handler !== null)
            {
                out.push({
                    range: ctx.lineIndex.rangeAt(handler.sourceStart, handler.sourceEnd),
                    severity: categoryToSeverity(diag.category),
                    message: (contract === 'ref'
                        ? 'Element ref must be a callback or a createRef box: '
                        : 'Event handler must be a function: ') + ts.flattenDiagnosticMessageText(diag.messageText, '\n'),
                    code: diag.code
                });
            }
            continue;
        }
        const standIn = ctx.virtual.mapping.standInAt(diag.start, diag.start + diag.length);
        if (isUndeclaredName(standIn, diag.code, ts.flattenDiagnosticMessageText(diag.messageText, '\n')))
        {
            continue;
        }
        let mapped = standIn === null ? ctx.virtual.mapping.toOriginalRange(diag.start, diag.start + diag.length)
            : { start: standIn.sourceStart, end: standIn.sourceEnd };
        const holding = mapped === null ? ctx.virtual.mapping.segmentAt(diag.start) : null;
        if (holding !== null)
        {
            // A range that starts in the author's text and runs into generated text, as over an expression
            // that holds markup or a reactive block: report the author's text it starts in.
            mapped = { start: holding.sourceStart + (diag.start - holding.generatedStart), end: holding.sourceEnd };
        }
        if (mapped === null)
        {
            // A component-tag props mismatch (a missing required prop, or a
            // wrong props shape) is reported by TypeScript on the generated
            // `({ ... })` argument, which is unmapped scaffolding. Rather than
            // drop it, anchor it to the component tag that precedes the call so
            // `<Modal/>` missing a required prop surfaces on the markup. Scoped
            // to these codes so ordinary scaffolding noise is still dropped.
            if (COMPONENT_PROP_CODES.has(diag.code))
            {
                const anchor = ctx.virtual.mapping.nearestSourceBefore(diag.start);
                if (anchor !== null)
                {
                    out.push({
                        range: ctx.lineIndex.rangeAt(anchor, Math.min(anchor + 1, ctx.source.length)),
                        severity: categoryToSeverity(diag.category),
                        message: ts.flattenDiagnosticMessageText(diag.messageText, '\n'),
                        code: diag.code
                    });
                }
            }
            continue;
        }
        out.push({
            range: ctx.lineIndex.rangeAt(mapped.start, mapped.end),
            severity: categoryToSeverity(diag.category),
            message: ts.flattenDiagnosticMessageText(diag.messageText, '\n'),
            code: diag.code
        });
    }
    return out;
}

/**
 * TypeScript error codes for a call argument not matching the callee's
 * parameter type - exactly the errors a component tag's props raise on the
 * lowered `Comp({ ... })` call: a missing required prop / wrong props shape
 * (2345), and missing-property variants (2739, 2741). Anchored to the tag when
 * they land in generated scaffolding.
 */
const COMPONENT_PROP_CODES = new Set<number>([2345, 2739, 2741]);

/** Maps a TS diagnostic category (same numeric values in both engines) to a severity. */
function categoryToSeverity(category: ts.DiagnosticCategory): DiagnosticSeverityValue
{
    switch (category)
    {
        case ts.DiagnosticCategory.Error:
            return DiagnosticSeverity.Error;
        case ts.DiagnosticCategory.Warning:
            return DiagnosticSeverity.Warning;
        case ts.DiagnosticCategory.Suggestion:
            return DiagnosticSeverity.Hint;
        default:
            return DiagnosticSeverity.Information;
    }
}
