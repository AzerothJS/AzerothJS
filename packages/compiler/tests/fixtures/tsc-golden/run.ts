// One run of azeroth-tsc as the golden stores it, shared by the spec and record.mjs: a project of cases.ts written to a
// folder of its own and checked from the command line's point of view, and the type-check golden's recorded modules as one
// project, a folder each.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { parseArgs, runTsc } from '../../../src/check/tsc.ts';
import type { StoredEntry } from '../typecheck-golden/findings.ts';
import type { Case, Content } from './cases.ts';

export interface AzerothTsc
{
    runTsc: typeof runTsc;
    parseArgs: typeof parseArgs;
}

/** What one run of a small project gives. */
export interface Row
{
    exit: number;
    /** Each finding as printed, the lines under it included, sorted by the file it is in. */
    findings: string[];
    /** Every other line. */
    other: string[];
    /** What the run threw instead of ending. */
    throws?: string;
}

const REPO = fileURLToPath(new URL('../../../../../', import.meta.url)).replace(/\\/g, '/').replace(/\/$/, '');
const AZEROTHJS = `${ REPO }/packages/azerothjs/src/index.ts`;
const slashes = (file: string): string => file.replace(/\\/g, '/');

/** A project in a folder of its own, which `remove` takes away without following a link. */
function project(files: Record<string, Content>): { dir: string; remove: () => void }
{
    const dir = slashes(realpathSync.native(mkdtempSync(path.join(tmpdir(), 'azeroth-tsc-golden-'))));
    const links: [at: string, target: string][] = [];
    for (const [name, content] of Object.entries(files))
    {
        const at = path.join(dir, name);
        mkdirSync(path.dirname(at), { recursive: true });
        if (typeof content !== 'string' && 'link' in content)
        {
            links.push([at, path.join(dir, content.link)]);
            continue;
        }
        writeFileSync(at, typeof content === 'string'
            ? content.replace('{azerothjs}', AZEROTHJS)
            : Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(content.utf16, 'utf16le')]));
    }
    for (const [at, target] of links)
    {
        symlinkSync(target, at, 'junction');
    }
    const remove = (): void =>
    {
        for (const [at] of links)
        {
            unlinkSync(at);
        }
        rmSync(dir, { recursive: true, force: true });
    };
    return { dir, remove };
}

const FINDING = /^(?:(.+?)\((\d+),(\d+)\): )?(?:error|warning)(?: TS\d+)?: /;
const SUMMARY = /^(?:Checked|Found) \d+ |^\[azeroth-tsc\] /;

