// @vitest-environment node
//
// `process` is a Node global. A browser that loads the published modules directly has none, and
// neither do some edge runtimes, so one unguarded read at module level stops the package from
// loading at all. A bundler hides that by replacing the token, which is how one shipped in 2.1.0.
//
// A CHILD PROCESS, because the global has to be gone before the first module is evaluated.
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const load = (entry: string): { status: number | null; output: string } =>
{
    const url = new URL(entry, import.meta.url).href;
    const script = [
        'const say = console.log;',
        'delete globalThis.process;',
        `const module = await import(${ JSON.stringify(url) });`,
        "say(typeof globalThis.process, Object.keys(module).length > 0 ? 'LOADED' : 'EMPTY');"
    ].join('\n');
    const run = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { encoding: 'utf8' });
    return { status: run.status, output: run.stdout + run.stderr };
};

describe('the runtime loads where there is no process global', () =>
{
    it.each(['../src/index.ts', '../src/internal.ts', '../src/semantics.ts'])('%s', (entry) =>
    {
        const { status, output } = load(entry);

        expect(output).toContain('undefined LOADED');
        expect(status).toBe(0);
    });
});
