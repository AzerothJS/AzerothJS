// Walks every walker-golden.json text in both modes with the compiler's code walker, compares the steps with the
// golden, and prints { recorded, targeted, failures } as JSON. ts-parse-equivalence.spec.ts runs it in its own
// process with a timeout: a walker that stops advancing inside a step loops forever, and only a separate process
// turns that into a failure instead of a hung test run.
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The one workspace import the walker reaches, served from source as the test runner does.
const semantics = new URL('../../../../azerothjs/src/semantics.ts', import.meta.url).href;
registerHooks({
    resolve(specifier, context, next)
    {
        return specifier === 'azerothjs/semantics' ? { url: semantics, shortCircuit: true } : next(specifier, context);
    }
});

const { createCodeWalker } = await import(new URL('../../../src/parser.ts', import.meta.url).href);
const { treeHash } = await import(new URL('./serialize.ts', import.meta.url).href);

const golden = JSON.parse(readFileSync(fileURLToPath(new URL('./walker-golden.json', import.meta.url)), 'utf8'));
const MODES = [{ name: 'statements', expression: false, generic: false }, { name: 'expression', expression: true, generic: true }];
const stepLine = (s) => `${ s.kind } ${ s.next } ${ JSON.stringify(s.text) } ${ JSON.stringify(s.prevChar) } ${ JSON.stringify(s.prevWord) } ${ +s.member }${ +s.postfix }${ +s.spread }${ +s.endsOperand }${ +s.headClosed }`;

// Step by step to the end; a step that does not advance ends the walk.
const walk = (text, mode) =>
{
    const lines = [];
    try
    {
        const next = createCodeWalker(text, 0, text.length, mode.expression, mode.generic);
        for (let i = 0; i < text.length;)
        {
            const step = next(i);
            lines.push(stepLine(step));
            if (step.next <= i)
            {
                lines.push('stall');
                break;
            }
            i = step.next;
        }
    }
    catch (error)
    {
        lines.push(`throw ${ error.constructor.name } ${ JSON.stringify(error.message) }`);
    }
    return lines;
};

const counts = { recorded: 0, targeted: 0 };
const failures = [];
for (const [text, origin, ...expectations] of golden.entries)
{
    counts[origin]++;
    expectations.forEach(([count, hash, lines], index) =>
    {
        const actual = walk(text, MODES[index]);
        if (actual.length === count && treeHash(actual.join('\n')) === hash)
        {
            return;
        }
        let at = 0;
        while (Array.isArray(lines) && at < lines.length && lines[at] === actual[at])
        {
            at++;
        }
        const expected = Array.isArray(lines) ? lines[at] ?? '(end)' : '(hash only)';
        failures.push(`${ JSON.stringify(text.slice(0, 120)) } (${ MODES[index].name }): step ${ at } is ${ actual[at] ?? '(end)' }, expected ${ expected }`);
    });
}
console.log(JSON.stringify({ ...counts, failures }));
