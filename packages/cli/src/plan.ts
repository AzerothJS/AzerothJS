/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * Command planning.
 *
 * Every orchestrating command computes a Plan - the exact child invocations it would
 * run - before anything executes. `--print` prints the plan and exits; the runner
 * executes it unchanged. One honest data structure keeps the CLI transparent: there is
 * nothing the CLI does that its plan does not show.
 *
 * Children are always `node <absolute script path>` (or node running its own --watch) -
 * never a cmd shim, never shell:true - so the Windows argument-quoting class of bug
 * (DEP0190) is unrepresentable by construction. Tools are resolved from the PROJECT's
 * own node_modules by walking up the directory tree: the CLI orchestrates the versions
 * the user installed, it ships none of its own.
 */

import { existsSync, readdirSync, type Dirent } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import type { BackendProject, FrontendProject, FullstackProject, Project } from './detect.ts';

/** One child invocation: node runs `script` (or its own args when script is null). */
export interface Step
{
    /** Output prefix and heading label ([web], [api], [api build]). */
    label: string;

    /** Working directory the child runs in (absolute). */
    cwd: string;

    /** Absolute path of the JS entry node executes; null when node runs its own args (--watch). */
    script: string | null;

    /** Arguments after the script (or after node itself when script is null). */
    args: string[];

    /** Watcher that runs until killed (dev) vs a step that must exit 0 (check/build/test). */
    longRunning: boolean;

    /** The runner delays this step until the file exists (tsc -w first-emit gate); absolute. */
    waitForFile: string | null;
}

/**
 * One human note about the plan. `warn` is for a note the developer has to see in the live
 * dev frame (a step the plan deliberately dropped); `info` is the rest.
 */
export interface PlanNote
{
    level: 'info' | 'warn';
    text: string;
}

/** What one command will run: the ordered steps plus the human notes explaining any gaps. */
export interface Plan
{
    command: 'dev' | 'check' | 'build' | 'test';
    steps: Step[];

    /** Human notes printed before execution - skipped gates, "no build step needed", etc. */
    notes: PlanNote[];
}

/** A plan could not be assembled (a required tool is not installed). Exit code 1 territory. */
export class PlanError extends Error
{
    constructor(message: string)
    {
        super(message);
        this.name = 'PlanError';
    }
}

const VITE = 'vite/bin/vite.js';
const TSC = 'typescript/bin/tsc';
const ESLINT = 'eslint/bin/eslint.js';
const AZEROTH_TSC = '@azerothjs/compiler/dist/check/tsc-cli.js';
const VITEST = 'vitest/vitest.mjs';
const KIT_PRERENDER = '@azerothjs/kit/dist/prerender-cli.js';

/** The application's server entry, relative to its root - the same name `@azerothjs/kit/dev/entry` owns. */
export const KIT_SSR_ENTRY = 'src/entry.server.ts';

const ESLINT_CONFIGS = ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts', 'eslint.config.mts'];

/**
 * Resolves a script under some node_modules by walking up from `fromDir` - the same
 * lookup node itself performs, minus the exports-map gatekeeping that blocks
 * `require.resolve` on bin files most packages do not export.
 */
export function resolveTool(fromDir: string, relPath: string): string | null
{
    let dir = resolve(fromDir);
    for (;;)
    {
        const candidate = join(dir, 'node_modules', relPath);
        if (existsSync(candidate))
        {
            return candidate;
        }
        const parent = dirname(dir);
        if (parent === dir)
        {
            return null;
        }
        dir = parent;
    }
}

function need(fromDir: string, relPath: string, what: string): string
{
    const found = resolveTool(fromDir, relPath);
    if (found === null)
    {
        throw new PlanError(`${ what } is not installed - looked for node_modules/${ relPath } from ${ fromDir } upward`);
    }
    return found;
}

function step(partial: Omit<Step, 'waitForFile'> & { waitForFile?: string }): Step
{
    return { waitForFile: null, ...partial };
}

