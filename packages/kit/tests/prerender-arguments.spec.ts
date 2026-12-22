// @vitest-environment node
//
// What the prerender binary says to an argument it does not take: one line that names it, the usage, and exit code 1.

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const bin = fileURLToPath(new URL('../dist/prerender-cli.js', import.meta.url));

describe('azeroth-kit-prerender', () =>
{
    it.each([
        ['an unknown flag', ['--locales', 'en,fa'], /^azeroth-kit-prerender: Unknown option '--locales'/],
        ['a stray argument', ['dist'], /^azeroth-kit-prerender: Unexpected argument 'dist'/],
        ['a flag without its value', ['--entry'], /^azeroth-kit-prerender: Option '--entry <value>' argument missing/]
    ])('names %s in a usage error, without a stack', (_what, args, message) =>
    {
        const { status, stdout, stderr } = spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8' });
        expect(status).toBe(1);
        expect(stdout).toBe('');
        expect(stderr).toMatch(message);
        expect(stderr.trim().split('\n').at(-1)).toBe('usage: azeroth-kit-prerender [--entry <server bundle>] [--client <vite dist>]');
        expect(stderr).not.toMatch(/^\s+at /m);
    });
});
