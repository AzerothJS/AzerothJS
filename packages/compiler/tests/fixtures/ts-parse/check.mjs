// node packages/compiler/tests/fixtures/ts-parse/check.mjs <dir>: checks parse-corpus.json and scan-corpus.json, as
// ts-parse-equivalence.spec.ts does, against the TypeScript 7 installed in <dir>, before the compiler moves to it.
import { createRequire, registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

// The compiler's parser and scanner run unchanged, with `typescript` served from the other install.
const other = path.join(path.resolve(process.argv[2]), 'package.json');
registerHooks({
    resolve(specifier, context, next)
    {
        return specifier === 'typescript' || specifier.startsWith('typescript/') ? next(specifier, { ...context, parentURL: pathToFileURL(other).href }) : next(specifier, context);
    }
});
const src = (file) => import(new URL(`../../../src/${ file }`, import.meta.url).href);
const { hasParseError, parseErrorPositions, parseSource } = await src('ts-parser.ts');
const { scanToken } = await src('code-walker.ts');
const ast = await import('typescript/ast');
const { kindNamer, serializeTree, treeHash } = await import(new URL('./serialize.ts', import.meta.url).href);

const fixture = (name) => JSON.parse(readFileSync(new URL(`./${ name }`, import.meta.url), 'utf8'));
const nameOf = kindNamer(ast.SyntaxKind);

const parse = fixture('parse-corpus.json');
const inputs = [
    ...parse.bases.map((row) => ({ text: row[0], tsx: row[1], origin: row[2], error: row[3], tree: row[4], starts: row.at(-1) })),
    ...parse.edits.map((row) =>
    {
        const [text, tsx] = parse.bases[row[0]];
        return { text: text.slice(0, row[1]) + row[2] + text.slice(text.length - row[3]), tsx, origin: row[4], error: row[5], tree: row[6], starts: row.at(-1) };
    })
];
const parses = inputs.filter(({ text, tsx, error, tree, starts }) =>
{
    const file = parseSource(text, tsx === 1 ? ast.ScriptKind.TSX : ast.ScriptKind.TS);
    return treeHash(serializeTree(file, nameOf, ast.NodeFlags)) !== tree || hasParseError(file) !== (error === 1)
        || JSON.stringify(parseErrorPositions(file)) !== JSON.stringify(Array.isArray(starts) ? starts : starts.seven);
});
const scan = fixture('scan-corpus.json');
const scans = scan.texts.flatMap(([text, steps]) => steps.flatMap(([start, regex, kind, end]) =>
{
    const { token, next } = scanToken(text, start, regex === 1);
    return nameOf(token) === scan.kinds[kind] && next === end ? [] : [{ at: text.slice(start, start + 20), expected: [scan.kinds[kind], end], actual: [nameOf(token), next] }];
}));
console.log(JSON.stringify({
    typescript: createRequire(other)('typescript/package.json').version,
    parses: parses.length, firstParses: parses.slice(0, 5).map(({ origin, text }) => ({ origin, text: text.slice(0, 80) })),
    scans: scans.length, firstScans: scans.slice(0, 5)
}, null, 1));
process.exit(parses.length + scans.length === 0 ? 0 : 1);