function devServerSteps(server: BackendProject, label: string): Step[]
{
    if (server.build === 'native')
    {
        return [step({ label, cwd: server.dir, script: null, args: ['--watch', '--watch-preserve-output', server.entry], longRunning: true })];
    }
    const tsc = need(server.dir, TSC, 'typescript (the server uses decorators, so tsc must emit before node can run it)');
    const builtEntry = server.builtEntry ?? 'dist/main.js';
    return [
        // --pretty holds tsc's colored diagnostics under the conductor's pipe (tsc
        // checks isTTY itself and would degrade to plain; FORCE_COLOR means nothing to it).
        step({ label: `${ label } build`, cwd: server.dir, script: tsc, args: ['-w', '--pretty', '--preserveWatchOutput', '-p', 'tsconfig.json'], longRunning: true }),
        step({
            label,
            cwd: server.dir,
            script: null,
            // --watch-preserve-output: the conductor owns the frame; a child must not
            // reset the terminal (node emits ESC c before each restart otherwise).
            args: ['--watch', '--watch-preserve-output', builtEntry],
            longRunning: true,
            waitForFile: join(server.dir, builtEntry)
        })
    ];
}

function devWebStep(app: FrontendProject, label: string): Step
{
    const vite = need(app.dir, VITE, 'vite');
    return step({ label, cwd: app.dir, script: vite, args: [], longRunning: true });
}

/**
 * The dev conductor's plan: watchers for every half the shape has, in start order
 * (a built backend's tsc first, its node --watch gated on the first emit, vite last).
 *
 * A fullstack root whose manifest declares `"azeroth": { "dev": "server" }` runs the server
 * half ALONE: that half serves the pages, the api and HMR on one origin, with vite inside it.
 * The dropped web step is a warn note, never a silent subtraction.
 *
 * @throws PlanError when a required tool (vite, tsc) is not installed in the project.
 */
export function planDev(project: FrontendProject | BackendProject | FullstackProject): Plan
{
    switch (project.kind)
    {
        case 'frontend':
            return { command: 'dev', steps: [devWebStep(project, 'web')], notes: [{ level: 'info', text: 'frontend project: this is vite, verbatim' }] };
        case 'backend':
            return {
                command: 'dev',
                steps: devServerSteps(project, 'api'),
                notes: [{
                    level: 'info',
                    text: project.build === 'native'
                        ? 'native backend: node runs the TypeScript source directly'
                        : 'built backend (decorators): tsc watches, node --watch follows the emitted output'
                }]
            };
        case 'fullstack':
        {
            if (project.azeroth === 'server')
            {
                // A presence check, not a resolution the plan uses: the session loads the copy
                // @azerothjs/kit resolves, which in a workspace is the hoisted one this finds.
                need(project.server.dir, VITE, 'vite (the dev session loads the copy @azerothjs/kit resolves)');
                return {
                    command: 'dev',
                    steps: devServerSteps(project.server, 'api'),
                    notes: [{ level: 'warn', text: 'the web step is dropped: the server half serves the pages and vite runs inside it, one origin' }]
                };
            }
            const notes: PlanNote[] = [];
            if (project.azeroth === 'no-manifest')
            {
                notes.push({ level: 'info', text: 'no root manifest declares "azeroth": { "dev": "server" }, so the web step stays (halves resolved through --app/--server cannot declare it)' });
            }
            return {
                command: 'dev',
                steps: [...devServerSteps(project.server, 'api'), devWebStep(project.app, 'web')],
                notes
            };
        }
    }
}

