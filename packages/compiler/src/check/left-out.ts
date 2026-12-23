/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// The components a tsconfig leaves out. It decides what is checked, so one it forgets would pass
// without a word: a warning names them, each folder that holds nothing checked once.

import { existsSync } from 'node:fs';
import path from 'node:path';

import { normalizeSlashes } from '../native-check.ts';

/** The most folders and files the warning names. */
const NAMED = 8;

/** Compares paths by any spelling a file system may give one file. */
const folded = (file: string): string => file.toLowerCase();

/** Whether a file lies below a folder. */
export const isBelow = (file: string, folder: string): boolean => folded(file).startsWith(folded(folder.endsWith('/') ? folder : `${ folder }/`));

/** The nearest folder at or above `folder` that holds every file, or the checked directory where that one lies outside it. */
export function folderOfAll(folder: string, files: readonly string[], cwd: string): string
{
    let common = folder;
    for (const file of files)
    {
        while (!isBelow(file, common) && path.dirname(common) !== common)
        {
            common = path.dirname(common);
        }
    }
    return folded(common) === folded(cwd) || isBelow(common, cwd) ? common : cwd;
}

/**
 * The warning that names what a config leaves out.
 *
 * @param config - The config, as the warning names it.
 * @param folders - The folders that were looked through.
 * @param leftOut - The components it leaves out, each below one of those.
 * @param checked - The files that are checked.
 */
export function leftOutWarning(config: string, folders: readonly string[], leftOut: readonly string[], checked: readonly string[], cwd: string): string
{
    const holding = new Set<string>();
    for (const file of checked)
    {
        for (let at = path.dirname(file); !holding.has(folded(at)); at = path.dirname(at))
        {
            holding.add(folded(at));
        }
    }
    // Each file under the topmost folder that holds nothing checked, or under one that has a tsconfig of its own.
    const groups = new Map<string, { files: string[]; elsewhere: boolean }>();
    for (const file of leftOut)
    {
        const folder = folders.find((each) => isBelow(file, each)) ?? cwd;
        const parts = path.relative(folder, file).split(path.sep);
        const below = parts.map((_part, i) => path.posix.join(folder, ...parts.slice(0, i + 1)));
        const own = below.find((each) => existsSync(path.posix.join(each, 'tsconfig.json')));
        const at = below.find((each) => each === own || !holding.has(folded(each))) ?? file;
        const group = groups.get(at) ?? { files: [], elsewhere: true };
        group.files.push(file);
        group.elsewhere &&= own !== undefined;
        groups.set(at, group);
    }
    const shown = (file: string): string => normalizeSlashes(path.relative(cwd, file));
    const entries = [...groups]
        .toSorted(([a, x], [b, y]) => y.files.length - x.files.length || (a < b ? -1 : 1))
        .map(([at, { files, elsewhere }]) => (elsewhere ? `${ shown(at) }/ (${ files.length }, under another tsconfig.json)` : files.length > 1 ? `${ shown(at) }/ (${ files.length })` : shown(files[0] ?? at)));
    const rest = entries.length - NAMED;
    return [
        `warning: ${ config } leaves out ${ leftOut.length } .azeroth file(s), which were not checked:`,
        ...entries.slice(0, NAMED).map((entry) => `  ${ entry }`),
        ...(rest > 0 ? [`  and ${ rest } more place(s)`] : [])
    ].join('\n');
}
