// @vitest-environment node
//
// Parentheses nested far deeper than any real source. TypeScript 7 parses them; what an entry point does next depends on
// the compiler's own recursive walkers and the stack it runs on. The depth is well past where the stack runs out in
// every configuration measured, and each row records only the outcome, so a change to it is seen.
import { describe, it, expect } from 'vitest';
import { generateModule } from '../src/codegen.ts';
import { generateVirtualCode } from '../src/project.ts';
import { diagnoseModule } from '../src/diagnostics.ts';

const DEPTH = 20_000;
const nested = `${ '('.repeat(DEPTH) }1${ ')'.repeat(DEPTH) }`;
const HOLE = `export component C()\n{\n    <p>{ ${ nested } }</p>\n}\n`;
const DECLARATION = `export component C()\n{\n    state x = ${ nested };\n    <p>{ x }</p>\n}\n`;

const outcome = (run: () => unknown): string =>
{
    try
    {
        run();
        return 'returns';
    }
    catch (error)
    {
        return error instanceof RangeError ? 'RangeError' : `throws ${ (error as Error).name }`;
    }
};

describe(`parentheses nested ${ DEPTH } deep`, () =>
{
    it('run generateModule out of stack, in a markup hole and in a declaration', () =>
    {
        expect(outcome(() => generateModule(HOLE, 'c.azeroth'))).toBe('RangeError');
        expect(outcome(() => generateModule(DECLARATION, 'c.azeroth'))).toBe('RangeError');
    });

    it('project with generateVirtualCode', () =>
    {
        expect(outcome(() => generateVirtualCode(HOLE))).toBe('returns');
        expect(outcome(() => generateVirtualCode(DECLARATION))).toBe('returns');
    });

    it('run diagnoseModule out of stack in a markup hole and not in a declaration', () =>
    {
        expect(outcome(() => diagnoseModule(HOLE))).toBe('RangeError');
        expect(outcome(() => diagnoseModule(DECLARATION))).toBe('returns');
    });
});
