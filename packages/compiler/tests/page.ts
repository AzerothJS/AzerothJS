// A compiled component in a page: built by the browser, or taking over what the server wrote.
import * as azeroth from 'azerothjs';
import * as internal from 'azerothjs/internal';
import { ModuleKind } from 'typescript/sync';
import { generateModule } from '../src/codegen.ts';
import { transpile } from './transpile.ts';

export type Mode = 'render' | 'hydrate';
export const MODES: readonly Mode[] = ['render', 'hydrate'];

/** The default component of a module, which may use the names in `given` as they are. */
export function compile(source: string, given: Record<string, unknown> = {}): () => HTMLElement
{
    const code = transpile(generateModule(source, 'App.azeroth').code, ModuleKind.CommonJS);
    const modules: Record<string, unknown> = { azerothjs: azeroth, 'azerothjs/internal': internal };
    const exported: { default?: () => HTMLElement } = {};
    new Function('exports', 'require', ...Object.keys(given), code)(exported, (name: string) => modules[name], ...Object.values(given));
    if (exported.default === undefined)
    {
        throw new Error('the module has no default component');
    }
    return exported.default;
}

/** Puts a component on the page and answers its place, with the html the server writes for it. */
export function open(App: () => HTMLElement, mode: Mode): { host: HTMLElement; served: string }
{
    const host = document.createElement('div');
    document.body.append(host);
    const served = azeroth.renderToString(() => App());
    // A browser has rendered no page as a server, which turns the shared data cache off.
    internal.resetDataCache();
    if (mode === 'render')
    {
        azeroth.render(() => App(), host);
    }
    else
    {
        host.innerHTML = served;
        azeroth.hydrate(() => App(), host);
    }
    return { host, served };
}

/** The html inside `<main>`, without comments. */
export function mainOf(html: string): string
{
    return html.replace(/<!--.*?-->/g, '').replace(/^<main>|<\/main>$/g, '');
}
