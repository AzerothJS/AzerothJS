/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// The keys each authoring keyword accepts inside its `with { ... }` clause. Each list mirrors the
// options type of the runtime primitive the keyword lowers to, and the azeroth/unknown-option
// diagnostic reads it; option-allowlist-drift.spec.ts keeps the two in step. The order is the order
// the diagnostic lists them in.

// `state` and `derived` both produce a reactive getter, so both take SignalOptions.
const SIGNAL_OPTIONS: readonly string[] = ['equals', 'name'];

/** The `with { ... }` option keys per keyword. A keyword absent here takes no options. */
export const KEYWORD_OPTIONS: Readonly<Record<string, readonly string[]>> =
{
    state: SIGNAL_OPTIONS,
    derived: SIGNAL_OPTIONS,
    deferred: ['delay', 'name'],
    effect: ['name'],
    watch: ['skipInitial', 'name'],
    store: ['name'],
    resource: ['source', 'equals', 'name'],
    stream: ['source', 'equals', 'parse', 'initial', 'name'],
    selector: ['equals', 'name'],
    // `form` covers a flat form (createForm) and an array form `form name[]` (createFieldArray); the
    // projection type-checks which keys apply to which.
    form: ['validate', 'schema', 'validateForm', 'validateAsync', 'asyncDebounceMs', 'onSubmit', 'initial', 'validateArray', 'name']
};

/** The `with { ... }` option keys for an authoring keyword, or undefined when it takes none. */
export function keywordOptions(keyword: string): readonly string[] | undefined
{
    return KEYWORD_OPTIONS[keyword];
}
