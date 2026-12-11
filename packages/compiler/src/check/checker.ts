/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// The checker's facade. One AzerothChecker owns an AzerothProject (the TypeScript bridge) and
// answers the few questions azeroth-tsc asks. Callers speak `.azeroth` document URIs; the facade
// builds a DocumentContext (original source, line index, virtual module and its mapping) and hands
// it to the diagnostics pipeline.

import ts from 'typescript';
import { AzerothProject, toVirtualFile } from './ts-project.ts';
import { uriToPath } from './uri.ts';
import { DiagnosticSeverity, type Diagnostic } from './types.ts';
import { LineIndex } from './text.ts';
import { getDiagnostics, type DocumentContext } from './document-diagnostics.ts';

/**
 * Type-checks a project's `.azeroth` and `.ts` files in one TypeScript program.
 *
 * @example
 * ```ts
 * const checker = new AzerothChecker(process.cwd(), undefined, { rootProjectFiles: true });
 * const uri = pathToUri('/abs/App.azeroth');
 * checker.didChange(uri, source);
 * checker.getDiagnostics(uri);
 * ```
 */
export class AzerothChecker
{
    readonly #project: AzerothProject;

    constructor(
        workspaceDirectory: string,
        configPath?: string,
        options: { rootProjectFiles?: boolean; nativeDiagnostics?: boolean } = {}
    )
    {
        this.#project = new AzerothProject(workspaceDirectory, configPath, options);
    }

    /**
     * The project's real `.ts` files (from its tsconfig). Populated meaningfully only when the
     * checker was constructed with `{ rootProjectFiles: true }`.
     */
    public getProjectTsFiles(): readonly string[]
    {
        return this.#project.getProjectFiles();
    }

    /**
     * Diagnostics for a real `.ts` file in the program, at the file's own positions. These come
     * from the same program that checks the `.azeroth` files, so errors at the `.ts` -> `.azeroth`
     * import boundary are included.
     */
    public getTsDiagnostics(filePath: string): Diagnostic[]
    {
        // One raw-diagnostics primitive serves both engines (classic service or native
        // compiler); the shaping below is engine-agnostic.
        const raw = this.#project.rawTsDiagnostics(filePath);

        const out: Diagnostic[] = [];
        for (const diag of raw)
        {
            if (diag.start === undefined || diag.length === undefined || !diag.file)
            {
                continue;
            }
            const start = diag.file.getLineAndCharacterOfPosition(diag.start);
            const end = diag.file.getLineAndCharacterOfPosition(diag.start + diag.length);
            out.push({
                range: { start, end },
                severity: diag.category === ts.DiagnosticCategory.Error
                    ? DiagnosticSeverity.Error
                    : DiagnosticSeverity.Warning,
                message: ts.flattenDiagnosticMessageText(diag.messageText, '\n'),
                code: diag.code
            });
        }
        return out;
    }

    /** The `.azeroth` files inside the root that a check pass covers. */
    public getWorkspaceFiles(): readonly string[]
    {
        return this.#project.getWorkspaceFiles();
    }

    /** A `.azeroth` file's content on disk, read only inside the root; open documents are not consulted. */
    public readWorkspaceFile(azerothPath: string): string | undefined
    {
        return this.#project.readWorkspaceFile(azerothPath);
    }

    /** Opens a document, or replaces its content. */
    public didChange(uri: string, source: string): void
    {
        this.#project.openDocument(uriToPath(uri), source);
    }

    /** Drops a document. */
    public didClose(uri: string): void
    {
        this.#project.closeDocument(uriToPath(uri));
    }

    /**
     * Re-scans the workspace for `.azeroth` files, so a file created or deleted since the last
     * pass joins or leaves the program.
     */
    public refreshWorkspace(): void
    {
        this.#project.refreshWorkspace();
    }

    /** Diagnostics for the document. */
    public getDiagnostics(uri: string): Diagnostic[]
    {
        const ctx = this.#context(uri);
        return ctx ? getDiagnostics(ctx) : [];
    }

    /** Builds a DocumentContext for a known document, or null if unknown. */
    #context(uri: string): DocumentContext | null
    {
        const azerothPath = uriToPath(uri);
        const source = this.#project.getSource(azerothPath);
        if (source === undefined)
        {
            return null;
        }
        return {
            project: this.#project,
            virtualFile: toVirtualFile(azerothPath),
            source,
            virtual: this.#project.getVirtual(azerothPath),
            lineIndex: new LineIndex(source)
        };
    }
}
