import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { azeroth } from '@azerothjs/compiler';
import { chromium } from 'playwright-core';
import { build } from 'vite';

// The children of a <template> are its content, not the element's own, which only a browser tells apart.
const [bundle] = await build({
    configFile: false,
    logLevel: 'error',
    plugins: [azeroth()],
    build: { write: false, lib: { entry: fileURLToPath(new URL('./Leaflet.azeroth', import.meta.url)), name: 'leaflet', formats: ['iife'] } }
});
const held = (text, choice, list) => ({
    static: '<b>Stock receipt</b>', hole: text, mixed: `is <b title="${ text }">${ text }</b>!`, choice, list, outer: `<b>out</b><template><i>${ text }</i></template>`,
    owned: text, branch: `<b>${ text }</b>`, rows: `<tr><td>${ text }</td></tr>`
});

for (const mode of ['rendered', 'hydrated'])
{
    test(`a template that is ${ mode } holds its children in its content`, async t =>
    {
        const browser = await chromium.launch();
        t.after(() => browser.close());
        const page = await browser.newPage();
        await page.setContent(`<!doctype html><div id="app"></div><pre id="out"></pre><script>${ bundle.output[0].code.replaceAll('</script', '<\\/script') }
            leaflet.run(document.getElementById('app'), document.getElementById('out'), '${ mode }');</script>`);
        await page.locator('#out:not(:empty)').waitFor({ state: 'attached' });
        assert.deepEqual(JSON.parse(await page.locator('#out').textContent()), {
            first: held('one', '<b>first</b>', '<li>a</li><li>b</li>'), second: held('two', '<i>second</i>', '<li>b</li><li>c</li>'), loose: 0, kept: true, said: []
        });
    });
}
