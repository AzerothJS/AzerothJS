/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * The checker's trust boundary.
 *
 * A `.azeroth` file in a cloned repository is untrusted input, exactly like a request path: its
 * imports, reference directives and tsconfig entries can name any file on the machine. The checker
 * reads a `.azeroth` source only when the file's real path lies inside the real path of the
 * directory it checks, so a traversal, an absolute spelling or an in-root link cannot read, compile
 * or surface in a diagnostic a file outside the project. Both sides go through the native realpath,
 * which follows links and gives one spelling for short names and case.
 */

import { realpathSync } from 'node:fs';

/** The native real path of an existing file, forward-slashed, or null. */
function realPath(file: string): string | null
{
    try
    {
        return realpathSync.native(file).replace(/\\/g, '/');
    }
    catch
    {
        return null;
    }
}

/**
 * A test for "this file exists and its real path lies inside `root`". The root resolves once; each
 * file resolves on every call, so a file replaced by a link is judged by where it points now.
 *
 * @param root - The directory the checker may read `.azeroth` sources from.
 * @throws When the root exists but its real path cannot be resolved, rather than check nothing.
 */
export function containedIn(root: string): (file: string) => boolean
{
    let realRoot: string;
    try
    {
        realRoot = realpathSync.native(root).replace(/\\/g, '/');
    }
    catch (error)
    {
        // A missing root holds no file.
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR')
        {
            return () => false;
        }
        throw error;
    }
    const prefix = realRoot.endsWith('/') ? realRoot : `${ realRoot }/`;
    return (file) => realPath(file)?.startsWith(prefix) ?? false;
}
