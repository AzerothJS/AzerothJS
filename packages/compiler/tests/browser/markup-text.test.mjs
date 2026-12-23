import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { azeroth } from '@azerothjs/compiler';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { NAMED_REFERENCES } from '../../src/named-references.ts';

// What a page shows of the text in markup, however the text got there. Only a browser's own parser drops, changes and
// decodes characters as a page sees them.
// [what it is, markup, the text it shows, the title it has]
const CASES = [
    ['text on two lines of a CR LF file', '<p title="a\r\nb">c\r\n    d</p>', 'c d', 'a\nb'],
    ['text on two lines that a CR ends', '<pre title="a\rb">c\rd</pre>', 'c d', 'a\nb'],
    ['a no-break space between elements', '<p><b>a</b>\u00a0<b>b</b></p>', 'a\u00a0b'],
    ['its reference', '<p><b>a</b>&nbsp;<b>b</b></p>', 'a\u00a0b'],
    ['a no-break space in the indentation of a table', '<table><tbody>\n    \u00a0<tr><td title={ cr }>{ cr }</td></tr>\n</tbody></table>', 'a\rb', 'a\rb'],
    ['one between its cells, and its reference', '<table><tr><td>c</td>\u00a0<td title={ cr }>{ cr }</td>&nbsp;</tr></table>', 'ca\rb', 'a\rb'],
    ['a CR written as a reference', '<pre title="a&#13;b">c&#13;d&#13;&#10;e</pre>', 'c\rd\r\ne', 'a\rb'],
    ['a CR in a hole', '<pre title={ cr }>{ cr }</pre>', 'a\rb', 'a\rb'],
    ['CR LF in a hole beside text', '<pre>x{ crlf }y</pre>', 'xa\r\nby'],
    ['a CR in a constant', '<pre title={ \'a\\rb\' }>{ \'c\\rd\' }</pre>', 'c\rd', 'a\rb'],
    ['a CR in an svg', '<svg><text>{ cr }</text></svg>', 'a\rb'],
    ['a line feed at the start of a pre', '<pre>&#10;a</pre>', '\na'],
    ['nothing but one', '<pre>&#10;</pre>', '\n'],
    ['one before what is bound', '<pre>&#10;{ cr }<b title={ crlf }>{ lead }</b>c</pre>', '\na\rb\nac', 'a\r\nb'],
    ['one in a hole', '<pre>{ lead }</pre>', '\na'],
    ['one in a constant', '<listing>{ \'\\na\' }</listing>', '\na'],
    ['one in a branch', '<listing><Show when={ cr }>{ lead }</Show></listing>', '\na'],
    ['one in an element of a pre', '<pre><b>&#10;a</b></pre>', '\na'],
    ['two in a pre', '<pre>&#10;&#10;a</pre>', '\n\na'],
    ['code in a pre', '<pre>&lt;b&gt;&#10;</pre>', '<b>\n'],
    ['one in a textarea', '<textarea>&#10;a</textarea>', '\na'],
    ['one in a textarea of an svg', '<svg><textarea>&#10;a</textarea></svg>', '\na'],
    ['a line feed by its name', '<pre title="a&NewLine;b">&NewLine;c</pre>', '\nc', 'a\nb'],
    ['letters and signs by their names', '<p title="&Eacute;">&rArr;&star;&minus;</p>', '\u21d2\u2606\u2212', '\u00c9']
];
// Every name, and the numbers that stand for something else or for nothing.
const REFERENCES = [...NAMED_REFERENCES.keys(), ...Array.from({ length: 161 }, (_, code) => `#${ code }`), '#xd7ff', '#xD800', '#XDFFF', '#xe000', '#xFFFE', '#x10ffff', '#x110000', '#99999999999999999999']
    .map(name => `&${ name };`);

const STATES = 'state cr = "a\\rb"; state crlf = "a\\r\\nb"; state lead = "\\na"; state on = true;';
const source = CASES.map(([, markup], i) => `
export component Case${ i }() { ${ STATES } ${ markup } }
export component Branch${ i }() { ${ STATES } <Show when={ on }>${ markup }</Show> }`).join('\n')
    + `\nexport component References() { <ul>${ REFERENCES.map(written => `<li title="${ written }">${ written }</li>`).join('') }</ul> }`;
const files = { 'cases.azeroth': source, 'entry.js': 'export * from "./cases.azeroth"; export { hydrate, render, renderToString } from "azerothjs";' };
const [bundle] = await build({
    configFile: false,
    logLevel: 'error',
    root: fileURLToPath(new URL('.', import.meta.url)),
    plugins: [{ name: 'files', enforce: 'pre', resolveId: id => basename(id) in files ? basename(id) : undefined, load: id => files[id] }, azeroth({ typeCheck: false })],
    build: { write: false, lib: { entry: 'entry.js', name: 'app', formats: ['iife'] } }
});

test('text in markup is the same however a page gets it', async t =>
{
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const said = [];
    page.on('console', message => said.push(message.text()));
    page.on('pageerror', error => said.push(error.message));
    let served = '';
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html><title>t</title><main>${ served }</main>` }));
    const load = async html =>
    {
        served = html;
        await page.goto('http://page.test/');
        await page.addScriptTag({ content: bundle.output[0].code });
    };
    const shown = () => page.evaluate(() => [document.querySelector('main').textContent, document.querySelector('main [title]')?.title]);

    for (const [i, [what, , text, title]] of CASES.entries())
    {
        await t.test(what, async () =>
        {
            for (const name of [`Case${ i }`, `Branch${ i }`])
            {
                await load('');
                const html = await page.evaluate(component => [true, false].map(markers => window.app.renderToString(() => window.app[component](), { markers })), name);
                await page.evaluate(component => window.app.render(() => window.app[component](), document.querySelector('main')), name);
                assert.deepEqual(await shown(), [text, title], `${ name } built by the browser`);
                await load(html[1]);
                assert.deepEqual(await shown(), [text, title], `${ name } served without markers`);
                await load(html[0]);
                assert.deepEqual(await shown(), [text, title], `${ name } served`);
                const written = await page.evaluate(component =>
                {
                    const watch = new MutationObserver(() => undefined);
                    watch.observe(document.querySelector('main'), { subtree: true, childList: true, characterData: true, attributes: true });
                    window.app.hydrate(() => window.app[component](), document.querySelector('main'));
                    return watch.takeRecords().map(record => record.type);
                }, name);
                assert.deepEqual([await shown(), written], [[text, title], []], `${ name } hydrated`);
            }
        });
    }
    assert.deepEqual(said, []);
});

test('a character reference gives what the browser reads', async t =>
{
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent('<!doctype html><title>t</title><main></main>');
    await page.addScriptTag({ content: bundle.output[0].code });
    assert.deepEqual(await page.evaluate(references =>
    {
        window.app.render(() => window.app.References(), document.querySelector('main'));
        const template = document.createElement('template');
        return references.filter((written, i) =>
        {
            template.innerHTML = `<p title="${ written }">${ written }</p>`;
            const [read, shown] = [template.content.firstChild, document.querySelectorAll('li')[i]];
            return read.title !== shown.title || read.textContent !== shown.textContent;
        });
    }, REFERENCES), []);
});
