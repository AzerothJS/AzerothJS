// azeroth info names what a bug report needs: above all both TypeScript versions, the project's own and the one its
// components are checked with, which the compiler depends on and the project does not list.

import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { detectProject } from '../src/detect.ts';
import { renderInfo } from '../src/info.ts';
import { cleanup, makeRoot, packageJson, write } from './fixtures.ts';

let root: string;

beforeEach(() =>
{
    root = makeRoot();
});

afterEach(() =>
{
    cleanup(root);
});

const manifest = (name: string, version: string): string => JSON.stringify({ name, version });

/** The version lines under the shape, each as its name and what follows it. */
const versions = (deps: Record<string, string>): string[] =>
{
    write(root, 'package.json', packageJson(deps));
    write(root, 'vite.config.ts', 'export default {};\n');
    return renderInfo(detectProject(root, { app: null, server: null }), '9.9.9').split('\n').slice(3).map((line) => line.trim().replace(/ {2,}/g, ' = '));
};

describe('azeroth info', () =>
{
    it('names what is installed, or what was declared and is not', () =>
    {
        write(root, 'node_modules/azerothjs/package.json', manifest('azerothjs', '3.0.1'));
        write(root, 'node_modules/typescript/package.json', manifest('typescript', '7.2.0'));
        expect(versions({ azerothjs: '^3.0.0', vite: '^8.0.0', typescript: '^7.0.0' })).toEqual(['azerothjs = 3.0.1', 'vite = ^8.0.0 (declared, not installed)', 'typescript = 7.2.0']);
    });

    it('names the TypeScript that checks components beside the project\'s own', () =>
    {
        write(root, 'node_modules/@azerothjs/compiler/package.json', manifest('@azerothjs/compiler', '3.0.1'));
        write(root, 'node_modules/typescript/package.json', manifest('typescript', '7.2.0'));
        write(root, 'node_modules/@azerothjs/compiler/node_modules/typescript/package.json', manifest('typescript', '7.1.2'));
        expect(versions({ '@azerothjs/compiler': '^3.0.0', typescript: '^7.0.0' })).toEqual(['@azerothjs/compiler = 3.0.1', 'typescript for .azeroth files = 7.1.2', 'typescript = 7.2.0']);
    });

    it('names one TypeScript for both where the compiler shares the project\'s', () =>
    {
        write(root, 'node_modules/@azerothjs/compiler/package.json', manifest('@azerothjs/compiler', '3.0.1'));
        write(root, 'node_modules/typescript/package.json', manifest('typescript', '7.1.2'));
        expect(versions({ '@azerothjs/compiler': '^3.0.0', typescript: '^7.0.0' })).toEqual(['@azerothjs/compiler = 3.0.1', 'typescript for .azeroth files = 7.1.2', 'typescript = 7.1.2']);
    });

    it('finds it from where a linked compiler lies', () =>
    {
        // As pnpm installs: the compiler's dependencies are beside its real folder, not beside the link.
        write(root, 'store/compiler/node_modules/@azerothjs/compiler/package.json', manifest('@azerothjs/compiler', '3.0.1'));
        write(root, 'store/compiler/node_modules/typescript/package.json', manifest('typescript', '7.1.2'));
        mkdirSync(join(root, 'node_modules', '@azerothjs'), { recursive: true });
        symlinkSync(join(root, 'store', 'compiler', 'node_modules', '@azerothjs', 'compiler'), join(root, 'node_modules', '@azerothjs', 'compiler'), 'junction');
        expect(versions({ '@azerothjs/compiler': '^3.0.0' })).toEqual(['@azerothjs/compiler = 3.0.1', 'typescript for .azeroth files = 7.1.2']);
    });

    it('says nothing of it where the compiler is not installed', () =>
    {
        expect(versions({ '@azerothjs/compiler': '^3.0.0' })).toEqual(['@azerothjs/compiler = ^3.0.0 (declared, not installed)']);
    });
});
