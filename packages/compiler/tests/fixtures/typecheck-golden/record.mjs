// node packages/compiler/tests/fixtures/typecheck-golden/record.mjs [--check]: records golden.json, what the type check
// reports for every corpus.json entry, from the compiler's src on the TypeScript 6 engine every consumer ran before
// the check moved to TypeScript 7, and refuses to record on any other engine. With --check it records again and fails
// on any difference from golden.json. corpus.json holds the typeCheckModuleTS calls the specs make, the repository's
// tracked components each with a planted wrong prop on a component it imports by its own location, crafted cases for
// every difference class the move was measured on, dependencies read from disk, and canaries.
import { createRequire, registerHooks } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The one workspace import the compiler reaches, served from source as the test runner does.
const semantics = new URL('../../../../azerothjs/src/semantics.ts', import.meta.url).href;
registerHooks({
    resolve(specifier, context, next)
    {
        return specifier === 'azerothjs/semantics' ? { url: semantics, shortCircuit: true } : next(specifier, context);
    }
});

process.env.AZEROTH_NATIVE_TS = '0';
const { typeCheckModuleTS } = await import(new URL('../../../src/typecheck-ts.ts', import.meta.url).href);
const { goldenRow } = await import(new URL('./findings.ts', import.meta.url).href);
const { loadNativeTs } = await import(new URL('../../../src/native-ts.ts', import.meta.url).href);
if (loadNativeTs() !== null)
{
    throw new Error('the type check answers on the TypeScript 7.0 path, not TypeScript 6');
}

const root = fileURLToPath(new URL('../../../../../', import.meta.url));
// Virtual ids resolve against the working directory: the repository root, as in the test run.
process.chdir(root);
const { version } = createRequire(import.meta.url)('typescript');
const corpus = JSON.parse(readFileSync(fileURLToPath(new URL('./corpus.json', import.meta.url)), 'utf8'));
const started = performance.now();
const rows = {};
for (const entry of corpus)
{
    if (entry.platform !== undefined && entry.platform !== process.platform)
    {
        throw new Error(`${ entry.id } can only be recorded on ${ entry.platform }`);
    }
    rows[entry.id] = goldenRow(typeCheckModuleTS, entry, root);
}
// Plain ASCII: every other character as its JSON escape.
const text = `${ JSON.stringify({ typescript: version, rows }, null, 1).replace(/[\u007f-\uffff]/g, (c) => `\\u${ c.charCodeAt(0).toString(16).padStart(4, '0') }`) }\n`;
const target = fileURLToPath(new URL('./golden.json', import.meta.url));
if (process.argv.includes('--check'))
{
    const stored = readFileSync(target, 'utf8');
    if (stored !== text)
    {
        const was = JSON.parse(stored).rows ?? {};
        const differ = Object.keys(rows).filter((id) => JSON.stringify(rows[id]) !== JSON.stringify(was[id]));
        console.error(`golden.json differs in ${ differ.length } entries: ${ differ.slice(0, 10).join(', ') }`);
        process.exit(1);
    }
}
else
{
    writeFileSync(target, text);
}
console.log(JSON.stringify({ typescript: version, entries: corpus.length, findings: Object.values(rows).flat().length, ms: Math.round(performance.now() - started) }));
