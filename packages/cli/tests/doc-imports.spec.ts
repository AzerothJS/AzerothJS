// @vitest-environment node
//
// A code sample's import is the first line a reader copies, so every name a document imports from
// one of our packages must exist there. The devtools README went on importing `createAgent` for two
// majors after 2.0 stopped exporting it. Types count too, so this reads the entry points with
// TypeScript instead of importing them; it needs no build.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PACKAGES = join(ROOT, 'packages');

/** Every published specifier and the source file behind it, from the packages' own export maps. */
function entries(): Map<string, string>
{
    const found = new Map<string, string>();
    for (const folder of readdirSync(PACKAGES))
    {
        const manifest = JSON.parse(readFileSync(join(PACKAGES, folder, 'package.json'), 'utf8')) as {
            name: string;
            exports: Record<string, string | { types: string }>;
        };
        for (const [subpath, target] of Object.entries(manifest.exports))
        {
            if (typeof target !== 'string')
            {
                const source = target.types.replace('./dist/', './src/').replace('.d.ts', '.ts');
                found.set(manifest.name + subpath.slice(1), join(PACKAGES, folder, source));
            }
        }
    }
    return found;
}

/** Every Markdown file a reader is pointed at; the changelog quotes APIs that are gone on purpose. */
function documents(): string[]
{
    const markdownIn = (dir: string): string[] => (existsSync(dir)
        ? readdirSync(dir).filter((name) => name.endsWith('.md') && name !== 'CHANGELOG.md').map((name) => join(dir, name))
        : []);
    return [ROOT, ...readdirSync(PACKAGES).flatMap((folder) => [join(PACKAGES, folder), join(PACKAGES, folder, 'docs')])]
        .flatMap(markdownIn);
}

describe('documentation imports', () =>
{
    it('every name a code sample imports is exported by that entry point', () =>
    {
        const files = entries();
        const program = ts.createProgram([...files.values()], {
            noLib: true,
            types: [],
            module: ts.ModuleKind.ESNext,
            moduleResolution: ts.ModuleResolutionKind.Bundler,
            allowImportingTsExtensions: true,
            noEmit: true
        });
        const checker = program.getTypeChecker();
        const exported = new Map([...files].map(([specifier, file]) =>
        {
            const symbol = checker.getSymbolAtLocation(program.getSourceFile(file) as ts.SourceFile);
            return [specifier, new Set(symbol === undefined ? [] : checker.getExportsOfModule(symbol).map((entry) => entry.name))];
        }));

        let checked = 0;
        const problems: string[] = [];
        for (const file of documents())
        {
            const text = readFileSync(file, 'utf8');
            for (const [, code] of text.matchAll(/```(?:ts|tsx|js|azeroth)\n([\s\S]*?)```/g))
            {
                for (const [, names, specifier] of (code as string).matchAll(/import\s+(?:type\s+)?(?:\w+\s*,\s*)?\{([^}]+)\}\s*from\s*'((?:@azerothjs\/|azerothjs)[^']*)'/g))
                {
                    const available = exported.get(specifier as string);
                    for (const name of (names as string).split(',').map((part) => part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]).filter(Boolean))
                    {
                        checked++;
                        if (available?.has(name as string) !== true)
                        {
                            problems.push(`${ relative(ROOT, file) }: '${ name }' from '${ specifier }'`);
                        }
                    }
                }
            }
        }

        // Counted, so a change to the documents' format cannot turn this into a check of nothing.
        expect(checked).toBeGreaterThan(100);
        expect(problems).toEqual([]);
    }, 60_000);
});
