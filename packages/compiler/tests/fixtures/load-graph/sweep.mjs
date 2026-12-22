// node sweep.mjs: every way the compiler type-checks, from its main entry, its Vite plugin and azeroth-tsc, in one process,
// recording after each step which TypeScript packages the process has loaded and how many exit listeners it holds: each relation a failure is
// classified under, the second checks that tell satisfies failures apart, lone surrogates and the characters standing in
// for them, malformed, UTF-16 and extensionless dependencies, a dev transform before its server starts, and the failures:
// a check from inside a reader, the module names the checker refuses, a release, a request and a second check the
// server fails, and the check after; then azeroth-tsc's runs, its watch passes, one of which the server fails, and the
// ways of naming a run it refuses. Prints one JSON line.
import { registerHooks } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const loaded = new Set();
const workspace = new URL('../../../../', import.meta.url);
const sources = {
    'azerothjs/semantics': new URL('azerothjs/src/semantics.ts', workspace).href,
    '@azerothjs/logger': new URL('logger/src/index.ts', workspace).href
};
registerHooks({
    resolve(specifier, context, next)
    {
        return sources[specifier] !== undefined ? { url: sources[specifier], shortCircuit: true } : next(specifier, context);
    },
    load(url, context, next)
    {
        // The TypeScript 6 package, the TypeScript 7.0 alias and the TypeScript 7.1 alias, by their installed folders.
        const name = /\/node_modules\/(typescript7|tsc7|typescript)\//.exec(url)?.[1];
        if (name !== undefined)
        {
            loaded.add(name);
        }
        return next(url, context);
    }
});

const steps = [];
const armed = new Set();
const exitListeners = () => process.listeners('exit').length;
const step = (name, answer) => steps.push({ name, answer, armed: [...armed], loaded: [...loaded].sort(), exitListeners: exitListeners() });

const { API, Snapshot } = await import('typescript7/sync');
// An armed member throws once. Instances read these members through getters, so they are wrapped before any server starts.
const failOnce = (proto, key) =>
{
    const { get } = Object.getOwnPropertyDescriptor(proto, key);
    Object.defineProperty(proto, key, {
        configurable: true,
        get()
        {
            const real = get.call(this);
            return (...args) =>
            {
                if (armed.delete(key))
                {
                    throw new Error(`the server failed ${ key }`);
                }
                return real.apply(this, args);
            };
        }
    });
};
failOnce(API.prototype, 'createSnapshot');
failOnce(Snapshot.prototype, 'dispose');
failOnce(Snapshot.prototype, 'update');
const baseline = exitListeners();
const src = (file) => import(new URL(`../../../src/${ file }`, import.meta.url).href);
const compiler = await src('index.ts');
step('import');

const HANDLER = 'component C {\n    state count = 0;\n    <button onClick={count}>x</button>\n}';
const SIX = 'component Card(props: { a: string; b: string; c: string; d: string; e: string; f: string }) {\n    <p>x</p>\n}\ncomponent App {\n    <Card />\n}';
compiler.typeCheckModuleTS('component C {\n    <p>x</p>\n}');
compiler.typeCheckModuleTS(HANDLER);
compiler.typeCheckModuleTS(SIX);
compiler.typeCheckModuleTS('component C {\n    <input ref={ 5 } />\n}');
try
{
    compiler.typeCheckModuleTS("import { Dep } from './dep.azeroth';\ncomponent App {\n    <Dep n=\"x\" />\n}", { fileName: '/virtual/Refused.azeroth', readFile: () => { throw new TypeError('the reader refused'); } });
}
catch
{
    // The reader's own error; the step is what it loaded.
}
compiler.typeCheckModuleTS("import data from './data.json' assert { type: 'json' };\ncomponent C {\n    <p>{String(data)}</p>\n}");
const files = new Map([['/virtual/dep.azeroth', 'export component Dep(props: { n: number }) {\n    <p>x</p>\n}\n']]);
compiler.typeCheckModuleTS("import { Dep } from './dep.azeroth';\ncomponent App {\n    <Dep n=\"x\" />\n}", { fileName: '/virtual/App.azeroth', readFile: (p) => files.get(p.replace(/\\/g, '/')) });
step('one-shot checks');

