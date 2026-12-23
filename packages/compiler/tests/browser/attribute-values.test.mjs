import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { azeroth } from '@azerothjs/compiler';
import { chromium } from 'playwright-core';
import { build } from 'vite';

// What an element does with an attribute, which no DOM without a browser shows. Every component is rendered in the
// browser, and served and hydrated.
const [bundle] = await build({
    configFile: false,
    logLevel: 'error',
    plugins: [azeroth()],
    build: { write: false, lib: { entry: fileURLToPath(new URL('./Gallery.azeroth', import.meta.url)), name: 'gallery', formats: ['iife'] } }
});
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const PROPS = { Words: { off: false, on: true }, Switches: { zero: 0, empty: '' }, Fields: { none: undefined, off: false, nan: NaN }, Sounds: { quiet: true, box: { current: null } }, Loads: {}, Refreshed: {}, Choice: {} };

/** A second of silence. */
function silence()
{
    const wav = Buffer.alloc(8044, 128);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(8036, 4);
    wav.write('WAVEfmt ', 8);
    [16, 65537, 8000, 8000, 524289].forEach((word, i) => wav.writeUInt32LE(word, 16 + i * 4));
    wav.write('data', 36);
    wav.writeUInt32LE(8000, 40);
    return wav;
}

/** One origin for the pages, the script and what they load. `asked` lists what an element asked for. */
async function serve(t)
{
    const pages = new Map();
    const asked = [];
    const server = createServer((request, response) =>
    {
        const [path, query] = request.url.split('?');
        if (query !== undefined)
        {
            asked.push(request.url);
        }
        const [type, body] = path === '/gallery.js' ? ['text/javascript', bundle.output[0].code]
            : path === '/pixel' ? ['image/png', PIXEL]
                : path === '/sound' ? ['audio/wav', silence()]
                    : path === '/frame' ? ['text/html; charset=utf-8', '<!doctype html><title>f</title>']
                        : ['text/html; charset=utf-8', `<!doctype html><title>t</title><div id="app">${ pages.get(path) ?? '' }</div><script src="/gallery.js"></script>`];
        response.writeHead(path === '/none' ? 404 : 200, { 'content-type': type, 'cache-control': 'no-store' });
        response.end(body);
    });
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    t.after(() => server.close());
    return { origin: `http://127.0.0.1:${ server.address().port }`, pages, asked };
}

/** Opens a page with the component on it: rendered in the browser, only served, or hydrated once everything has loaded and `before` has run. */
async function open(page, site, name, how, before = () => undefined)
{
    if (how !== 'rendered')
    {
        await page.goto(`${ site.origin }/blank`);
        site.pages.set(`/${ name }`, await page.evaluate(([component, props]) =>
            window.gallery.renderToString(() => window.gallery[component](props)), [name, PROPS[name]]));
        site.asked.length = 0;
    }
    await page.goto(`${ site.origin }/${ how === 'rendered' ? 'blank' : name }`, { waitUntil: 'load' });
    if (how === 'served')
    {
        return;
    }
    await page.evaluate(before);
    await page.evaluate(([mount, component, props]) =>
    {
        window.heard = [];
        window.gallery[mount](() => window.gallery[component]({ ...props, heard: what => window.heard.push(what) }), document.getElementById('app'));
    }, [how === 'hydrated' ? 'hydrate' : 'render', name, PROPS[name]]);
}

/** Whether pulling at the element starts a drag. */
async function drags(page, id)
{
    await page.evaluate(() =>
    {
        window.dragged = false;
        document.addEventListener('dragstart', () => { window.dragged = true; }, { once: true, capture: true });
        getSelection().removeAllRanges();
    });
    const box = await page.locator(`#${ id }`).boundingBox();
    await page.mouse.move(box.x + 8, box.y + 8);
    await page.mouse.down();
    await page.mouse.move(box.x + 60, box.y + 60, { steps: 8 });
    await page.mouse.up();
    await page.keyboard.press('Escape');
    return page.evaluate(() => window.dragged);
}

