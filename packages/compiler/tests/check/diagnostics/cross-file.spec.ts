// @vitest-environment node
//
// A symbol declared in a `.ts` file and used inside a `.azeroth` component must type-check exactly as
// it would between two `.ts` files, so violating the imported contract is a diagnostic in the
// `.azeroth` file. Guarded against an on-disk `helpers.ts` (see fixtures/cross-file/).

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { OnDisk, STRICT } from '../on-disk.ts';

const project = new OnDisk(STRICT, { 'helpers.ts': readFileSync(new URL('./fixtures/cross-file/helpers.ts', import.meta.url), 'utf8') });

// A component that imports `User`, `defaultUser` and `greet` from the sibling `.ts` module.
const CONSUMER = [
    'import { defaultUser, greet, type User } from \'./helpers\';', // 0
    '',                                                            // 1
    'export default component Consumer',                           // 2
    '{',                                                           // 3
    '    const current: User = defaultUser;',                      // 4
    '    const message: string = greet(current);',                // 5
    '    <div title={ message }>{ defaultUser.name }</div>',       // 6
    '}',                                                           // 7
    ''
].join('\n');

describe('cross-file .ts <-> .azeroth checking', () =>
{
    it('checks the clean component without a diagnostic', () =>
    {
        expect(project.check('Consumer.azeroth', CONSUMER).filter((d) => d.severity === 1)).toEqual([]);
    });

    it('reports a cross-file type error when the imported contract is violated', () =>
    {
        // `greet` takes a `User`; passing a number must surface on the call in the `.azeroth` file.
        const bad = CONSUMER.replace('greet(current)', 'greet(123)');
        const argument = project.check('Consumer.azeroth', bad).find((d) => d.code === 2345);
        expect(argument?.message).toContain("'number'");
        expect(argument?.range.start).toEqual({ line: 5, character: bad.split('\n')[5]!.indexOf('123') });
    });
});