// What a check answered: its finding count, or the name and message of what it threw.
const answer = (check) =>
{
    try
    {
        return String(check().length);
    }
    catch (error)
    {
        return `${ error?.name }: ${ error?.message }`;
    }
};
// Golden corpus entries, checked as the golden checks them.
const golden = new URL('../typecheck-golden/', import.meta.url);
const { goldenRow } = await import(new URL('findings.ts', golden).href);
const corpus = new Map(JSON.parse(readFileSync(new URL('corpus.json', golden), 'utf8')).map((entry) => [entry.id, entry]));
const root = fileURLToPath(new URL('../../../../../', import.meta.url));
const rows = (ids) => ids.map((id) => answer(() => goldenRow(compiler.typeCheckModuleTS, corpus.get(id), root))).join(' ');
step('satisfies told apart by a second check', rows(['relation:satisfies-own-nullable-attribute', 'relation:satisfies-outer-class-attribute']));
step('relations', rows(['relation:computed-const-key', 'relation:this-context-one', 'relation:type-argument-one', 'relation:using-host-handler', 'relation:tagged-in-handler', 'relation:argument-tagged-parens-six', 'relation:default-component-prop']));
step('stand-in candidates', rows(['standin:raw-noncharacter', 'standin:escaped-noncharacter', 'standin:same-surrogate-twice']));

const PANEL = "import Panel from './Panel';\ncomponent App {\n    <Panel title={ 1 } />\n}";
const named = new Map([['/named/Panel.azeroth', 'component Panel(props: { title: string }) {\n    <h2>{ props.title }</h2>\n}\nexport { Panel as default };\n']]);
const fromNamed = answer(() => compiler.typeCheckModuleTS(PANEL, { fileName: '/named/App.azeroth', readFile: (p) => named.get(p.replace(/\\/g, '/')) }));
step('default exports', `${ rows(['ext:default-export']) } ${ fromNamed }`);
const malformed = new Map([['/bad/Dep.azeroth', 'export component Dep(props: { n: number }) {\n    <p>{</p>\n}\n']]);
step('malformed dependency', answer(() => compiler.typeCheckModuleTS("import { Dep } from './Dep.azeroth';\ncomponent App {\n    <Dep n=\"x\" />\n}", { fileName: '/bad/App.azeroth', readFile: (p) => malformed.get(p.replace(/\\/g, '/')) })));

const dir = mkdtempSync(path.join(tmpdir(), 'azeroth-load-graph-'));
try
{
    writeFileSync(path.join(dir, 'Dep.azeroth'), 'export component Dep(props: { n: number }) {\n    <p>x</p>\n}\n');
    writeFileSync(path.join(dir, 'types.ts'), 'export interface P { n: number }\n');
    const app = "import { Dep } from './Dep.azeroth';\nimport type { P } from './types';\ncomponent App {\n    <Dep n=\"x\" />\n}";
    const checker = compiler.createIncrementalChecker();
    checker.prime([path.join(dir, 'App.azeroth')]);
    checker.check(path.join(dir, 'App.azeroth'), app);
    checker.invalidate(path.join(dir, 'types.ts'));
    checker.invalidate(path.join(dir, 'Dep.azeroth'));
    checker.check(path.join(dir, 'App.azeroth'), app);
    checker.dispose();
    step('incremental checker');

    const { azeroth } = await src('vite.ts');
    const quiet = { warn: () => undefined, error: (message) => { throw new Error(String(message?.message ?? message)); } };
    const dev = azeroth();
    dev.configResolved({ root: dir, command: 'serve' });
    dev.buildStart.call(quiet);
    await dev.transform.call(quiet, app, path.join(dir, 'App.azeroth')).catch(() => undefined);
    dev.buildEnd.call(quiet);
    step('dev transform');

    // A transform makes the server's checker before the server starts, and the watcher tells it of a change.
    const early = azeroth();
    early.configResolved({ root: dir, command: 'serve' });
    const heard = [];
    await early.configureServer({ watcher: { on: (event, notice) => void (event === 'change' && heard.push(notice)) } });
    await early.transform.call(quiet, app, path.join(dir, 'App.azeroth')).catch(() => undefined);
    for (const notice of heard)
    {
        notice(path.join(dir, 'Dep.azeroth'));
    }
    early.buildStart.call(quiet);
    await early.transform.call(quiet, app, path.join(dir, 'App.azeroth')).catch(() => undefined);
    early.buildEnd.call(quiet);
    step('dev transform before the server starts', String(heard.length));

    const build = azeroth();
    build.buildStart.call(quiet);
    await build.transform.call(quiet, app, path.join(dir, 'App.azeroth'));
    try
    {
        build.buildEnd.call(quiet);
    }
    catch
    {
        // The build fails on the planted prop error; the step is what it loaded.
    }
    step('build');

    writeFileSync(path.join(dir, 'Wide.azeroth'), Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from('export component Wide(props: { n: number }) {\n    <p>x</p>\n}\n', 'utf16le')]));
    const wide = `import { Wide } from './Wide.azeroth';\nconst lone = '${ String.fromCharCode(0xD800) }';\ncomponent App {\n    <Wide n="x" />\n}`;
    step('stand-ins and a UTF-16 dependency', answer(() => compiler.typeCheckModuleTS(wide, { fileName: path.join(dir, 'App.azeroth') })));
    const big = Buffer.from('export component Big(props: { n: number }) {\n    <p>x</p>\n}\n', 'utf16le').swap16();
    writeFileSync(path.join(dir, 'Big.azeroth'), Buffer.concat([Buffer.from([0xFE, 0xFF]), big]));
    step('big-endian dependency', answer(() => compiler.typeCheckModuleTS("import { Big } from './Big.azeroth';\ncomponent App {\n    <Big n=\"x\" />\n}", { fileName: path.join(dir, 'App.azeroth') })));
}
finally
{
    rmSync(dir, { recursive: true, force: true });
}

