// @vitest-environment node
//
// The shape-detection rules, pinned against real fixture trees: leaf
// classification (frontend / backend native vs built / library / none), the fullstack
// root probe (conventional names, then a scan), and the ambiguity-fails-loud contract.

import { describe, it, expect, afterEach } from 'vitest';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { detectProject, classifyLeaf, liesIn } from '../src/detect.ts';
import { makeRoot, write, cleanup, packageJson } from './fixtures.ts';

const roots: string[] = [];
function root(): string
{
    const dir = makeRoot();
    roots.push(dir);
    return dir;
}
afterEach(() =>
{
    while (roots.length > 0)
    {
        cleanup(roots.pop() ?? '');
    }
});

describe('leaf classification', () =>
{
    it('a vite config + the umbrella package is a frontend', () =>
    {
        const dir = root();
        write(dir, 'package.json', packageJson({ azerothjs: '^0.9.0' }));
        write(dir, 'vite.config.ts', 'export default {}');
        expect(detectProject(dir).kind).toBe('frontend');
    });

    it('a vite config without any azeroth frontend dependency is not an azeroth project', () =>
    {
        const dir = root();
        write(dir, 'package.json', packageJson({ vite: '^7.0.0' }));
        write(dir, 'vite.config.ts', 'export default {}');
        expect(detectProject(dir).kind).toBe('none');
    });

    it('an @azerothjs/http dependency without vite is a NATIVE backend with its entry', () =>
    {
        const dir = root();
        write(dir, 'package.json', packageJson({ '@azerothjs/http': '^0.9.0' }));
        write(dir, 'src/main.ts', '');
        const project = detectProject(dir);
        expect(project).toMatchObject({ kind: 'backend', build: 'native', entry: 'src/main.ts', builtEntry: null });
    });

    it('a decorator ORM dependency makes the backend BUILT (tsc must emit first)', () =>
    {
        const dir = root();
        write(dir, 'package.json', packageJson({ '@azerothjs/http': '^0.9.0', typeorm: '^0.3.0' }));
        write(dir, 'src/main.ts', '');
        write(dir, 'tsconfig.json', '{ "compilerOptions": { "outDir": "dist" } }');
        const project = detectProject(dir);
        expect(project).toMatchObject({ kind: 'backend', build: 'built', builtEntry: 'dist/main.js' });
    });

    it('emitDecoratorMetadata in a commented JSONC tsconfig is detected too', () =>
    {
        const dir = root();
        write(dir, 'package.json', packageJson({ '@azerothjs/http': '^0.9.0' }));
        write(dir, 'src/main.ts', '');
        write(dir, 'tsconfig.json', '{\n  // decorators for the ORM\n  "compilerOptions": {\n    "emitDecoratorMetadata": true,\n    "outDir": "./out/"\n  }\n}');
        const project = detectProject(dir);
        expect(project).toMatchObject({ kind: 'backend', build: 'built', builtEntry: 'out/main.js' });
    });

    it('a backend with no recognizable entry fails loud, naming the probes', () =>
    {
        const dir = root();
        write(dir, 'package.json', packageJson({ '@azerothjs/http': '^0.9.0' }));
        const project = detectProject(dir);
        expect(project.kind).toBe('none');
        expect(project.kind === 'none' ? project.reason : '').toContain('src/main.ts');
    });

    it('azeroth deps behind an exports field classify as a library', () =>
    {
        const dir = root();
        write(dir, 'package.json', packageJson({ '@azerothjs/reactivity': '^0.9.0' }, { exports: { '.': './dist/index.js' } }));
        expect(detectProject(dir).kind).toBe('library');
    });

    it('a package with no azeroth signals is none', () =>
    {
        const dir = root();
        write(dir, 'package.json', packageJson({ express: '^4.0.0' }));
        expect(classifyLeaf(dir).kind).toBe('none');
    });

    it('a MALFORMED package.json fails loud with the truth - never "no package.json", never a silent fullstack probe', () =>
    {
        const dir = root();
        write(dir, 'package.json', '{ "name": "broken", invalid json here');
        write(dir, 'application/package.json', packageJson({ azerothjs: '^0.9.0' }));
        write(dir, 'application/vite.config.ts', 'export default {}');
        write(dir, 'server/package.json', packageJson({ '@azerothjs/http': '^0.9.0' }));
        write(dir, 'server/src/main.ts', '');
        const project = detectProject(dir);
        expect(project.kind).toBe('none');
        expect(project.kind === 'none' ? project.reason : '').toContain('not valid JSON');
    });
});