test('attributes do what their values say in Chromium', async t =>
{
    const site = await serve(t);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    for (const how of ['rendered', 'hydrated'])
    {
        await t.test(`a boolean is the word of its attribute, ${ how }`, async scenario =>
        {
            const page = await browser.newPage();
            scenario.after(() => page.close());
            await open(page, site, 'Words', how);
            const dragged = {};
            for (const id of ['img', 'img-literal', 'img-variable', 'img-branch', 'card', 'card-bare'])
            {
                dragged[id] = await drags(page, id);
            }
            assert.deepEqual(dragged, { img: true, 'img-literal': false, 'img-variable': false, 'img-branch': false, card: true, 'card-bare': true });
            assert.deepEqual(await page.evaluate(() => ['code', 'note'].map(id => document.getElementById(id)).map(el => [el.spellcheck, el.translate])),
                [[false, false], [true, true]]);
            assert.deepEqual(await page.evaluate(() => [document.querySelector('p').isContentEditable, document.getElementById('chip').isContentEditable]), [true, false]);
            assert.match(await page.locator('#pressed').ariaSnapshot(), /button "pressed" \[pressed\]/);
            assert.match(await page.locator('#named').ariaSnapshot(), /button "Save"/);
        });

        await t.test(`a boolean attribute is as its value says, ${ how }`, async scenario =>
        {
            const page = await browser.newPage();
            scenario.after(() => page.close());
            await open(page, site, 'Switches', how);
            assert.deepEqual(await page.evaluate(() => ['quoted', 'zero', 'empty'].map(id => document.getElementById(id).disabled)), [true, false, false]);
            assert.deepEqual(await page.evaluate(() => ['checked', 'unchecked'].map(id => document.getElementById(id).checked)), [true, false]);
            assert.equal(await page.locator('#shown').isVisible(), true);
            // A stylesheet is switched by its property: the element has no such attribute.
            const styled = () => page.locator('#shown').evaluate(el => getComputedStyle(el).color === 'rgb(1, 2, 3)');
            const seen = [await styled()];
            for (let i = 0; i < 2; i++)
            {
                await page.locator('#switch').click();
                seen.push(await styled());
            }
            assert.deepEqual(seen, [true, false, true]);
        });
    }
    for (const how of ['rendered', 'served', 'hydrated'])
    {
        await t.test(`a form posts its values, ${ how }`, async scenario =>
        {
            const page = await browser.newPage();
            scenario.after(() => page.close());
            const errors = [];
            page.on('pageerror', error => errors.push(error.message));
            await open(page, site, 'Fields', how);
            assert.deepEqual(await page.evaluate(() => Object.fromEntries(new FormData(document.querySelector('form')))),
                { text: '', flag: 'false', literal: 'true', box: 'on', area: '', pick: 'Any', wanted: 'false' });
            // A bar without a number has no position, and an item without one counts on.
            assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('progress')].map(bar => bar.position)), [-1, -1, 0]);
            assert.equal(await page.evaluate(() => document.querySelector('li').hasAttribute('value')), false);
            assert.deepEqual(errors, []);
        });
    }

    for (const how of ['rendered', 'hydrated'])
    {
        await t.test(`a select follows an option whose value changes in place, ${ how }`, async scenario =>
        {
            const page = await browser.newPage();
            scenario.after(() => page.close());
            await open(page, site, 'Choice', how);
            // Read before the select's own observer has run.
            assert.equal(await page.evaluate(() =>
            {
                document.getElementById('arrive').click();
                return document.getElementById('choice').value;
            }), 'z');
        });
    }

    const muted = page => page.evaluate(() => Object.fromEntries([...document.querySelectorAll('video, audio')].map(el => [el.id, el.muted])));
    const QUIET = { literal: true, bound: true, branch: true, child: true, kept: true, loud: false };
    for (const how of ['rendered', 'hydrated'])
    {
        await t.test(`a sound is muted wherever it is built, and follows its value, ${ how }`, async scenario =>
        {
            const page = await browser.newPage();
            scenario.after(() => page.close());
            await open(page, site, 'Sounds', how);
            assert.deepEqual(await muted(page), QUIET);
            await page.locator('#switch').click();
            assert.deepEqual(await muted(page), { ...QUIET, bound: false });
            await page.locator('#switch').click();
            assert.deepEqual(await muted(page), QUIET);
        });
    }
    await t.test('hydration leaves the sound as the person has switched it', async scenario =>
    {
        const page = await browser.newPage();
        scenario.after(() => page.close());
        await open(page, site, 'Sounds', 'hydrated', () =>
        {
            for (const el of document.querySelectorAll('video, audio'))
            {
                el.muted = !el.muted;
            }
        });
        assert.deepEqual(await muted(page), { literal: false, bound: false, branch: false, child: false, kept: false, loud: true });
    });
    await t.test('hydration loads nothing again, except for a component that waits to hear of it', async scenario =>
    {
        const page = await browser.newPage();
        scenario.after(() => page.close());
        await open(page, site, 'Loads', 'hydrated');
        // Everything had loaded before hydration, so only another load can be heard.
        await page.waitForFunction(() => window.heard.length >= 4);
        assert.deepEqual((await page.evaluate(() => window.heard)).sort(), ['audio', 'error', 'iframe', 'img']);
        assert.deepEqual(site.asked.filter(url => !url.endsWith('heard')).sort(), ['/frame?clicked', '/frame?passed', '/frame?quiet', '/sound?quiet']);
    });
    for (const how of ['rendered', 'hydrated'])
    {
        await t.test(`an update with the same address loads nothing again, ${ how }`, async scenario =>
        {
            const page = await browser.newPage();
            scenario.after(() => page.close());
            site.asked.length = 0;
            await open(page, site, 'Refreshed', how);
            const loaded = id => page.waitForFunction(end => ['audio', 'img', 'iframe'].every(tag => performance.getEntriesByType('resource')
                .some(entry => entry.initiatorType === tag && entry.name.endsWith(end))), `user${ id }`);
            await loaded(1);
            for (let i = 0; i < 3; i++)
            {
                await page.locator('#same').click();
            }
            await page.locator('#next').click();
            await loaded(2);
            assert.deepEqual([...site.asked].sort(), ['/frame?user1', '/frame?user2', '/pixel?user1', '/pixel?user2', '/sound?user1', '/sound?user2']);
        });
    }
});
