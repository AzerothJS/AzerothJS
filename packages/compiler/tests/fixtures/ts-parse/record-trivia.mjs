// node packages/compiler/tests/fixtures/ts-parse/record-trivia.mjs: records trivia-starts.json, TypeScript 6's start of
// every node of every trivia-matrix text (preorder, without the source file and its end-of-file token).
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { triviaTexts } from './trivia-matrix.ts';
import { kindNamer } from './serialize.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const ts = createRequire(import.meta.url)('typescript');
const kindName = kindNamer(ts.SyntaxKind);
const kinds = [];
const index = new Map();

const starts = triviaTexts().map(({ text }) =>
{
    const file = ts.createSourceFile('/trivia.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const out = [];
    const visit = (node) =>
    {
        const name = kindName(node.kind);
        if (name !== 'EndOfFile')
        {
            if (!index.has(name))
            {
                index.set(name, kinds.length);
                kinds.push(name);
            }
            out.push(`${ index.get(name) }:${ node.getStart(file) }`);
        }
        ts.forEachChild(node, visit);
    };
    ts.forEachChild(file, visit);
    return out.join(',');
});

writeFileSync(path.join(here, 'trivia-starts.json'), `${ JSON.stringify({ typescript: ts.version, kinds, starts }) }\n`);
console.log(JSON.stringify({ typescript: ts.version, texts: starts.length, kinds: kinds.length }));
