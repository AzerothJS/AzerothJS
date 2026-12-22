// @vitest-environment node
//
// A dependency whose projection throws anything but a markup error fails the check, and the error names the dependency.
import { describe, it, expect, vi } from 'vitest';
import { createIncrementalChecker, typeCheckModuleTS } from '../src/typecheck-ts.ts';

// A dependency holding the marker projects as an internal compiler error would: with a TypeError.
const MARKER = '// projection-fails';

vi.mock('../src/project.ts', async (importOriginal) =>
{
    const real = await importOriginal<typeof import('../src/project.ts')>();
    return {
        ...real,
        generateVirtualCode: (...args: Parameters<typeof real.generateVirtualCode>): ReturnType<typeof real.generateVirtualCode> =>
        {
            if (args[0].includes(MARKER))
            {
                throw new TypeError('simulated projection failure');
            }
            return real.generateVirtualCode(...args);
        }
    };
});

const DEP = (head: string): string => `${ head }\nexport component Dep(props: { n: number }) {\n    <div>x</div>\n}\n`;
const APP = "import { Dep } from './Dep.azeroth';\ncomponent App {\n    <Dep n=\"x\" />\n}";
const OTHER = 'component Other {\n    state count = 0;\n    <button onClick={count}>x</button>\n}';

describe('a dependency whose projection throws an internal error', () =>
{
    it('fails the importer\'s check with an error naming the dependency, the projection\'s own as its cause', () =>
    {
        const read = (p: string): string | undefined => (p.replace(/\\/g, '/') === '/virtual/internal/Dep.azeroth' ? DEP(MARKER) : undefined);
        let thrown: unknown;
        try
        {
            typeCheckModuleTS(APP, { fileName: '/virtual/internal/App.azeroth', readFile: read });
        }
        catch (error)
        {
            thrown = error;
        }
        expect(thrown).toBeInstanceOf(Error);
        expect((thrown as Error).message).toMatch(/could not project \S*\/virtual\/internal\/Dep\.azeroth for the type check: simulated projection failure/);
        expect((thrown as Error).cause).toBeInstanceOf(TypeError);
    });

    it('fails every check of a checker holding it as a root, until it projects again', () =>
    {
        const files = new Map([['/virtual/internal/Dep.azeroth', DEP(MARKER)]]);
        const checker = createIncrementalChecker({ readFile: (p) => files.get(p.replace(/\\/g, '/')) });
        checker.prime(['/virtual/internal/Dep.azeroth', '/virtual/internal/Other.azeroth']);
        expect(() => checker.check('/virtual/internal/Other.azeroth', OTHER)).toThrow(/could not project \S*\/virtual\/internal\/Dep\.azeroth/);
        // Checked again, with the same text and with an edit, it still fails: the failure is not remembered as no file.
        expect(() => checker.check('/virtual/internal/Other.azeroth', OTHER)).toThrow(/could not project \S*\/virtual\/internal\/Dep\.azeroth/);
        expect(() => checker.check('/virtual/internal/Other.azeroth', `${ OTHER }\n`)).toThrow(/could not project \S*\/virtual\/internal\/Dep\.azeroth/);
        files.set('/virtual/internal/Dep.azeroth', DEP('// mended'));
        checker.invalidate('/virtual/internal/Dep.azeroth');
        expect(checker.check('/virtual/internal/Other.azeroth', OTHER).map((finding) => finding.code)).toEqual(['azeroth/handler-type']);
        checker.dispose();
    });
});
