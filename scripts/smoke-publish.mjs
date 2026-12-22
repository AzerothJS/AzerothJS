// Publish smoke test (zero runtime dependencies). Packs every published
// @azerothjs/* package, installs the resulting tarballs together into a
// throwaway consumer project, imports the umbrella + compiler, and checks the
// bin targets ship. This is the only check that exercises the real install and
// module-resolution path: the test suite and type-checks run against src through
// workspace aliases, so a broken `exports` map, an undeclared runtime
// dependency, or a corrupted inter-package version pin (the release script
// rewrites those pins in bulk, and workspace symlinks mask any error locally) is
// invisible until a consumer runs `npm install`. Requires `npm run build` first.
import { execSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packagesDir = path.join(ROOT, 'packages');

function run(command, cwd)
{
    execSync(command, { cwd, stdio: 'inherit' });
}

// Collect every workspace manifest first: published packages are always packed, and a
// PRIVATE package is packed too when a published one (transitively) depends on it - that is
// exactly the set a real publish must ship, so a published package gaining a dependency on a
// still-private one fails HERE instead of at release time.
const manifests = new Map();
for (const entry of readdirSync(packagesDir))
{
    const dir = path.join(packagesDir, entry);
    const manifestPath = path.join(dir, 'package.json');
    if (!existsSync(manifestPath))
    {
        continue;
    }
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifests.set(manifest.name, { name: manifest.name, dir, private: manifest.private === true, deps: Object.keys(manifest.dependencies ?? {}) });
}

const include = new Set([...manifests.values()].filter((pkg) => !pkg.private).map((pkg) => pkg.name));
for (const name of include) // Set iteration sees additions: this walks the dep closure.
{
    for (const dep of manifests.get(name).deps)
    {
        if (manifests.has(dep) && !include.has(dep))
        {
            console.log(`smoke: including private ${ dep } (a published package depends on it - it must ship with the next release).`);
            include.add(dep);
        }
    }
}

const packages = [];
for (const name of include)
{
    const pkg = manifests.get(name);
    if (!existsSync(path.join(pkg.dir, 'dist')))
    {
        console.error(`smoke: ${ pkg.name } has no dist/ - run \`npm run build\` first.`);
        process.exit(1);
    }
    packages.push({ name: pkg.name, dir: pkg.dir });
}

const work = mkdtempSync(path.join(tmpdir(), 'azeroth-smoke-'));
const tarballsDir = path.join(work, 'tarballs');
const consumer = path.join(work, 'consumer');
mkdirSync(tarballsDir);
mkdirSync(consumer);

try
{
    console.log(`Packing ${ packages.length } packages...`);
    for (const pkg of packages)
    {
        run(`npm pack --pack-destination "${ tarballsDir }" --loglevel=error`, pkg.dir);
    }

    const tarballs = readdirSync(tarballsDir)
        .filter((f) => f.endsWith('.tgz'))
        .map((f) => `"${ path.join(tarballsDir, f) }"`);
    if (tarballs.length !== packages.length)
    {
        throw new Error(`expected ${ packages.length } tarballs, found ${ tarballs.length }`);
    }

    writeFileSync(
        path.join(consumer, 'package.json'),
        JSON.stringify({ name: 'azeroth-smoke-consumer', private: true, version: '0.0.0', type: 'module' }, null, 4)
    );

    console.log('Installing tarballs into a clean consumer project...');
    run(`npm install ${ tarballs.join(' ') } --no-save --no-fund --no-audit --ignore-scripts --loglevel=error`, consumer);

    // Importing the entry package forces every inter-package pin to resolve and
    // every module to load under Node (the SSR contract); a handful of expected
    // symbols guards against the umbrella silently losing a layer's re-exports.
    const probe = `
import * as compiler from '@azerothjs/compiler';
import * as check from '@azerothjs/compiler/check';
import * as azerothjs from 'azerothjs';
for (const [name, mod] of [['azerothjs', azerothjs], ['@azerothjs/compiler', compiler]])
{
    if (Object.keys(mod).length === 0) throw new Error(name + ' resolved but exported nothing');
}
for (const key of ['createSignal', 'h', 'render', 'Show', 'For', 'createForm', 'createStore', 'createRouter', 'renderToString'])
{
    if (!(key in azerothjs)) throw new Error('azerothjs is missing expected export: ' + key);
}
for (const key of ['runTsc', 'watchTsc', 'parseArgs'])
{
    if (typeof check[key] !== 'function') throw new Error('@azerothjs/compiler/check is missing ' + key);
    if (key in compiler) throw new Error('@azerothjs/compiler exports the checker export ' + key);
}
console.log('import OK:', Object.keys(azerothjs).length, 'azerothjs exports,', Object.keys(compiler).length, 'compiler exports');
`;
    writeFileSync(path.join(consumer, 'probe.mjs'), probe);
    run('node probe.mjs', consumer);

    // Every installed package's bin targets must actually ship - a wrong path in "bin" is
    // invisible until a user runs the CLI. Walked over the whole consumer install rather
    // than one named package, so every bin is covered.
    const scopeDir = path.join(consumer, 'node_modules', '@azerothjs');
    const installed = [
        ...(existsSync(scopeDir) ? readdirSync(scopeDir).map((name) => path.join(scopeDir, name)) : []),
        path.join(consumer, 'node_modules', 'azerothjs')
    ];
    let checkedBins = 0;
    for (const dir of installed)
    {
        const manifestPath = path.join(dir, 'package.json');
        if (!existsSync(manifestPath))
        {
            continue;
        }
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        // npm accepts a bare string bin (named after the package) as well as a map.
        const bins = typeof manifest.bin === 'string' ? { [manifest.name]: manifest.bin } : (manifest.bin ?? {});
        for (const [binName, rel] of Object.entries(bins))
        {
            if (!existsSync(path.join(dir, rel)))
            {
                throw new Error(`${ manifest.name }: bin "${ binName }" points to a missing file: ${ rel }`);
            }
            checkedBins++;
        }
    }
    // Zero checked bins means the walk found nothing, not that every bin is fine.
    if (checkedBins === 0)
    {
        throw new Error('no bin targets were checked - the installed package walk found none');
    }
    console.log(`bin targets OK: ${ checkedBins } across the installed packages`);

    // The packed checker must run, not only ship: a clean project passes with exit 0, and a
    // `.ts` file passing a wrong prop to a component fails with exit 1 in tsc's format. It runs
    // out of process from the consumer install, the way `azeroth check` runs it.
    const checker = path.join(consumer, 'node_modules', '@azerothjs', 'compiler', 'dist', 'check', 'tsc-cli.js');
    const project = path.join(consumer, 'check-project');
    mkdirSync(path.join(project, 'src'), { recursive: true });
    writeFileSync(path.join(project, 'tsconfig.json'), JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', lib: ['ES2022', 'DOM'], strict: true, skipLibCheck: true, noEmit: true },
        include: ['src']
    }, null, 4));
    writeFileSync(path.join(project, 'src', 'Greeting.azeroth'), 'export default component Greeting(props: { name: string })\n{\n    <p>Hello { props.name }</p>\n}\n');
    const check = (call) =>
    {
        writeFileSync(path.join(project, 'src', 'main.ts'), `import Greeting from './Greeting.azeroth';\n\nexport const node = ${ call };\n`);
        return spawnSync(process.execPath, [checker], { cwd: project, encoding: 'utf8' });
    };
    const clean = check("Greeting({ name: 'smoke' })");
    if (clean.status !== 0)
    {
        throw new Error(`azeroth-tsc failed on a clean project (exit ${ clean.status }):\n${ clean.stdout }${ clean.stderr }`);
    }
    const seeded = check('Greeting({ name: 1 })');
    if (seeded.status !== 1 || !/src\/main\.ts\(3,\d+\): error TS2322:/.test(seeded.stdout))
    {
        throw new Error(`azeroth-tsc missed a seeded type error (exit ${ seeded.status }):\n${ seeded.stdout }${ seeded.stderr }`);
    }
    console.log('azeroth-tsc OK: a clean project passes and a seeded type error fails');

    // Only the TypeScript 7 parser can tell that the slash after `}!` divides, so the markup after it is found only
    // when its native server, started from this install's platform package, answers.
    const projection = `
import { generateVirtualCode } from '@azerothjs/compiler';
const source = [
    'export default component Later()',
    '{',
    '    let a = 1;',
    "    const f = function () { return 1; }! / 2; const s = '/';",
    '    <p>{ s }</p>',
    '}',
    ''
].join(String.fromCharCode(10));
const { code } = generateVirtualCode(source);
if (!code.includes("h('p'"))
{
    throw new Error('the markup was not found: ' + code);
}
console.log('projection OK: markup that only the TypeScript 7 parser can find is lowered');
`;
    writeFileSync(path.join(consumer, 'projection.mjs'), projection);
    run('node projection.mjs', consumer);

    // The code inside a component is read by the same parser: an array hole in a handler binds nothing and the state
    // read beside it is still rewritten, and a destructured prop default reads the prop. generateModule is internal, so
    // it is imported from the installed dist by path, as the checker is above.
    const lowering = `
import { generateModule } from './node_modules/@azerothjs/compiler/dist/codegen.js';
const source = [
    "export default component Pairs({ label = 'none' }: { label?: string })",
    '{',
    '    state pair = [1, 2];',
    '    function take()',
    '    {',
    '        const [, second] = pair;',
    '        console.log(second);',
    '    }',
    '    <button onClick={ take }>{ label }</button>',
    '}',
    ''
].join(String.fromCharCode(10));
const { code } = generateModule(source, 'pairs.azeroth');
for (const expected of ['const [, second] = pair();', "props.label ?? ('none')"])
{
    if (!code.includes(expected))
    {
        throw new Error('the lowered component lacks ' + expected + ': ' + code);
    }
}
console.log('lowering OK: an array hole in a handler and a prop default');
`;
    writeFileSync(path.join(consumer, 'lowering.mjs'), lowering);
    run('node lowering.mjs', consumer);

    // The type check runs on the TypeScript 7.1 the compiler depends on, never on the TypeScript 6 this install also
    // holds for azeroth-tsc. The canaries report only when lib.dom and the installed azerothjs types are read.
    mkdirSync(path.join(consumer, 'typecheck'));
    writeFileSync(path.join(consumer, 'typecheck', 'Badge.azeroth'), 'export component Badge(props: { count: number })\n{\n    <span>{ props.count }</span>\n}\n');
    const typecheck = `
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
const loaded = new Set();
registerHooks({
    load(url, context, next)
    {
        for (const name of ['typescript7', 'typescript'])
        {
            if (url.includes('/node_modules/' + name + '/'))
            {
                loaded.add(name);
            }
        }
        return next(url, context);
    }
});
const { typeCheckModuleTS, createIncrementalChecker } = await import('@azerothjs/compiler');
const lines = (...rows) => rows.join(String.fromCharCode(10));
const found = (source, findings) => findings.map((f) => f.code + ' ' + source.slice(f.start, f.end)).join(', ');
const expect = (label, got, want) =>
{
    if (got !== want)
    {
        throw new Error(label + ': got [' + got + '], want [' + want + ']');
    }
};
const fileName = fileURLToPath(new URL('./typecheck/App.azeroth', import.meta.url));
const clean = lines('component C', '{', '    <p>x</p>', '}');
expect('a clean component', found(clean, typeCheckModuleTS(clean, { fileName })), '');
const handler = lines('component C', '{', '    state count = 0;', '    <button onClick={ count }>x</button>', '}');
expect('a number handler', found(handler, typeCheckModuleTS(handler, { fileName })), 'azeroth/handler-type count');
const keyboard = 'component C { <button onClick={ (e: KeyboardEvent) => e.key }>x</button> }';
expect('the lib.dom canary', found(keyboard, typeCheckModuleTS(keyboard, { fileName })), 'azeroth/handler-type (e: KeyboardEvent) => e.key');
const show = lines("import { Show } from 'azerothjs';", 'component C { <Show>x</Show> }');
expect('the azerothjs canary', found(show, typeCheckModuleTS(show, { fileName })), 'azeroth/prop-missing <Show');
const app = lines("import { Badge } from './Badge.azeroth';", 'component App', '{', "    <Badge count={ 'x' } />", '}');
const checker = createIncrementalChecker();
expect('a prop read from a dependency on disk', found(app, checker.check(fileName, app)), 'azeroth/prop-type count');
checker.dispose();
if (!loaded.has('typescript7') || loaded.has('typescript'))
{
    throw new Error('the type check loaded ' + [...loaded].join(', '));
}
console.log('type check OK: TypeScript 7.1 alone, canaries, a dependency on disk, dispose');
`;
    writeFileSync(path.join(consumer, 'typecheck.mjs'), typecheck);
    run('node typecheck.mjs', consumer);

    // No installed file may reference a sourcemap: the tarballs exclude
    // `dist/**/*.map`, so ANY surviving `sourceMappingURL` comment is a dangling
    // reference that consumer tooling (vitest stack mapping, editors) chases into
    // ENOENT errors on every run. The publish-time strip lives in tsc7.mjs; this
    // is the gate that keeps it honest against the real packed artifact.
    let scannedFiles = 0;
    const dangling = [];
    const scanForMapRefs = (dir, packageName) =>
    {
        for (const entry of readdirSync(dir, { withFileTypes: true }))
        {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory())
            {
                scanForMapRefs(full, packageName);
            }
            else if (/\.(js|cjs|mjs|ts|cts|mts)$/.test(entry.name))
            {
                scannedFiles++;
                if (/^\/\/# sourceMappingURL=/m.test(readFileSync(full, 'utf8')))
                {
                    dangling.push(`${ packageName }: ${ path.relative(dir, full) || entry.name }`);
                }
            }
        }
    };
    for (const dir of installed)
    {
        const manifestPath = path.join(dir, 'package.json');
        if (!existsSync(manifestPath))
        {
            continue;
        }
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        scanForMapRefs(dir, manifest.name);
    }
    if (scannedFiles === 0)
    {
        throw new Error('no files were scanned for sourcemap references - the installed package walk found none');
    }
    if (dangling.length > 0)
    {
        throw new Error(`dangling sourceMappingURL references ship in: ${ dangling.slice(0, 8).join(', ') }${ dangling.length > 8 ? ` and ${ dangling.length - 8 } more` : '' }`);
    }
    console.log(`sourcemap references OK: none across ${ scannedFiles } shipped files`);

    console.log('\nsmoke: published artifacts install, resolve, and import correctly.');
}
finally
{
    rmSync(work, { recursive: true, force: true });
}
