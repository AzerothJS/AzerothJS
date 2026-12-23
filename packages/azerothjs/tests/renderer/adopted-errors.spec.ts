// @vitest-environment happy-dom
//
// catchError around markup hears every later error of it, whether the browser built the markup or took it over.
import { afterEach, expect, it } from 'vitest';
import { catchError, createSignal, For, h, hydrate, onUncaughtError, render, renderToString, Show } from 'azerothjs';
import type { MountNode } from 'azerothjs';

afterEach(() => document.body.replaceChildren());

it.each(['render', 'hydrate'])('catchError around markup hears its errors after %s', (mode) =>
{
    const [broken, setBroken] = createSignal('');
    const check = (part: string): string =>
    {
        if (broken() === part)
        {
            throw new Error(part);
        }
        return part;
    };
    const heard: string[] = [];
    const unheard: string[] = [];
    const uninstall = onUncaughtError((error) => void unheard.push((error as Error).message));
    const app = (): HTMLElement => h('main', {}, () => check('outside'), catchError((): MountNode => [
        h('p', { title: () => check('attribute') }, () => check('hole')),
        Show({ when: true, children: () => h('b', {}, () => check('branch')) }) as HTMLElement,
        For({ each: ['a'], key: (name) => name, children: () => h('li', {}, () => check('row')) }) as HTMLElement
    ], (error) => void heard.push((error as Error).message)));
    const host = document.body.appendChild(document.createElement('div'));
    if (mode === 'hydrate')
    {
        host.innerHTML = renderToString(app);
        hydrate(app, host);
    }
    else
    {
        render(app, host);
    }
    for (const part of ['hole', 'attribute', 'branch', 'row', 'outside'])
    {
        setBroken(part);
    }
    expect([heard, unheard]).toEqual([['hole', 'attribute', 'branch', 'row'], ['outside']]);
    uninstall();
});
