// @vitest-environment node
/**
 * After one parse-server failure a type checker answers exactly as a clean one: the failure is thrown once, and nothing
 * the failed request saw stays behind. The mocked server parses for real and refuses one request; on the native
 * engine that request is a dependency's projection, which runs inside a filesystem callback of the type-check server.
 */
import { describe, it, expect, vi, onTestFinished } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ScriptKind } from 'typescript7/ast';

const state = vi.hoisted(() => ({ armed: false, servers: [] as { close(): void }[] }));

vi.mock('typescript7/sync', async (importOriginal) =>
{
    const real = await importOriginal<typeof import('typescript7/sync')>();
    return {
        ...real,
        API: class
        {
            #api: InstanceType<typeof real.API>;

            constructor(options: ConstructorParameters<typeof real.API>[0])
            {
                this.#api = new real.API(options);
                state.servers.push(this);
            }

            createSourceFile(name: string, text: string, options: Parameters<InstanceType<typeof real.API>['createSourceFile']>[2]): ReturnType<InstanceType<typeof real.API>['createSourceFile']>
            {
                if (state.armed && text.includes('refusedOnce'))
                {
                    state.armed = false;
                    throw new Error('server gone');
                }
                return this.#api.createSourceFile(name, text, options);
            }

            close(): void
            {
                this.#api.close();
            }
        }
    };
});

// The hole's slash after a comparison makes the projection ask the parser; the marker names the refused request.
const CHILD = `export component Child(props: { s: string; refusedOnce: number })
{
    <p>{ props.refusedOnce > /x/.test(props.s) ? 'a' : 'b' }</p>
}`;

// A wrong prop type: s is a string.
const PARENT = `import { Child } from './child.azeroth';
export component Parent
{
    <Child s={42} refusedOnce={1} />
}`;

const readFile = (file: string): string | undefined => (file.replace(/\\/g, '/').endsWith('/proj/child.azeroth') ? CHILD : undefined);
const options = { fileName: '/proj/parent.azeroth', readFile };
const codes = (findings: { code: string; message: string }[]): string[] => findings.map((finding) => `${ finding.code }: ${ finding.message }`);

async function fresh(engine: string): Promise<{ parser: typeof import('../src/ts-parser.ts'); checker: typeof import('../src/typecheck-ts.ts') }>
{
    vi.stubEnv('AZEROTH_NATIVE_TS', engine === 'classic' ? '0' : '1');
    for (const server of state.servers.splice(0))
    {
        server.close();
    }
    vi.resetModules();
    state.armed = false;
    const parser = await import('../src/ts-parser.ts');
    parser.parseSource('let warm = 1;', ScriptKind.TS);
    return { parser, checker: await import('../src/typecheck-ts.ts') };
}

describe('a type checker after one parse-server failure', () =>
{
    it.each(['classic', 'native'])('answers the next check of the unchanged file as a clean incremental checker on the %s engine', async (engine) =>
    {
        const clean = await fresh(engine);
        const baseline = codes(clean.checker.createIncrementalChecker({ readFile }).check(options.fileName, PARENT));
        expect(baseline).toHaveLength(1);

        const { parser, checker } = await fresh(engine);
        const incremental = checker.createIncrementalChecker({ readFile });
        state.armed = true;
        expect(() => incremental.check(options.fileName, PARENT)).toThrow(parser.ParseServerError);
        expect(state.armed).toBe(false);
        expect(codes(incremental.check(options.fileName, PARENT))).toEqual(baseline);
        expect(codes(incremental.check(options.fileName, PARENT))).toEqual(baseline);
    });

    it.each(['classic', 'native'])('answers the next one-shot check as a clean one on the %s engine', async (engine) =>
    {
        const clean = await fresh(engine);
        const baseline = codes(clean.checker.typeCheckModuleTS(PARENT, options));
        expect(baseline).toHaveLength(1);

        const { parser, checker } = await fresh(engine);
        state.armed = true;
        expect(() => checker.typeCheckModuleTS(PARENT, options)).toThrow(parser.ParseServerError);
        expect(state.armed).toBe(false);
        expect(codes(checker.typeCheckModuleTS(PARENT, options))).toEqual(baseline);
    });

    it('answers the next request of azeroth-tsc\'s native backend at the same project version as a clean one', async () =>
    {
        const { parser } = await fresh('native');
        const { createNativeLsBackend } = await import('../src/check/native-project.ts');
        const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'az-parse-recovery-')));
        onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
        const root = dir.replace(/\\/g, '/');
        const main = `${ root }/main.azeroth.ts`;
        let refuse = false;
        const backend = (fail: boolean): ReturnType<typeof createNativeLsBackend> =>
        {
            refuse = fail;
            return createNativeLsBackend({
                currentDirectory: root,
                configFileName: undefined,
                baseOptions: {},
                rootNames: () => [main],
                version: () => 1,
                virtualContent: (name) =>
                {
                    if (name === main)
                    {
                        return "import { child } from './child.azeroth';\nexport const n: number = child;\n";
                    }
                    if (name.endsWith('/child.azeroth.ts'))
                    {
                        if (refuse)
                        {
                            refuse = false;
                            throw new parser.ParseServerError(new Error('server gone'));
                        }
                        return "export const child: string = 'x';\n";
                    }
                    return undefined;
                }
            });
        };
        const cleanBackend = backend(false);
        const baseline = cleanBackend?.diagnosticsFor(main)?.map((diagnostic) => diagnostic.code);
        cleanBackend?.close();
        expect(baseline).toEqual([2322]);

        const recovering = backend(true);
        onTestFinished(() => recovering?.close());
        expect(() => recovering?.diagnosticsFor(main)).toThrow(parser.ParseServerError);
        expect(recovering?.diagnosticsFor(main)?.map((diagnostic) => diagnostic.code)).toEqual(baseline);
    });
});
