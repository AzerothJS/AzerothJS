#!/usr/bin/env node
/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Binary entry for `azeroth-kit-prerender`. Runs the static pass over the SSR
// bundle: `--entry` is the built server module (exporting `renderPage` from
// createPageRenderer and the `routes` table), `--client` the vite dist. Defaults
// match the template layout, so a bare invocation works there.

import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

import { prerender } from './prerender.ts';
import { precompressAssets } from './precompress-assets.ts';
import type { PageServerEntry } from './index.ts';
import { validatePageLocales } from './page-config.ts';

const values = readArguments();

const entryUrl = pathToFileURL(resolve(values.entry)).href;
const module = await import(entryUrl) as Partial<PageServerEntry>;
if (typeof module.renderPage !== 'function' || !Array.isArray(module.routes))
{
    console.error(`azeroth-kit-prerender: ${ values.entry } must export \`renderPage\` (createPageRenderer) and \`routes\`.`);
    process.exit(1);
}

validatePageLocales(module.locales, 'azeroth-kit-prerender');
const clientDir = resolve(values.client);
const written = await prerender({
    routes: module.routes,
    clientDir,
    renderer: module.renderPage,
    ...(module.locales !== undefined ? { locales: module.locales } : {}),
    ...(module.origin !== undefined ? { origin: module.origin } : {})
});
await precompressAssets(clientDir);
console.log(written.length === 0
    ? 'kit prerender: no render: \'static\' pages - shell preserved.'
    : `kit prerender: ${ written.join(', ') } -> ${ values.client }`);

function readArguments(): { entry: string; client: string }
{
    try
    {
        return parseArgs({
            options: {
                entry: { type: 'string', default: 'dist-server/entry.server.js' },
                client: { type: 'string', default: 'dist' }
            }
        }).values;
    }
    catch (error)
    {
        console.error(`azeroth-kit-prerender: ${ error instanceof Error ? error.message : String(error) }`);
        console.error('usage: azeroth-kit-prerender [--entry <server bundle>] [--client <vite dist>]');
        process.exit(1);
    }
}