/** Printed text as findings, each with the lines under it, and other lines, the project's folder as `{dir}`. */
function parsed(text: string, dir: string): { findings: string[]; other: string[] }
{
    const lower = dir.replace(/^[A-Z]:/, (drive) => drive.toLowerCase());
    const spelled = [dir, lower, dir.replace(/\//g, '\\')].reduce((all, each) => all.replaceAll(each, '{dir}'), text).replaceAll(REPO, '{repo}');
    const findings: { file: string; text: string }[] = [];
    const other: string[] = [];
    for (const line of spelled.split('\n').filter((each) => each !== ''))
    {
        const head = FINDING.exec(line);
        const last = findings.at(-1);
        if (head !== null)
        {
            findings.push({ file: head[1] ?? '', text: line });
        }
        else if (SUMMARY.test(line) || last === undefined)
        {
            other.push(line);
        }
        else
        {
            last.text += `\n${ line }`;
        }
    }
    const byFile = findings.toSorted((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
    return { findings: byFile.map((each) => each.text), other };
}

/**
 * Starts the servers a check needs. A server keeps the folder it starts in, and Windows cannot remove a folder a process
 * is in, so this comes before the first case changes folder.
 */
export function startServers(tsc: AzerothTsc): void
{
    const { dir, remove } = project({ 'Warm.azeroth': 'export default component Warm()\n{\n    <p>x</p>\n}\n' });
    tsc.runTsc({ cwd: dir, write: () => undefined });
    remove();
}

/** Checks one small project the way the command does. */
export function runCase(tsc: AzerothTsc, { files, args = [], cwd = '' }: Case): Row
{
    const { dir, remove } = project(files);
    const home = process.cwd();
    let printed = '';
    let exit = 1;
    let throws: string | undefined;
    try
    {
        process.chdir(path.join(dir, cwd));
        const options = tsc.parseArgs(args.map((arg) => arg.replace('{dir}', dir)));
        const { errorCount } = tsc.runTsc({ ...options, write: (text) =>
        {
            printed += text;
        } });
        exit = errorCount > 0 ? 1 : 0;
    }
    catch (error)
    {
        throws = parsed(`[azeroth-tsc] ${ String(error) }`, dir).other.join('\n').replace('[azeroth-tsc] ', '');
    }
    finally
    {
        process.chdir(home);
        remove();
    }
    return { exit, ...parsed(printed, dir), ...(throws === undefined ? {} : { throws }) };
}

/** The recorded modules one run can check together: those of every platform whose text can be written to a file. */
export function recordedModules(): StoredEntry[]
{
    const corpus = JSON.parse(readFileSync(new URL('../typecheck-golden/corpus.json', import.meta.url), 'utf8')) as StoredEntry[];
    return corpus.filter((entry) => entry.platform === undefined && [entry.source, ...Object.values(entry.files ?? {})].every((text) => text === null || text.isWellFormed()));
}

/** Whose finding a printed line is: TypeScript's, one of the projection's two contracts', or the compiler's by its message. */
function owner(finding: string): string
{
    const message = finding.replace(FINDING, '');
    return / TS\d+: /.test(FINDING.exec(finding)?.[0] ?? '') ? /^(?:Event handler|Element ref)/.exec(message)?.[0] ?? 'TypeScript' : message;
}

/** Checks the recorded modules in one run: per module, where each finding is and whose, once each. */
export function runModules(tsc: AzerothTsc): Record<string, string[]>
{
    const modules = recordedModules();
    const files: Record<string, Content> = {};
    for (const [i, entry] of modules.entries())
    {
        const base = (name: string): string => name.replace(/\\/g, '/').split('/').at(-1) ?? name;
        const own = base(entry.fileName ?? '').replace(/[^\w.-]/g, '_');
        // A name TypeScript takes for a declaration file is a case of its own.
        const name = own.endsWith('.azeroth') && !own.includes('.d.') ? own : 'App.azeroth';
        files[`src/m${ i }/${ name }`] = entry.source;
        for (const [file, text] of Object.entries(entry.files ?? {}))
        {
            if (text !== null && base(file) !== name && !base(file).includes('.d.'))
            {
                files[`src/m${ i }/${ base(file) }`] = text;
            }
        }
    }
    const compilerOptions = { target: 'ESNext', module: 'ESNext', moduleResolution: 'bundler', lib: ['ESNext', 'DOM', 'DOM.Iterable'], strict: true, noEmit: true, skipLibCheck: true, moduleDetection: 'force', allowImportingTsExtensions: true, paths: { azerothjs: [AZEROTHJS] } };
    const { findings, other, throws } = runCase(tsc, { files: { ...files, 'package.json': '{ "name": "red", "private": true, "type": "module" }\n', 'tsconfig.json': JSON.stringify({ compilerOptions, include: ['src'] }) } });
    if (throws !== undefined || other.length !== 1)
    {
        throw new Error(`the recorded modules were not checked: ${ throws ?? other.join(', ') }`);
    }
    const rows: Record<string, string[]> = Object.fromEntries(modules.map((entry) => [entry.id, []]));
    for (const finding of findings)
    {
        const [, folder, file, line, column] = /^src\/m(\d+)\/(.+?)\((\d+),(\d+)\): /.exec(finding) ?? [];
        const row = rows[modules[Number(folder)]?.id ?? ''];
        if (row === undefined)
        {
            throw new Error(`a finding outside the recorded modules: ${ finding }`);
        }
        const place = `${ file }(${ line },${ column }) ${ / warning(?: TS\d+)?: /.test(FINDING.exec(finding)?.[0] ?? '') ? 'warning' : 'error' } ${ owner(finding) }`;
        if (!row.includes(place))
        {
            row.push(place);
        }
    }
    for (const row of Object.values(rows))
    {
        row.sort();
    }
    return rows;
}
