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
//      EXCEPT the two the projection deliberately checks there: a non-function
//      event handler (1360, on the `satisfies` keyword) and a component-tag
//      props mismatch (on the synthesized call args) - both anchored back to the
//      markup.

import ts from 'typescript';
import { createMarkupSearch } from '../scanner.ts';
import { parseModule } from '../parser.ts';
import { CompileError, parseMarkup } from '../markup-parser.ts';
import { lintMarkup } from '../lint.ts';
import { diagnoseModule } from '../diagnostics.ts';
import { failedContract, type VirtualCode } from '../project.ts';
import { DiagnosticSeverity, type Diagnostic, type DiagnosticSeverityValue } from './types.ts';
import { keywordOptions } from './keyword-options.ts';
import type { AzerothProject } from './ts-project.ts';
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
    virtual: VirtualCode;
    /** Line index over the original source. */
    lineIndex: LineIndex;
}

/** All diagnostics for the document. */
export function getDiagnostics(ctx: DocumentContext): Diagnostic[]
{
    const { errors, warnings } = markupDiagnostics(ctx);
    // A hard markup parse error means the virtual module is incomplete; TS
    // diagnostics would be noise, so report only the markup error. Lint
    // warnings are NOT errors and must never suppress type checking.
    if (errors.length > 0)
    {
        return errors;
    }
    return [...warnings, ...semanticDiagnostics(ctx), ...withOptionDiagnostics(ctx), ...typeScriptDiagnostics(ctx)];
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
        // pass down with it; the parse/type layers still report their own findings.
        return [];
    }
    return findings.map((finding) => ({
        range: ctx.lineIndex.rangeAt(finding.start, Math.min(finding.end, ctx.source.length)),
        severity: finding.severity === 'error' ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning,
        message: finding.message,
        code: finding.code
    }));
}

/**
 * Flags an unknown key inside a keyword's `with { ... }` options clause - e.g. a typo'd or made-up
 * option. The allowed set comes from the KEYWORD_OPTIONS registry, so adding an option there clears
 * this error too. Only the KEYS are checked here: TypeScript checks the values of a resource's, a
 * stream's, a store's, a selector's and a form's clause, and the projection leaves the others' out.
 */
function withOptionDiagnostics(ctx: DocumentContext): Diagnostic[]
{
    let module: ReturnType<typeof parseModule>;
    try
    {
        module = parseModule(ctx.source);
    }
    catch (error)
    {
        rethrowParseServerError(error);
        return [];
    }

    const out: Diagnostic[] = [];
    for (const item of module.items)
    {
        if (item.kind !== 'component')
        {
            continue;
        }
        for (const bodyItem of item.body)
        {
            if (!('optionsStart' in bodyItem) || bodyItem.optionsStart === null || bodyItem.optionsEnd === null)
            {
                continue;
            }
            const allowed = keywordOptions(bodyItem.kind);
            if (allowed === undefined)
            {
                continue;
            }
            const allowedNames = new Set(allowed);
            const allowedList = allowed.join(', ');
            for (const key of optionKeys(ctx.source, bodyItem.optionsStart, bodyItem.optionsEnd))
            {
                if (!allowedNames.has(key.name))
                {
                    out.push({
                        range: ctx.lineIndex.rangeAt(key.start, key.end),
                        severity: DiagnosticSeverity.Error,
                        message: `Unknown option '${ key.name }' for \`${ bodyItem.kind }\`. Allowed: ${ allowedList }.`,
                        code: 'azeroth/unknown-option'
                    });
                }
            }
        }
    }
    return out;
}

/**
 * The top-level keys of the `{ ... }` options object spanning `[start, end)`, with their source spans.
 * Parses through TypeScript so nested objects, function values, and strings in the option values are
 * skipped correctly; positions are rebased from the wrapped `({ ... })` parse back onto the source.
 */
function optionKeys(source: string, start: number, end: number): { name: string; start: number; end: number }[]
{
    const sourceFile = ts.createSourceFile('__opts.ts', `(${ source.slice(start, end) })`, ts.ScriptTarget.Latest, false);
    const statement = sourceFile.statements[0];
    if (statement === undefined || !ts.isExpressionStatement(statement) || !ts.isParenthesizedExpression(statement.expression))
    {
        return [];
    }
    const object = statement.expression.expression;
    if (!ts.isObjectLiteralExpression(object))
    {
        return [];
    }
    const keys: { name: string; start: number; end: number }[] = [];
    for (const property of object.properties)
    {
        const nameNode = property.name;
        if (nameNode === undefined || !ts.isIdentifier(nameNode))
        {
            continue;
        }
        // Positions are into the wrapping `(` + slice, so drop the leading `(` and rebase to source.
        const relative = nameNode.getStart(sourceFile) - 1;
        keys.push({ name: nameNode.text, start: start + relative, end: start + relative + nameNode.text.length });
    }
    return keys;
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
                const at = Math.min(err.offset, ctx.source.length);
                errors.push({
                    range: ctx.lineIndex.rangeAt(at, Math.min(at + 1, ctx.source.length)),
                    severity: DiagnosticSeverity.Error,
                    message: err.message
                });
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
        let mapped = ctx.virtual.mapping.toOriginalRange(diag.start, diag.start + diag.length);
        const holding = mapped === null && diag.code === 1360 ? ctx.virtual.mapping.segmentAt(diag.start) : null;
        if (holding !== null)
        {
            // An author's `satisfies` whose value TypeScript reports whole, and the value holds markup or
            // a reactive block, so its range runs into generated text: report the author's text it starts in.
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
