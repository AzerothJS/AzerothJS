// @vitest-environment node
//
// A `style { ... }` section in the checker. The section projects to nothing, so no mapping covers
// it, and the diagnostics pipeline's rule for an unmapped region is "drop it": TypeScript says
// nothing about the stylesheet, while a `style` that is not a section stays ordinary code.

import { describe, it, expect } from 'vitest';
import { OnDisk } from '../on-disk.ts';

const project = new OnDisk();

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

describe('a style section in the checker', () =>
{
    it('produces no diagnostic anywhere inside it', () =>
    {
        const inside = project.check('Card.azeroth', SOURCE).filter((d) => d.range.start.line >= 1 && d.range.start.line <= 4);

        expect(inside, `TypeScript must not report on CSS: ${ JSON.stringify(inside) }`).toEqual([]);
    });

    it('says nothing about a `style` that is not a section', () =>
    {
        const found = project.check('Card.azeroth', 'const style = { pad: 1 };\n\nexport default component C\n{\n    <p style="color: red">{ style.pad }</p>\n}\n');

        expect(found.filter((d) => d.severity === 1)).toEqual([]);
    });
});
