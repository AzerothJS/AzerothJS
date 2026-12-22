// @vitest-environment node
//
// The initial value of a typed `state` is checked as that of a plain variable with the same type, while a read before any
// write keeps the declared type: at run time the state may hold any value of it by then.
import { beforeAll, describe, it, expect } from 'vitest';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { AzerothChecker } from '../../../src/check/checker.ts';
import { typeCheckModuleTS } from '../../../src/typecheck-ts.ts';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const service = new AzerothChecker(fixtures, fileURLToPath(new URL('../../../../../tsconfig.json', import.meta.url)));
const uri = pathToFileURL(path.join(fixtures, 'TypedState.azeroth')).href;

const component = (body: string, markup = '<p>x</p>'): string => `interface User { name: string; age: number }
declare const user: User;
declare const names: readonly string[];
export component App<T extends { a: string }>({ given }: { given: T })
{
    ${ body }
    ${ markup }
    <i>{ String(given) + user.name + names.length }</i>
}
`;

/** Each error azeroth check reports, unused names aside: its message and the text it stands at. */
function errors(source: string): [string, string][]
{
    service.didChange(uri, source);
    const lines = source.split('\n');
    return service.getDiagnostics(uri).filter(({ code }) => typeof code === 'number' && code !== 6133)
        .map(({ message, range }) => [message, lines[range.start.line]!.slice(range.start.character, range.end.character)]);
}

// The first check starts TypeScript, which takes longer than a row may on a loaded machine.
beforeAll(() => void errors(component('')), 60_000);

const WRONG: [string, string][] = [
    ['User', '{}'],
    ['User', "{ name: 'x' }"],
    ['User', "{ name: 'x', age: 1, nick: 'y' }"],
    ['User', "{ name: 'x', age: 'y' }"],
    ['User', '1'],
    ['User | null', 'undefined'],
    ["'a' | 'b'", "'c'"],
    ['string[]', 'names'],
    ['[number, string]', '[1]'],
    ['() => number', "() => 'x'"],
    ['(user: User) => string', '(one) => one.nick'],
    ['Map<string, User>', 'new Map([[1, user]])'],
    ["T['a']", '5'],
    ['keyof T', '5']
];
const RIGHT: [string, string][] = [
    ['User', "{ name: 'x', age: 1 }"],
    ['User[]', '[]'],
    ['Map<string, Array<User>>', 'new Map()'],
    ['() => void', '() => { given; }'],
    ['() => number', '() => 1'],
    ['() => Promise<void>', 'async () => { await 0; }'],
    ['(user: User) => string', '(one) => one.name'],
    ["T['a']", 'given.a'],
    ['{ view: Node; count: number }', '{ view: <b>one, two</b>, count: 7 }'],
    ['unknown', 'user']
];

describe('the initial value of a typed state', () =>
{
    it.each(WRONG)('is refused as a plain variable\'s is: %s = %s', (type, value) =>
    {
        const plain = errors(component(`let v: ${ type } = ${ value };`, '<p>{ String(v) }</p>'));
        expect(plain).toHaveLength(1);
        expect(errors(component(`state v: ${ type } = ${ value };`, '<p>{ String(v) }</p>'))).toEqual(plain);
        expect(errors(component(`function open() { state v: ${ type } = ${ value }; return v; }`, '<p>{ String(open()) }</p>'))).toEqual(plain);
    });

    it.each(RIGHT)('passes azeroth check and the build where it is right: %s = %s', (type, value) =>
    {
        for (const source of [component(`state v: ${ type } = ${ value };`, '<p>{ String(v) }</p>'), component(`function open() { state v: ${ type } = ${ value }; return v; }`, '<p>{ String(open()) }</p>')])
        {
            expect(errors(source), source).toEqual([]);
            expect(typeCheckModuleTS(source, { fileName: '/typed-state/App.azeroth' }), source).toEqual([]);
        }
    });

    it.each([['number', "'x'", 'v'], ['User', "{ name: 'x', age: 'y' }", 'age']])('fails the build where it is wrong in an attribute: %s = %s', (type, value, place) =>
    {
        const source = component('', `<button onClick={ () => { state v: ${ type } = ${ value }; void v; } }>x</button>`);
        const found = typeCheckModuleTS(source, { fileName: '/typed-state/App.azeroth' });
        expect(found.map(({ code, start, end }) => [code, source.slice(start, end)])).toEqual([['azeroth/prop-type', place]]);
    });

    it('does not narrow a read before any write', () =>
    {
        const reads = "<p>{ found === null ? '' : found.name }{ tab === 'b' ? 1 : 2 }</p>";
        expect(errors(component("state found: User | null = null; state tab: 'a' | 'b' = 'a';", reads))).toEqual([]);
        // A plain variable is narrowed to its value there.
        expect(errors(component("let found: User | null = null; let tab: 'a' | 'b' = 'a';", reads))).not.toEqual([]);
    });
});