describe('the fullstack root probe', () =>
{
    function scaffoldFrontend(dir: string, rel: string): void
    {
        write(dir, `${ rel }/package.json`, packageJson({ azerothjs: '^0.9.0' }));
        write(dir, `${ rel }/vite.config.ts`, 'export default {}');
    }
    function scaffoldBackend(dir: string, rel: string): void
    {
        write(dir, `${ rel }/package.json`, packageJson({ '@azerothjs/http': '^0.9.0' }));
        write(dir, `${ rel }/src/main.ts`, '');
    }

    it('a root with conventional application/ + server/ children is fullstack', () =>
    {
        const dir = root();
        scaffoldFrontend(dir, 'application');
        scaffoldBackend(dir, 'server');
        const project = detectProject(dir);
        expect(project.kind).toBe('fullstack');
        if (project.kind === 'fullstack')
        {
            expect(project.app.dir).toBe(join(dir, 'application'));
            expect(project.server.dir).toBe(join(dir, 'server'));
        }
    });

    it('a conventional child that links out of the root does not count, and the reason names it', () =>
    {
        const [dir, elsewhere] = [root(), root()];
        scaffoldFrontend(elsewhere, 'theirs');
        scaffoldBackend(dir, 'server');
        symlinkSync(join(elsewhere, 'theirs'), join(dir, 'app'), 'junction');
        const project = detectProject(dir);
        expect(project.kind).toBe('none');
        expect(project.kind === 'none' ? project.reason : '').toContain('app links out of this directory');
        // Named on the command line it is the user's own choice.
        expect(detectProject(dir, { app: 'app', server: 'server' }).kind).toBe('fullstack');
    });

    it('a conventional child that links to another folder of the root counts', () =>
    {
        const dir = root();
        scaffoldFrontend(dir, 'packages/web');
        scaffoldBackend(dir, 'server');
        symlinkSync(join(dir, 'packages/web'), join(dir, 'app'), 'junction');
        const project = detectProject(dir);
        expect(project.kind === 'fullstack' ? project.app.dir : project.kind).toBe(join(dir, 'app'));
    });

    it('a root reached through a link holds its own children', () =>
    {
        const [dir, elsewhere] = [root(), root()];
        scaffoldFrontend(dir, 'application');
        scaffoldBackend(dir, 'server');
        symlinkSync(dir, join(elsewhere, 'project'), 'junction');
        expect(detectProject(join(elsewhere, 'project')).kind).toBe('fullstack');
    });

    it('unconventional child names are found by the scan', () =>
    {
        const dir = root();
        scaffoldFrontend(dir, 'ui');
        scaffoldBackend(dir, 'svc');
        expect(detectProject(dir).kind).toBe('fullstack');
    });

    it('a frontend child beside a non-azeroth server (the NestJS case) is NOT fullstack', () =>
    {
        const dir = root();
        scaffoldFrontend(dir, 'website');
        write(dir, 'server/package.json', packageJson({ '@nestjs/core': '^10.0.0' }));
        const project = detectProject(dir);
        expect(project.kind).toBe('none');
        expect(project.kind === 'none' ? project.reason : '').toContain('--app');
    });

    it('two backend children is ambiguity, and ambiguity fails loud', () =>
    {
        const dir = root();
        scaffoldFrontend(dir, 'application');
        scaffoldBackend(dir, 'server');
        scaffoldBackend(dir, 'api');
        expect(detectProject(dir).kind).toBe('none');
    });

    it('--app/--server overrides resolve the ambiguity', () =>
    {
        const dir = root();
        scaffoldFrontend(dir, 'application');
        scaffoldBackend(dir, 'server');
        scaffoldBackend(dir, 'api');
        const project = detectProject(dir, { app: 'application', server: 'api' });
        expect(project.kind).toBe('fullstack');
        if (project.kind === 'fullstack')
        {
            expect(project.server.dir).toBe(join(dir, 'api'));
        }
    });

    it('an override pointing at the wrong shape is rejected with the classification', () =>
    {
        const dir = root();
        scaffoldFrontend(dir, 'application');
        scaffoldBackend(dir, 'server');
        const project = detectProject(dir, { app: 'server', server: 'application' });
        expect(project.kind).toBe('none');
        expect(project.kind === 'none' ? project.reason : '').toContain('--app');
    });

    it('one override without the other is a usage error', () =>
    {
        const dir = root();
        const project = detectProject(dir, { app: 'application', server: null });
        expect(project.kind).toBe('none');
        expect(project.kind === 'none' ? project.reason : '').toContain('together');
    });
});

