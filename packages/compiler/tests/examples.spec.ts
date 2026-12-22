// @vitest-environment node
//
// Smoke coverage for the repository's `examples/*.azeroth`, which are not published: each must compile
// (generateModule) and type-check (typeCheckModuleTS) cleanly. This is also the regression guard for the
// Showcase, which exercises real component parameters end-to-end. typeCheckModuleTS reports only the
// prop, handler and ref codes it enforces, so azeroth-tsc also checks the examples as one project.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { generateModule } from '../src/codegen.ts';
import { typeCheckModuleTS } from '../src/typecheck-ts.ts';
import { runTsc } from '../src/check/tsc.ts';

const examplesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'examples');
const examples = readdirSync(examplesDir).filter(f => f.endsWith('.azeroth'));

describe('examples/*.azeroth compile and type-check', () =>
{
    it('finds the examples', () =>
    {
        expect(examples.length).toBeGreaterThan(0);
    });

    for (const file of examples)
    {
        it(`compiles ${ file }`, () =>
        {
            const fileName = path.join(examplesDir, file);
            const src = readFileSync(fileName, 'utf8');
            expect(() => generateModule(src)).not.toThrow();
            // The real path, not the default virtual one: module resolution walks UP from it, so
            // `azerothjs` resolves and the imported types exist. Checked virtually, every
            // cross-module error this guard is for resolves to `any` and the check passes empty.
            expect(typeCheckModuleTS(src, { fileName })).toEqual([]);
        });
    }

    it('type-check as one project with azeroth-tsc', { timeout: 60_000 }, () =>
    {
        // The config sits outside examples/ and names its components alone, so no .ts file joins the program.
        const configDir = mkdtempSync(path.join(tmpdir(), 'azeroth-examples-'));
        try
        {
            const project = path.join(configDir, 'tsconfig.json');
            writeFileSync(project, JSON.stringify({
                compilerOptions: { strict: true, noEmit: true, skipLibCheck: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler' },
                include: [path.join(examplesDir, '**', '*.azeroth').replace(/\\/g, '/')]
            }));
            const chunks: string[] = [];
            const result = runTsc({ cwd: examplesDir, project, write: (text) =>
            {
                chunks.push(text);
            } });
            expect(chunks.join('')).toContain(`Checked ${ examples.length } file(s) (${ examples.length } .azeroth, 0 .ts); no type errors.`);
            expect(result).toMatchObject({ errorCount: 0, fileCount: examples.length });
        }
        finally
        {
            rmSync(configDir, { recursive: true, force: true });
        }
    });
});