/** True when `dir` holds a `.azeroth` file outside node_modules, dist and dot-directories. */
function hasAzerothSource(dir: string): boolean
{
    const pending = [dir];
    for (let current = pending.pop(); current !== undefined; current = pending.pop())
    {
        let entries: Dirent[];
        try
        {
            entries = readdirSync(current, { withFileTypes: true });
        }
        catch
        {
            continue;
        }
        for (const entry of entries)
        {
            if (entry.isFile() && entry.name.endsWith('.azeroth'))
            {
                return true;
            }
            if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules' && entry.name !== 'dist')
            {
                pending.push(join(current, entry.name));
            }
        }
    }
    return false;
}

function checkSteps(dir: string, label: string, shape: 'frontend' | 'backend', notes: PlanNote[]): Step[]
{
    const steps: Step[] = [];
    if (shape === 'frontend')
    {
        const azTsc = resolveTool(dir, AZEROTH_TSC);
        if (azTsc !== null)
        {
            steps.push(step({ label: `${ label } typecheck`, cwd: dir, script: azTsc, args: [], longRunning: false }));
        }
        else if (hasAzerothSource(dir))
        {
            throw new PlanError(`${ label }: azeroth-tsc is not installed, so the .azeroth files cannot be type-checked - add @azerothjs/compiler as a devDependency`);
        }
        else
        {
            notes.push({ level: 'info', text: `${ label }: azeroth-tsc not installed (add @azerothjs/compiler as a devDependency) - typecheck skipped` });
        }
    }
    else
    {
        const tsc = resolveTool(dir, TSC);
        if (tsc !== null)
        {
            steps.push(step({ label: `${ label } typecheck`, cwd: dir, script: tsc, args: ['--noEmit', '-p', 'tsconfig.json'], longRunning: false }));
        }
        else
        {
            notes.push({ level: 'info', text: `${ label }: typescript not installed - typecheck skipped` });
        }
    }

    const hasEslintConfig = ESLINT_CONFIGS.some((name) => existsSync(join(dir, name)));
    const eslint = hasEslintConfig ? resolveTool(dir, ESLINT) : null;
    if (eslint !== null)
    {
        steps.push(step({ label: `${ label } lint`, cwd: dir, script: eslint, args: ['.'], longRunning: false }));
    }
    else if (hasEslintConfig)
    {
        notes.push({ level: 'info', text: `${ label }: eslint.config.* exists but eslint is not installed - lint skipped` });
    }
    return steps;
}

/** One `vitest run` per half that has vitest installed; a half without it is a note, not a failure. */
export function planTest(project: FrontendProject | BackendProject | FullstackProject): Plan
{
    const notes: PlanNote[] = [];
    const testStep = (dir: string, label: string): Step[] =>
    {
        const vitest = resolveTool(dir, VITEST);
        if (vitest === null)
        {
            notes.push({ level: 'info', text: `${ label }: vitest not installed - tests skipped` });
            return [];
        }
        return [step({ label: `${ label } test`, cwd: dir, script: vitest, args: ['run'], longRunning: false })];
    };
    switch (project.kind)
    {
        case 'frontend':
            return { command: 'test', steps: testStep(project.dir, 'web'), notes };
        case 'backend':
            return { command: 'test', steps: testStep(project.dir, 'api'), notes };
        case 'fullstack':
            return {
                command: 'test',
                steps: [...testStep(project.server.dir, 'api'), ...testStep(project.app.dir, 'web')],
                notes
            };
    }
}

/**
 * Every quality gate the project's shape demands - azeroth-tsc for a frontend,
 * `tsc --noEmit` for a backend, eslint wherever a config exists; a fullstack app
 * checks its server half first (fail-fast on the cheaper gate). A missing tool is
 * never a silent skip: it becomes a printed note, or a PlanError when a frontend's
 * `.azeroth` files would go unchecked.
 *
 * @throws PlanError when a frontend has `.azeroth` files and azeroth-tsc is not installed.
 */
