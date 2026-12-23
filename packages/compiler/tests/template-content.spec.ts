// @vitest-environment happy-dom
//
// The children of a <template> are its content. A served one is taken over with everything beside it. How it is built in
// the browser is in browser/template-content.test.mjs, since happy-dom puts what a template is given into its content.
import { afterEach, expect, it, vi } from 'vitest';
import { hydrate, renderToString } from 'azerothjs';
import { ModuleKind } from 'typescript/sync';
import { generateModule } from '../src/codegen.ts';
import { transpile } from './transpile.ts';
import { compile } from './page.ts';

const hook: { write?: (text: string) => void } = {};
const app = (markup: string): string => `export default component App()
{
    state text = 'one';
    hook.write = (next: string) => text = next;

    <main>${ markup }<input /></main>
}
`;

afterEach(() => document.body.replaceChildren());

it.each([
    ['text', 'plain', 'plain', 'plain'],
    ['an element', '<b>Stock receipt</b>', '<b>Stock receipt</b>', '<b>Stock receipt</b>'],
    ['a hole', '{ text }', 'one', 'two'],
    ['a hole in an element', '<b title={ text }>{ text }</b>!', '<b title="one">one</b>!', '<b title="two">two</b>!'],
    ['a branch', '<Show when={ text === \'one\' } fallback={ <i>off</i> }><b>on</b></Show>', '<b>on</b>', '<i>off</i>'],
    ['another template', '<template><b>{ text }</b></template>', '<template><b>one</b></template>', '<template><b>two</b></template>'],
    ['nothing', '', '', '']
])('is hydrated with %s in it, and keeps what is typed beside it', (_what, inside, first, second) =>
{
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const App = compile(app(`<template>${ inside }</template>`), { hook });
    const host = document.body.appendChild(document.createElement('div'));
    host.innerHTML = renderToString(() => App());
    const input = host.querySelector('input')!;
    input.value = 'typed';
    hydrate(() => App(), host);
    const content = (): string => host.querySelector('template')!.innerHTML.replace(/<!--.*?-->/g, '');
    expect(content()).toBe(first);
    hook.write?.('two');
    expect(content()).toBe(second);
    expect([host.querySelector('input') === input, input.value]).toEqual([true, 'typed']);
    expect(warn.mock.calls).toEqual([]);
    warn.mockRestore();
});

it('is filled by the clone where its content is, a hole alone too', () =>
{
    const code = (markup: string): string => transpile(generateModule(app(markup), 'App.azeroth').code, ModuleKind.ESNext);
    expect(code('<template>{ text }</template>')).toMatch(/\.content\b/);
    expect(code('<svg><template>{ text }</template></svg>')).not.toMatch(/\.content\b/);
});
