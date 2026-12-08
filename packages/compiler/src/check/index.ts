/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// @azerothjs/compiler/check - the API behind the azeroth-tsc command. Kept out of the main entry,
// so a build that loads the Vite plugin never loads the project checker.

export { runTsc, watchTsc, parseArgs, type TscOptions, type TscResult, type TscWatcher } from './tsc.ts';
