// @vitest-environment node
//
// A `style { ... }` section in the checker. The section projects to nothing, so no mapping covers
// it, and the diagnostics pipeline's rule for an unmapped region is "drop it": TypeScript says
// nothing about the stylesheet, while a `style` that is not a section stays ordinary code.

import { describe, it, expect } from 'vitest';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { AzerothChecker } from '../../../src/check/checker.ts';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const tsconfig = path.join(fixtures, 'tsconfig.json');

const SOURCE = [
    'style',                            // 0
    '{',                                // 1
    '    .card { color: red; }',        // 2
    '    .card:hover { padding: 0 }',   // 3
    '}',                                // 4
    '',                                 // 5
    'export default component Card',    // 6
    '{',                                // 7
    '    <article class="card">x</article>', // 8
    '}',                                // 9
    ''
].join('\n');

/** A fresh checker with the module open, so no cross-test state can mask a failure. */
function open(source = SOURCE): { checker: AzerothChecker; uri: string }
{
    const checker = new AzerothChecker(fixtures, tsconfig);
    const uri = pathToFileURL(path.join(fixtures, 'Card.azeroth')).href;
    checker.didChange(uri, source);
    return { checker, uri };
}

describe('a style section in the checker', () =>
{
    it('produces no diagnostic anywhere inside it', () =>
    {
        const { checker, uri } = open();
        const inside = checker.getDiagnostics(uri).filter((d) => d.range.start.line >= 1 && d.range.start.line <= 4);

        expect(inside, `TypeScript must not report on CSS: ${ JSON.stringify(inside) }`).toEqual([]);
    });

    it('says nothing about a `style` that is not a section', () =>
    {
        const { checker, uri } = open(
            'const style = { pad: 1 };\n\nexport default component C\n{\n    <p style="color: red">{ style.pad }</p>\n}\n'
        );

        expect(checker.getDiagnostics(uri).filter((d) => d.severity === 1)).toEqual([]);
    });
});
