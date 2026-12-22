// Benchmarks over the BUILT packages: run `npm run build` first. Each case is timed over several rounds and
// reports its median, so one slow round does not decide the result. Use it to find out whether a change helped
// before keeping it, not as a gate: timings from different machines, or from a busy one, do not compare.
//
//   npm run bench                              every case
//   npm run bench -- ssr cache                 the cases whose name contains one of these words
//   npm run bench -- --save before.json        also write the medians to a file
//   npm run bench -- --compare before.json     show each case beside a saved run
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const valueOf = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const saveTo = valueOf('--save');
const baseline = valueOf('--compare') === undefined ? {} : JSON.parse(readFileSync(valueOf('--compare'), 'utf8'));
const words = args.filter((arg, i) => !arg.startsWith('--') && !['--save', '--compare'].includes(args[i - 1]));

const packages = fileURLToPath(new URL('../packages/', import.meta.url));
if (!existsSync(`${ packages }azerothjs/dist/index.js`))
{
    console.error('bench: the packages are not built. Run `npm run build` first.');
    process.exit(1);
}
const load = (path) => import(new URL(`../packages/${ path }`, import.meta.url).href);

const { batch, cached, createEffect, createMemo, createRoot, createSignal, For, h, renderToString } = await load('azerothjs/dist/index.js');
const { App, RadixRouter, json, runInWorkUnit } = await load('http/dist/index.js');
const { array, number, object, string } = await load('schema/dist/index.js');
const { createLogger, ndjsonSink } = await load('logger/dist/index.js');
const { generateModule } = await load('compiler/dist/codegen.js');

const results = {};

/** Runs `body` until it is warm, then times it; `count` is how many operations one call performs. */
async function bench(name, count, body, { warmup = 4, rounds = 15 } = {})
{
    if (words.length > 0 && !words.some((word) => name.includes(word)))
    {
        return;
    }
    for (let i = 0; i < warmup; i++)
    {
        await body();
    }
    const times = [];
    for (let i = 0; i < rounds; i++)
    {
        const started = performance.now();
        await body();
        times.push(performance.now() - started);
    }
    const nanoseconds = times.sort((a, b) => a - b)[times.length >> 1] * 1e6 / count;
    results[name] = Math.round(nanoseconds);

    const shown = nanoseconds >= 1e6 ? `${ (nanoseconds / 1e6).toFixed(2) } ms` : nanoseconds >= 1e4 ? `${ (nanoseconds / 1e3).toFixed(1) } us` : `${ nanoseconds.toFixed(0) } ns`;
    const before = baseline[name];
    const change = before === undefined ? '' : `   ${ ((nanoseconds / before - 1) * 100).toFixed(0).padStart(4) }% against the saved run`;
    console.log(`${ name.padEnd(52) } ${ shown.padStart(10) } each${ change }`);
}

// Reactivity.
await bench('signal: create', 100_000, () => createRoot((dispose) =>
{
    for (let i = 0; i < 100_000; i++)
    {
        createSignal(i);
    }
    dispose();
}));
await bench('signal: write that runs one effect', 100_000, () => createRoot((dispose) =>
{
    const [read, write] = createSignal(0);
    createEffect(() => void read());
    for (let i = 1; i <= 100_000; i++)
    {
        write(i);
    }
    dispose();
}));
await bench('signal: write that runs 1,000 effects, per effect', 100_000, () => createRoot((dispose) =>
{
    const [read, write] = createSignal(0);
    for (let i = 0; i < 1000; i++)
    {
        createEffect(() => void read());
    }
    for (let i = 1; i <= 100; i++)
    {
        write(i);
    }
    dispose();
}));
await bench('memo: write through a chain of 1,000, per memo', 100_000, () => createRoot((dispose) =>
{
    const [read, write] = createSignal(0);
    let last = read;
    for (let i = 0; i < 1000; i++)
    {
        const previous = last;
        last = createMemo(() => previous() + 1);
    }
    createEffect(() => void last());
    for (let i = 1; i <= 100; i++)
    {
        write(i);
    }
    dispose();
}));
await bench('batch: 1,000 writes seen by one effect, per write', 100_000, () => createRoot((dispose) =>
{
    const signals = Array.from({ length: 1000 }, (_, i) => createSignal(i));
    createEffect(() => signals.forEach(([read]) => read()));
    for (let i = 0; i < 100; i++)
    {
        batch(() => signals.forEach(([, write]) => write((value) => value + 1)));
    }
    dispose();
}));

