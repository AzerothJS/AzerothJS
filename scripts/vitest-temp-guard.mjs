// Vitest global setup: each test run gets its own OS temp directory, which workers and the processes
// tests spawn inherit through TMPDIR, TEMP and TMP. A run that leaves anything in it fails, so a spec
// that creates a temp folder or file has to remove it.
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const KEY = 'AZEROTH_TEST_TEMP';
const VARS = ['TMPDIR', 'TEMP', 'TMP'];

export default function setup()
{
    // The root config and every project that extends it run this file; the first call owns the run.
    if (process.env[KEY] !== undefined)
    {
        return () => undefined;
    }
    const previous = Object.fromEntries(VARS.map((name) => [name, process.env[name]]));
    const dir = mkdtempSync(path.join(tmpdir(), 'azeroth-test-run-'));
    process.env[KEY] = dir;
    for (const name of VARS)
    {
        process.env[name] = dir;
    }
    return () =>
    {
        // Node's module compile cache belongs to the runtime, not to a spec.
        const left = readdirSync(dir).filter((name) => name !== 'node-compile-cache');
        for (const name of VARS)
        {
            if (previous[name] === undefined)
            {
                delete process.env[name];
            }
            else
            {
                process.env[name] = previous[name];
            }
        }
        delete process.env[KEY];
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
        if (left.length > 0)
        {
            // A throw here is only reported as an error during close; the exit code is what fails the run.
            console.error(`The tests left ${ left.length } entries in the OS temp directory: ${ left.slice(0, 20).join(', ') }`);
            process.exitCode = 1;
        }
    };
}
