// One corpus entry's type check as the golden stores it: [code, start, end, message] per finding, or one row naming
// the error when the check refuses the input. Paths under the repository are stored as a token in their own spelling
// ({repo}/ forward slashes, {repo-win}\ backslashes, {repo-lower}/ a lower-case drive letter), and a message naming
// the repository gets the token back.

export interface StoredEntry
{
    id: string;
    source: string;
    fileName?: string;
    /** The files the check reads, by the name it asks for; null for a file it finds missing. */
    files?: Record<string, string | null>;
    /** The only platform the entry's path spellings mean anything on. */
    platform?: string;
}

export type Finding = [code: string, start: number, end: number, message: string];

type Check = (source: string, options?: { fileName?: string; readFile?: (path: string) => string | undefined }) =>
{ code: string; start: number; end: number; message: string }[];

/** Each token and the repository root in its spelling. */
function spellings(root: string): [string, string][]
{
    const forward = `${ root.replace(/\\/g, '/').replace(/\/$/, '') }/`;
    return [
        ['{repo}/', forward],
        ['{repo-win}\\', forward.replace(/\//g, '\\')],
        ['{repo-lower}/', forward.replace(/^([A-Z]):/, (_, drive: string) => `${ drive.toLowerCase() }:`)]
    ];
}

function expand(name: string, root: string): string
{
    for (const [token, spelled] of spellings(root))
    {
        if (name.startsWith(token))
        {
            return spelled + name.slice(token.length);
        }
    }
    return name;
}

/** A message with the repository root, in either separator and any letter case, as its token. */
function tokenize(message: string, root: string): string
{
    const forward = root.replace(/\\/g, '/').replace(/\/$/, '');
    const pattern = (text: string): RegExp => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, (c) => `\\${ c }`), 'gi');
    return message.replace(pattern(forward), () => '{repo}').replace(pattern(forward.replace(/\//g, '\\')), () => '{repo-win}');
}

const normalize = (name: string): string => name.replace(/\\/g, '/');

/** The findings of one entry, checked from the repository at `root`. */
export function goldenRow(check: Check, entry: StoredEntry, root: string): Finding[]
{
    const options: { fileName?: string; readFile?: (path: string) => string | undefined } = {};
    if (entry.fileName !== undefined)
    {
        options.fileName = expand(entry.fileName, root);
    }
    if (entry.files !== undefined)
    {
        const files = new Map(Object.entries(entry.files).map(([name, text]) => [normalize(expand(name, root)), text]));
        options.readFile = (path: string): string | undefined => files.get(normalize(path)) ?? undefined;
    }
    let findings;
    try
    {
        findings = check(entry.source, options);
    }
    catch (error)
    {
        // Input the compiler refuses is an answer to record; any other error, a server's included, is not.
        if (!(error instanceof Error) || error.name !== 'CompileError')
        {
            throw error;
        }
        return [[`throws ${ error.name }`, 0, 0, tokenize(error.message, root)]];
    }
    return findings.map((finding) => [finding.code, finding.start, finding.end, tokenize(finding.message, root)]);
}
