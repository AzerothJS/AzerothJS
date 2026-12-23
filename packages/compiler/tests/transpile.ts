// Emitted TypeScript as the JavaScript a bundler hands to the browser, for the specs that run it.
import { API, flattenDiagnosticMessage, ModuleKind, ScriptTarget } from 'typescript/sync';

let api: API | undefined;

/** The code without its types. As CommonJS a test can give it modules of its own. */
export function transpile(code: string, module: ModuleKind = ModuleKind.ESNext): string
{
    api ??= new API();
    return api.transpileModule(code, { compilerOptions: { module, target: ScriptTarget.ESNext } }).outputText;
}

/** The first syntax error in a code, or undefined where it parses. */
export function syntaxError(code: string): string | undefined
{
    api ??= new API();
    const [first] = api.transpileModule(code, { reportDiagnostics: true, compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ESNext } }).diagnostics ?? [];
    return first === undefined ? undefined : `${ flattenDiagnosticMessage(first, ' ') } near "${ code.slice(first.pos, first.pos + 12) }"`;
}
