// @vitest-environment node
//
// A symbol declared in a `.ts` file and used inside a `.azeroth` component must type-check exactly as
// it would between two `.ts` files, so violating the imported contract is a diagnostic in the
// `.azeroth` file. Guarded against an on-disk `helpers.ts` (see fixtures/cross-file/).

import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { AzerothChecker } from '../../../src/check/checker.ts';
import { pathToUri } from '../../../src/check/uri.ts';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'cross-file');
const tsconfig = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'tsconfig.json');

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

function open(source = CONSUMER): { checker: AzerothChecker; uri: string }
{
    const checker = new AzerothChecker(dir, tsconfig);
    const uri = pathToUri(path.join(dir, 'Consumer.azeroth'));
    checker.didChange(uri, source);
    return { checker, uri };
}

describe('cross-file .ts <-> .azeroth checking', () =>
{
    it('checks the clean component without a diagnostic', () =>
    {
        const { checker, uri } = open();
        expect(checker.getDiagnostics(uri).filter((d) => d.severity === 1)).toEqual([]);
    });

    it('reports a cross-file type error when the imported contract is violated', () =>
    {
        // `greet` takes a `User`; passing a number must surface on the call in the `.azeroth` file.
        const bad = CONSUMER.replace('greet(current)', 'greet(123)');
        const { checker, uri } = open(bad);
        const argument = checker.getDiagnostics(uri).find((d) => d.code === 2345);
        expect(argument?.message).toContain("'number'");
        expect(argument?.range.start).toEqual({ line: 5, character: bad.split('\n')[5]!.indexOf('123') });
    });
});