// Server rendering.
const cards = Array.from({ length: 200 }, (_, i) => ({
    id: i,
    title: i % 5 === 0 ? `Tom & Jerry's "${ i }"` : `Product ${ i }`,
    href: `/products/${ i }?ref=home&pos=${ i }`,
    body: 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor. '.repeat(2)
}));
await bench('ssr: a page of 200 cards', 1, () => void renderToString(() => h('main', { class: 'layout' }, ...cards.map((card) =>
    h('article', { class: 'card', 'data-id': String(card.id) },
        h('h2', {}, card.title),
        h('p', { class: 'body' }, card.body),
        h('a', { href: card.href, title: card.title }, 'Read more'))))), { warmup: 200, rounds: 200 });
await bench('ssr: a <For> of 1,000 rows', 1, () => void renderToString(() => h('ul', {}, For({
    each: () => cards.concat(cards, cards, cards, cards).map((card, i) => ({ ...card, id: i })),
    key: (card) => card.id,
    children: (card) => h('li', {}, () => (typeof card === 'function' ? card() : card).title)
}))), { warmup: 100, rounds: 100 });

// HTTP, without a socket.
const app = new App();
app.get('/users/:id/posts/:post', ({ params }) => json({ id: params.id, post: params.post }));
const requests = Array.from({ length: 2000 }, (_, i) => new Request(`http://local/users/${ i }/posts/9`));
await bench('http: route with two params answering JSON', requests.length, async () =>
{
    for (const request of requests)
    {
        await app.handle(request);
    }
});
const router = new RadixRouter();
for (let i = 0; i < 200; i++)
{
    router.insert('GET', `/r${ i }/:a/x`, i);
}
await bench('http: match one of 200 routes', 100_000, () =>
{
    for (let i = 0; i < 100_000; i++)
    {
        router.match('GET', '/r150/abc/x');
    }
});

// The rest.
const user = object({ id: number(), name: string(), email: string(), tags: array(string()) });
await bench('schema: parse a small object', 100_000, () =>
{
    for (let i = 0; i < 100_000; i++)
    {
        user.safeParse({ id: 1, name: 'Ada', email: 'ada@example.com', tags: ['x', 'y', 'z'] });
    }
});
const logger = createLogger({ sink: ndjsonSink({ stream: { write: () => true } }) });
await bench('logger: one JSON line with three fields', 50_000, () =>
{
    for (let i = 0; i < 50_000; i++)
    {
        logger.info('request', { method: 'GET', path: '/x', ms: 1.2 });
    }
});
const component = `export default component Card(props: { title: string })
{
    state n = 0;
    derived twice = n * 2;

    <div class="card" class:on={ n > 0 }><h2>{ props.title }</h2><button onClick={ () => n++ }>{ n } { twice }</button></div>
}
`;
await bench('compiler: compile a small component', 1, () => void generateModule(component, 'Card.azeroth'), { warmup: 20, rounds: 40 });

// The data cache, each time in a scope of its own, as on a server. LAST, because the garbage it makes would slow
// whatever ran after it. The two sizes should cost about the same per entry; a gap means that settling a fetch
// has started to depend on how much the cache holds.
for (const size of [2_500, 20_000])
{
    const family = cached(`bench-${ size }`, (n) => Promise.resolve(n), { retain: 60_000 });
    await bench(`cache: fill one scope with ${ size.toLocaleString('en') } entries, per entry`, size, async () =>
    {
        await runInWorkUnit(() => Promise.all(Array.from({ length: size }, (_, n) => family(n))));
    }, { warmup: 1, rounds: 3 });
}

if (saveTo !== undefined)
{
    writeFileSync(saveTo, `${ JSON.stringify(results, null, 4) }\n`);
    console.log(`\nSaved to ${ saveTo }.`);
}
// The compiler keeps a parser process alive for the life of this one.
process.exit(0);
