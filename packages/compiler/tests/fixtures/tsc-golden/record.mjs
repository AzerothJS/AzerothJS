// node packages/compiler/tests/fixtures/tsc-golden/record.mjs: records golden.json, what azeroth-tsc prints for each project
// of cases.ts and where it places its findings in the type-check golden's recorded modules, on TypeScript 6.
import { registerHooks } from 'node:module';
import { writeFileSync } from 'node:fs';

// The one workspace import the compiler reaches, served from source as the test runner does.
const semantics = new URL('../../../../azerothjs/src/semantics.ts', import.meta.url).href;
registerHooks({
    resolve(specifier, context, next)
    {
        return specifier === 'azerothjs/semantics' ? { url: semantics, shortCircuit: true } : next(specifier, context);
    }
});

// The engine every project ran on; with the TypeScript 7.0 package installed, azeroth-tsc would answer from that instead.
process.env.AZEROTH_NATIVE_TS = '0';
const src = (file) => import(new URL(`../../../src/${ file }`, import.meta.url).href);
const { loadNativeTs } = await src('native-ts.ts');
if (loadNativeTs() !== null)
{
    throw new Error('azeroth-tsc would answer from TypeScript 7.0');
}
const { version } = (await import('typescript')).default;
const tsc = await src('check/tsc.ts');
const { cases } = await import(new URL('./cases.ts', import.meta.url).href);
const { runCase, runModules, startServers } = await import(new URL('./run.ts', import.meta.url).href);

const started = performance.now();
startServers(tsc);
const projects = Object.fromEntries(Object.entries(cases).map(([id, each]) => [id, runCase(tsc, each)]));
const modules = runModules(tsc);
const text = JSON.stringify({ typescript: version, projects, modules }, null, 1).replace(/[^\n\x20-\x7e]/g, (character) => `\\u${ character.charCodeAt(0).toString(16).padStart(4, '0') }`);
writeFileSync(new URL('./golden.json', import.meta.url), `${ text }\n`);
console.log(JSON.stringify({ typescript: version, projects: Object.keys(projects).length, modules: Object.keys(modules).length, ms: Math.round(performance.now() - started) }));
process.exit(0);
