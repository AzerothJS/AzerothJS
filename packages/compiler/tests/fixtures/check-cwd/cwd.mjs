// node cwd.mjs <root>: checks the relative name App.azeroth from <root>/num, <root>/str and <root>/num again, where each
// folder's Dep.azeroth types the prop App sets as a number or as a string, once with a check of its own each and once
// on one incremental checker. Prints one JSON line: each check's codes, the one-shot checks first.
import { registerHooks } from 'node:module';
import path from 'node:path';

const workspace = new URL('../../../../', import.meta.url);
const sources = {
    'azerothjs/semantics': new URL('azerothjs/src/semantics.ts', workspace).href,
    '@azerothjs/logger': new URL('logger/src/index.ts', workspace).href
};
registerHooks({
    resolve(specifier, context, next)
    {
        return sources[specifier] !== undefined ? { url: sources[specifier], shortCircuit: true } : next(specifier, context);
    }
});

const { createIncrementalChecker, typeCheckModuleTS } = await import(new URL('../../../src/typecheck-ts.ts', import.meta.url).href);
const root = process.argv[2];
const APP = "import { Dep } from './Dep.azeroth';\ncomponent App {\n    <Dep n=\"x\" />\n}";
// The servers start here, so the folders below are not the directory they hold open.
typeCheckModuleTS('component C {\n    <p>x</p>\n}');
const answers = [];
const incremental = createIncrementalChecker();
for (const check of [(name) => typeCheckModuleTS(APP, { fileName: name }), (name) => incremental.check(name, APP)])
{
    for (const folder of ['num', 'str', 'num'])
    {
        process.chdir(path.join(root, folder));
        answers.push(check('App.azeroth').map((finding) => finding.code));
    }
}
incremental.dispose();
console.log(JSON.stringify(answers));
process.exit(0);