step('refused check from a reader', answer(() =>
{
    const checker = compiler.createIncrementalChecker({ readFile: () => checker.check('/virtual/Again.azeroth', HANDLER) });
    try
    {
        return checker.check('/virtual/Uses.azeroth', "import { Dep } from './dep.azeroth';\ncomponent App {\n    <Dep n=\"x\" />\n}");
    }
    finally
    {
        checker.dispose();
    }
}));
const names = ['/virtual/Card.d.azeroth', '\\\\server\\share\\App.azeroth', '\\\\.\\pipe\\App.azeroth'];
step('refused names', names.map((fileName) => answer(() => compiler.typeCheckModuleTS(HANDLER, { fileName }))).join(' | '));
step('refused name', answer(() => compiler.typeCheckModuleTS(HANDLER, { fileName: `/virtual/Bad${ String.fromCharCode(0xD800) }.azeroth` })));
armed.add('dispose');
step('failed release', answer(() => compiler.typeCheckModuleTS(HANDLER)));
armed.add('update');
step('failed second check', rows(['relation:satisfies-own-nullable-attribute']));
armed.add('createSnapshot');
step('failed request', answer(() => compiler.typeCheckModuleTS(HANDLER)));
step('after a failed request', answer(() => compiler.typeCheckModuleTS(HANDLER)));

const project = mkdtempSync(path.join(tmpdir(), 'azeroth-load-graph-'));
try
{
    mkdirSync(path.join(project, 'src'));
    const compilerOptions = { strict: true, module: 'esnext', moduleResolution: 'bundler', declaration: true };
    writeFileSync(path.join(project, 'tsconfig.json'), JSON.stringify({ compilerOptions, include: ['src'] }));
    writeFileSync(path.join(project, 'src', 'Card.azeroth'), 'export default component Card(props: { label: string })\n{\n    <p>{ props.label }</p>\n}\n');
    writeFileSync(path.join(project, 'src', 'main.ts'), "import Card from './Card.azeroth';\nexport const card = Card({ label: 'x' });\n");
    const { runTsc, watchTsc } = await src('check/index.ts');
    const quietly = { cwd: project, write: () => undefined };
    step('azeroth-tsc', String(runTsc(quietly).errorCount));
    writeFileSync(path.join(project, 'src', 'main.ts'), "import Card from './Card';\nexport const card = Card({ label: 1 });\n");
    step('azeroth-tsc on an error', String(runTsc(quietly).errorCount));
    step('azeroth-tsc runs refused', [{ project: '' }, { project: 'nowhere.json' }, { unknown: ['--bogus'] }].map((named) => runTsc({ ...quietly, ...named }).errorCount).join(' '));
    let printed = '';
    const watcher = watchTsc({ cwd: project, write: (text) => { printed += text; } });
    const passes = [watcher.recheck().errorCount];
    // A failed release costs the server, not the answer; the next pass starts another, which fails its first request.
    armed.add('dispose');
    passes.push(watcher.recheck().errorCount);
    armed.add('createSnapshot');
    watcher.recheck();
    passes.push(/check failed: .*the server failed createSnapshot/.test(printed), watcher.recheck().errorCount);
    watcher.close();
    step('azeroth-tsc --watch', passes.join(' '));
}
finally
{
    rmSync(project, { recursive: true, force: true });
}

console.log(JSON.stringify({ baseline, steps }));
process.exit(0);
