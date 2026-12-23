// Writes packages/compiler/src/named-references.ts from the list of the HTML standard: node scripts/named-references.mjs.
// The standard says that the list will not change, so this runs again only to give the file another form.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SOURCE = 'https://html.spec.whatwg.org/entities.json';

const response = await fetch(SOURCE);
if (!response.ok)
{
    throw new Error(`${ SOURCE } answered ${ response.status }`);
}

// Some names are in the list without a semicolon as well, for old pages only.
const list = Object.entries(await response.json())
    .filter(([name]) => name.endsWith(';'))
    .map(([name, { codepoints }]) => `${ name.slice(1, -1) } ${ codepoints.map((code) => code.toString(16)).join('+') }`)
    .join('\t')
    .replace(/(.{1,120})(?:\t|$)/g, '$1\n')
    .replaceAll('\t', ' ');

writeFileSync(fileURLToPath(new URL('../packages/compiler/src/named-references.ts', import.meta.url)), `/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Written by scripts/named-references.mjs: each name with the numbers of its characters.
const LIST = \`
${ list }\`;

/** The characters of every named reference of the HTML standard that ends with a semicolon, by its name. */
export const NAMED_REFERENCES: ReadonlyMap<string, string> = new Map(Array.from(LIST.matchAll(/(\\w+) (\\S+)/g),
    ([, name = '', codes = '']): [string, string] => [name, String.fromCodePoint(...codes.split('+').map((code) => parseInt(code, 16)))]));
`);
