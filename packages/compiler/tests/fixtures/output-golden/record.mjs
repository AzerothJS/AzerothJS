// node packages/compiler/tests/fixtures/output-golden/record.mjs: records golden.json, the digest of every leg of every
// corpus.json entry from the compiler's src. corpus.json is 2,018 entries of the corpus the TypeScript 7.1 migration's
// phase 2 was proven on (tracked and docs components, components derived from the parse corpus, targeted shapes,
// replays and mutations), chosen to keep every planted defect that corpus detected and stored as edits of bases.
import { registerHooks } from 'node:module';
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

const src = (file) => import(new URL(`../../../src/${ file }`, import.meta.url).href);
const { generateModule } = await src('codegen.ts');
const { generateVirtualCode } = await src('project.ts');
const { diagnoseModule, diagnoseUnusedImports } = await src('diagnostics.ts');
const { lintSource } = await src('lint.ts');
const { expandCorpus, goldenRow } = await import(new URL('./outputs.ts', import.meta.url).href);

const api = { generateModule, generateVirtualCode, diagnoseModule, diagnoseUnusedImports, lintSource };
const corpus = JSON.parse(readFileSync(fileURLToPath(new URL('./corpus.json', import.meta.url)), 'utf8'));
const started = performance.now();
const rows = expandCorpus(corpus).map((entry) => goldenRow(api, entry));
writeFileSync(fileURLToPath(new URL('./golden.json', import.meta.url)), `${ JSON.stringify(rows, null, 0).replace(/","/g, '",\n"') }\n`);
console.log(JSON.stringify({ entries: rows.length, ms: Math.round(performance.now() - started) }));