export function planCheck(project: FrontendProject | BackendProject | FullstackProject): Plan
{
    const notes: PlanNote[] = [];
    switch (project.kind)
    {
        case 'frontend':
            return { command: 'check', steps: checkSteps(project.dir, 'web', 'frontend', notes), notes };
        case 'backend':
            return { command: 'check', steps: checkSteps(project.dir, 'api', 'backend', notes), notes };
        case 'fullstack':
            return {
                command: 'check',
                steps: [
                    ...checkSteps(project.server.dir, 'api', 'backend', notes),
                    ...checkSteps(project.app.dir, 'web', 'frontend', notes)
                ],
                notes
            };
    }
}

/**
 * Deployable artifacts in dependency order (server before client). A NATIVE backend
 * deliberately produces zero steps - Node >= 22 runs the TypeScript source, and the
 * plan's note says so rather than inventing a build to look busy.
 *
 * @throws PlanError when a required tool is not installed in the project.
 */
export function planBuild(project: FrontendProject | BackendProject | FullstackProject): Plan
{
    switch (project.kind)
    {
        case 'frontend':
        {
            const notes: PlanNote[] = [];
            return { command: 'build', steps: webBuildSteps(project.dir, 'web', notes), notes };
        }
        case 'backend':
            return buildServerPlan(project);
        case 'fullstack':
        {
            const server = buildServerPlan(project.server);
            return {
                command: 'build',
                steps: [
                    ...server.steps,
                    ...webBuildSteps(project.app.dir, 'web', server.notes)
                ],
                notes: server.notes
            };
        }
    }
}

/**
 * The web half's build. Detection-first, like everything else here: a project with
 * `src/entry.server.ts` and `@azerothjs/kit` installed is a kit app, so the client
 * build is followed by the SSR bundle and the static prerender pass - the kit's
 * three-step production build under the one `azeroth build` the templates wire.
 */
function webBuildSteps(dir: string, label: string, notes: PlanNote[]): Step[]
{
    const vite = need(dir, VITE, 'vite');
    const client = step({ label, cwd: dir, script: vite, args: ['build'], longRunning: false });
    if (!existsSync(join(dir, KIT_SSR_ENTRY)))
    {
        return [client];
    }
    const prerender = resolveTool(dir, KIT_PRERENDER);
    if (prerender === null)
    {
        notes.push({ level: 'info', text: `${ label }: ${ KIT_SSR_ENTRY } found but @azerothjs/kit is not installed - skipping the SSR build and prerender pass` });
        return [client];
    }
    return [
        client,
        step({ label: `${ label } ssr`, cwd: dir, script: vite, args: ['build', '--ssr', KIT_SSR_ENTRY, '--outDir', 'dist-server'], longRunning: false }),
        step({ label: `${ label } prerender`, cwd: dir, script: prerender, args: [], longRunning: false })
    ];
}

function buildServerPlan(server: BackendProject): Plan
{
    if (server.build === 'native')
    {
        return {
            command: 'build',
            steps: [],
            notes: [{ level: 'info', text: 'api: no build step - Node >= 24 runs the TypeScript source natively; deploy src/ as-is' }]
        };
    }
    const tsc = need(server.dir, TSC, 'typescript');
    return {
        command: 'build',
        steps: [step({ label: 'api', cwd: server.dir, script: tsc, args: ['-p', 'tsconfig.json'], longRunning: false })],
        notes: []
    };
}

/** One copy-pasteable line per step - what --print shows and headings echo. */
export function formatStep(step: Step): string
{
    const argv = step.script === null ? ['node', ...step.args] : ['node', step.script, ...step.args];
    return `[${ step.label }] cd ${ step.cwd } && ${ argv.join(' ') }`
        + (step.waitForFile === null ? '' : `   (starts after ${ step.waitForFile } exists)`);
}

/** Guard shared by the runnable commands: narrows Project to the shapes plans accept. */
export function isRunnable(project: Project): project is FrontendProject | BackendProject | FullstackProject
{
    return project.kind === 'frontend' || project.kind === 'backend' || project.kind === 'fullstack';
}