describe('what lies in a directory', () =>
{
    it('is what is really below it, whatever the names say', () =>
    {
        const dir = root();
        for (const name of ['app/src', 'app-other', '..app'])
        {
            write(dir, `${ name }/package.json`, '{}');
        }
        symlinkSync(join(dir, 'app-other'), join(dir, 'app/other'), 'junction');
        const inApp = (name: string): boolean => liesIn(join(dir, 'app'), join(dir, name));
        expect(['app', 'app/src', 'app/src/package.json'].map(inApp)).toEqual([true, true, true]);
        expect(['.', 'app-other', 'app/other', 'app/other/package.json', '..app'].map(inApp)).toEqual([false, false, false, false, false]);
        expect(liesIn(dir, join(dir, '..app'))).toBe(true);
    });

    it('is told by the plain call where the native one fails', () =>
    {
        const [dir, elsewhere] = [root(), root()];
        write(dir, 'app/package.json', '{}');
        symlinkSync(elsewhere, join(dir, 'out'), 'junction');
        const failing = (): never =>
        {
            throw new Error('EISDIR: illegal operation on a directory, realpath');
        };
        expect([liesIn(dir, join(dir, 'app'), failing), liesIn(dir, join(dir, 'out'), failing)]).toEqual([true, false]);
    });

    it.runIf(process.platform === 'win32')('is nothing on another drive', () =>
    {
        expect(liesIn('C:\\work', 'D:\\work\\app', (path) => path)).toBe(false);
    });
});

describe('the declared dev capability', () =>
{
    function halves(dir: string): void
    {
        write(dir, 'application/package.json', packageJson({ azerothjs: '^2.1.0' }));
        write(dir, 'application/vite.config.ts', 'export default {}');
        write(dir, 'server/package.json', packageJson({ '@azerothjs/http': '^2.1.0' }));
        write(dir, 'server/src/main.ts', '');
    }

    function capabilityOf(dir: string, overrides?: { app: string; server: string }): string
    {
        const project = overrides === undefined ? detectProject(dir) : detectProject(dir, overrides);
        return project.kind === 'fullstack' ? project.azeroth : `not fullstack: ${ project.kind }`;
    }

    it('a root manifest declaring "azeroth": { "dev": "server" } reaches the project as server', () =>
    {
        const dir = root();
        halves(dir);
        write(dir, 'package.json', packageJson({}, { azeroth: { dev: 'server' } }));
        expect(capabilityOf(dir)).toBe('server');
    });

    it('a root manifest without the field is absent - the conductor keeps both halves', () =>
    {
        const dir = root();
        halves(dir);
        write(dir, 'package.json', packageJson({}, { workspaces: ['application', 'server'] }));
        expect(capabilityOf(dir)).toBe('absent');
    });

    it('a root with no manifest at all has none to read', () =>
    {
        const dir = root();
        halves(dir);
        expect(capabilityOf(dir)).toBe('no-manifest');
    });

    it('halves given with --app/--server cannot opt in, whatever a manifest beside them says', () =>
    {
        const dir = root();
        halves(dir);
        write(dir, 'package.json', packageJson({}, { azeroth: { dev: 'server' } }));
        expect(capabilityOf(dir, { app: 'application', server: 'server' })).toBe('no-manifest');
    });
});
