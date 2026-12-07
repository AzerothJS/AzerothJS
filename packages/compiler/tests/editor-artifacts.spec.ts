// @vitest-environment node
//
// The TextMate grammar CANNOT import the semantics module - it is regex source - so it carries
// guarded copies of language facts. This spec is the guard: it re-reads the grammar and fails
// the moment a copy drifts from `azerothjs/semantics`, so "do not copy tables" holds in spirit
// where it cannot hold in code.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { hostEventType, BUILTIN_COMPONENTS } from 'azerothjs/semantics';

const here = path.dirname(fileURLToPath(import.meta.url));
const grammar = readFileSync(path.join(here, '..', 'syntaxes', 'azeroth.tmLanguage.json'), 'utf8');

describe('TextMate grammar agrees with the semantics vocabulary', () =>
{
    it('the builtin-component alternation is exactly BUILTIN_COMPONENTS', () =>
    {
        const match = /\(<\)\(([A-Za-z|]+)\)\\\\b/.exec(grammar);
        expect(match).not.toBeNull();
        expect(match![1]!.split('|')).toEqual([...BUILTIN_COMPONENTS]);
    });

    it('every name the event pattern highlights IS handler-form under the classifier', () =>
    {
        // The grammar pattern is \b(on[A-Z][\w]*)(?=\s*=). It may highlight LESS than the
        // classifier accepts (regex has no case tables), but it must never highlight a name
        // the language does not treat as an event.
        expect(grammar).toContain('on[A-Z][\\\\w]*');
        for (const sample of ['onClick', 'onX2Y', 'onMarketResolved'])
        {
            expect(hostEventType(sample)).not.toBeNull();
        }
    });
});
