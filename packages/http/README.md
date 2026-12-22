<div align="center">

<img src="https://raw.githubusercontent.com/AzerothJS/AzerothJS/main/assets/tile-dark.png" alt="AzerothJS" width="120" />

# @azerothjs/http

**AzerothJS server kernel - web-standard Request/Response HTTP stack (no third-party dependencies) where every request is a reactive root**

[![npm](https://img.shields.io/npm/v/%40azerothjs%2Fhttp?color=2ea44f)](https://www.npmjs.com/package/@azerothjs/http)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/AzerothJS/AzerothJS/blob/main/LICENSE)
[![Node >= 22](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org)

</div>

---

Part of [AzerothJS](https://github.com/AzerothJS/AzerothJS) - the fine-grained fullstack framework. This is the server half: a web-standard HTTP stack for Node >= 22, written from scratch with no third-party dependencies (it builds only on sibling `@azerothjs/*` packages - the reactive request root, schema validation, and the logger).

---

## Install

> [!NOTE]
> ESM-only, Node >= 22. `azerothjs` is a REQUIRED peer: the kernel wires per-request
> reactive-root isolation into the `azerothjs` runtime, and both halves must share one copy of
> it, so it is installed alongside rather than bundled.

```sh
npm install @azerothjs/http azerothjs
```

---

## Overview

Handlers are `(context) => Response` on WHATWG types - one context carries the request, params, URL, and middleware additions. Node's `http`/`http2`
appear only in edge adapters, which buys three things at once: the same app serves on any
fetch-shaped runtime through [`toFetchHandler`](#-other-runtimes---bun-deno-workers-vercel-edge),
`app.handle(new Request(...))` is the entire integration-testing story
(no sockets, no inject shim), and "headers already sent" or double-send are unrepresentable -
a handler returns exactly one `Response`.

> `app.handle` itself returns the kernel's fast internal response, not a host-constructed
> `Response`. It is the right thing to call in a test; a non-Node runtime needs
> `toFetchHandler(app)`, which is one line. See the runtimes section below.

```ts
import { App, json, readJson } from '@azerothjs/http';
import { serve } from '@azerothjs/http/node';

const app = new App();

// One `context` per handler: the request, the params (typed from the pattern), the
// URL, and whatever middleware added. Return a Response - never mutate an argument.
app.get('/users/:id', (context) => json({ id: context.params.id }));

app.post('/users', async ({ request }) =>
{
    const body = await readJson<{ name: string }>(request); // limits ON; bad input -> 400/413/415
    return json({ created: body.name }, { status: 201 });
});

const served = await serve(app, { port: 3000 });
// served.shutdown(): graceful - drain in-flight responses up to the grace period, destroy
// what remains (held WebSockets exit in milliseconds, not after the grace), then close.
```

Scaffold a complete runnable server like this - a custom error envelope, a scoped `with`
guard, and graceful shutdown, in one file with no build step - with
`npm create azeroth@latest` (the backend template).

---

## Development

There is no build step in the dev loop. Node >= 22 runs TypeScript directly, so
the whole story is one command:

```sh
node --watch src/main.ts   # runs the server, restarts on any change it imports
```

Wire it as your `dev` script and that is the entire setup - no bundler, no
`tsc -w` in a second terminal. The dev *run* pulls in nothing; the only dev
dependencies are the two the type-check gate needs (`typescript` for `tsc`, and
`@types/node` so `tsc` can resolve the `node:http` types this package's adapters
reference):

```jsonc
// package.json
{
    "type": "module",
    "scripts": {
        "dev": "node --watch src/main.ts",
        "start": "node src/main.ts",
        "typecheck": "tsc --noEmit"
    },
    "devDependencies": {
        "typescript": "^5.7.0",
        "@types/node": "^24.0.0"
    }
}
```

Node's native TypeScript is *strip-only*: it erases types and runs, it does not
check them. So type errors never block `node --watch` (you keep moving), and
`tsc --noEmit` stays a separate gate you run in CI or on save. A minimal
`tsconfig.json` for that gate, matching the `.ts` import extensions Node wants -
`types: ["node"]` is what silences the `Cannot find name 'node:http'` errors from
the adapter typings:

```jsonc
{
    "compilerOptions": {
        "module": "nodenext",
        "moduleResolution": "nodenext",
        "allowImportingTsExtensions": true,
        "noEmit": true,
        "strict": true,
        "types": ["node"]
    }
}
```

Relative imports carry the `.ts` extension (`import { x } from './x.ts'`) - that
is what Node resolves at runtime, and the tsconfig above lets `tsc` accept it too.

**When you do need a build step:** only if something in your stack relies on
`emitDecoratorMetadata` - a decorator-driven ORM (TypeORM, etc.) reads type
metadata that strip-only execution does not emit. Then compile with `tsc` and run
`node --watch dist/main.js`. A plain `@azerothjs/http` app needs none of that.

---

## The typed API layer - `@azerothjs/http/api`

The typed API system lives in this package as the `./api` subpath: declare each
feature once with `feature()` - routes, schemas, guards, handlers, docs, colocated,
with `routes.form`/`routes.raw`/`routes.stream` making uploads, webhooks and SSE first-class -
`register` it (boundary validation, the typed reply channel), export OpenAPI from
the same declaration, and consume it in the browser through the fully inferred
client at `@azerothjs/http/api/shared` (`typeof` the server's features plus a
two-fields-per-route manifest; client-safe: it never drags server code into a
bundle). The full guide: [docs/api.md](./docs/api.md).

---

## Calling your own api in process

A page rendered on the server often needs what its own api already serves. That call does not
have to go out to a socket and back: when the render is answering a request that carries the
api, the same typed client dispatches through `app.handle` in process, with the visitor's
identity and none of the round trip. An ISR page's shared render, which answers no one visitor,
reaches the api too, anonymously: see the first rule below.

```ts
// the same module the browser imports
export const client = createClient<typeof api>(manifest, { baseUrl: '/api' });

// a page loader - in the browser this is a fetch, on the server it is an in-process dispatch
{ path: '/guestbook', component: GuestBook, render: 'server', loader: () => client.guestbook.list() }
```

Nothing is switched on: the client decides per call, and the rules are the same on every host.

- **It needs an ambient page request, or an ISR render.** The in-process route exists inside a
  guard walk, a loader, or a per-request render on the GET path, and inside a page action BODY,
  which its POST's authorizing walk already gave the request and the bridge. An ISR page's shared
  render (its first render and every regeneration) reaches the api anonymously instead: only the
  api registered on the App `mountPages` is given (`devPages` lends the api its `routes` callback
  registers to the pages App it builds; see `@azerothjs/kit`'s dev divergences), at
  `http://localhost`, GET and HEAD only, with no cookie, header or Host of the visitor and
  `accept-language` set to the page's language, in the async context the pages were mounted in (a
  store entered before the mount is visible; see `@azerothjs/kit` for a mount made while a request
  is being answered). A call that lands on a page instead of an api route (a path no api route
  answers, or one a page's path shadows) is refused by name, unless an edge layer before the page
  rebuilds the Request, and an answer that sets a cookie is refused by name, because the page it
  fills is served to every visitor. Cron, a ws handler and a build-time prerender answer no
  request of their own, and a call from one of those takes the named throw below.
- **A relative `baseUrl` only.** `/api` means "this origin", which in a browser is `location`
  and on a server is the request being answered. An absolute one - a scheme in any case, or a
  leading `//` - says "go over the wire" and is never dispatched in process, and the dispatcher
  refuses a url on another authority by name whoever hands it one.
- **One `register` per App.** The record a request root reads is per App and the last call wins,
  so mount every group in one `register` call rather than in two.
- **An explicit `ClientOptions.fetch` wins.** It is chosen before either self-selected transport
  and keeps its own inert base (`http://localhost`), so an app-supplied transport is never handed
  an authority derived from the request being answered.
- **GET and HEAD only.** A write dispatched in process would carry a forwarded cookie through
  the App's own guards while the edge pipeline around it never ran, so any other method is
  refused by name - at the call site, and again in the dispatcher, so the rule holds for anyone
  holding the request. Call a write from the browser, or over the wire with an absolute baseUrl.
- **An allowlist carries identity, and nothing else.** `forwardIdentity` copies `cookie`,
  `authorization` and `accept-language`, and only where the call has not set them itself, so
  `ClientOptions.headers: { authorization }` is never overwritten by the visitor's. `host`,
  `content-length`, the hop-by-hop set, `origin`, `referer`, `sec-fetch-*`, `x-forwarded-*`,
  conditional and range headers, the csrf header and `accept-encoding` are all refused by
  construction. The correlation id is stamped from the trusted request id rather than the
  inbound header, so sub-call log lines correlate without trusting a client-forged value.
- **A sub-call enters at `app.handle`.** It runs the App's own middleware, guards and validation
  but NOT an outer `pipeline(app, requestId(), securityHeaders(), csrfCookie(), rateLimit())`,
  which composes outside. Authorization that lives in a pipeline layer rather than in a guard is
  not applied to it. `csrfProtect` is not one of those layers - it is a guard by type, so every
  csrf spelling this package offers runs inside `app.handle` and therefore on the in-process leg
  too.
- **Keep `rateLimit` in the pipeline.** Installed with `app.use` it DOES run in process, and its
  default key throws 500 `rate-limit-key-unavailable` there, because an in-process request has
  no peer. That is also why `clientIp` is not forwarded: copying it would count one visitor twice
  against an ip-keyed limit. The same holds on an ISR page's shared call, so a `rateLimit` under
  `app.use` turns every ISR page whose loader calls the api into a 500.
- **Compress on the way out.** The client's response reader does not decode a content-encoding
  and no `accept-encoding` is forwarded, so a host that composes `compressResponse` INSIDE its
  App rather than around it breaks the in-process leg.
- **A real nested root.** The sub-call gets its own scope, its own `createStore` state, its own
  cleanups and its own data cache from the handler's first await on, so an api middleware cannot
  write the page's request-scoped stores. It inherits the page request's `AbortSignal` (a shared
  ISR call has no page request and carries none), so a disconnect reaches the handler and its
  `onWorkUnitCleanup` runs. Where it declares a
  `responseTimeoutMs` of its own, the deadline it keeps is the tighter of that and the enclosing
  root's REMAINING time, so a page half way through its budget cannot open a sub-call with a
  fresh full one; an App that declares none is unbounded here as it always was, and the page's
  own deadline is what answers the client.
- **Redirects are never followed, and the caps still hold.** A 3xx surfaces as an `ApiError`, so
  a forwarded cookie is never replayed to a `Location`, and `maxResponseBytes` bounds the body
  exactly as it does over the wire.

When a relative baseUrl finds no ambient request carrying the api, no ISR render whose pages App
has an api registered, and no browser `location`, the call throws an error naming every cause -
no api registered on this App or any enclosing root; an ISR render of pages mounted on an App
with no api registered on it (an ISR page reaches only the api registered on the App
`mountPages` is given, never one on an enclosing App; under `devPages`, the api its `routes`
callback registers); no request root around the call, and a work unit other than an ISR render
(cron, ws) is not one; a call from outside a guard walk, a loader or a per-request render; a
build-time prerender, which answers no request (leave the page's params out of `staticParams` so
a request renders it, read its data without the client, or render it with `render: 'server'`);
or an SSR bundle that resolved its own second copy of `azerothjs` (check `ssr.external`). That
replaces the `TypeError: fetch failed` against `http://localhost` such a call used to produce.

`forwardIdentity(from, to)` is exported for a host building a dispatcher of its own: it applies
the allowlist above and returns the request to hand to `app.handle`.

```ts
import { forwardIdentity } from '@azerothjs/http';

const answer = await app.handle(forwardIdentity(pageRequest, new Request('https://app.example/api/me')));
```

---

## Errors

Throw from anywhere: a handler, middleware, or code they call. The app turns whatever was thrown into one
response shape, `{ error: { code, message, details? } }`.

```ts
import { App, ConflictError, HttpError, NotFoundError } from '@azerothjs/http';

const app = new App();

app.get('/users/:id', async ({ params }) =>
{
    const user = await users.find(params.id);
    if (user === undefined)
    {
        throw new NotFoundError(`No user ${ params.id }.`, { code: 'user-not-found' });
    }
    return Response.json(user);
});

throw new ConflictError('That email is taken.', { details: { field: 'email' } });
throw new HttpError(402, 'Your trial has ended.', { code: 'trial-ended' });
```

| Class | Status | Default `code` |
| --- | --- | --- |
| `BadRequestError` | 400 | `bad-request` |
| `UnauthorizedError` | 401 | `unauthorized` |
| `ForbiddenError` | 403 | `forbidden` |
| `NotFoundError` | 404 | `not-found` |
| `MethodNotAllowedError(allowed)` | 405 | `method-not-allowed`, with an `Allow` header |
| `ConflictError` | 409 | `conflict` |
| `PayloadTooLargeError` | 413 | `payload-too-large` |
| `UnsupportedMediaTypeError` | 415 | `unsupported-media-type` |
| `ValidationError(fields)` | 422 | `validation-failed`, with `details.fields` |
| `TooManyRequestsError(seconds)` | 429 | `too-many-requests`, with a `Retry-After` header |
| `HttpError(status, message, options)` | any | from the status |

Clients can rely on `code`; treat `message` as text for people. `HttpError` also takes `details`, `headers`,
`cause` and `expose`.

**What the client sees.** The message and details of a 4xx error are sent. For a 5xx error, or anything
thrown that is not an `HttpError`, the client gets "Internal server error" and nothing else, because those
messages tend to hold connection strings and queries. `expose: true` sends the message anyway, and
`new App({ dev: true })` sends messages and stacks. Never use `dev` in production.

**Hearing about errors.** `new App({ onError })` is called with the thrown value and the `HttpError` it became.
`serializeError` replaces the response shape with your own.

## What is in the box

- **Radix router** - no regex, O(segments), route conflicts FAIL BOOT with a printable
  table; 405 + `Allow` distinguished from 404; params typed from the pattern string.
- **One error path** - every throw (sync or async) becomes a stable wire shape
  `{ error: { code, message, details? } }`; 4xx messages cross the wire, 5xx internals stay
  home; `ValidationError.details.fields` is the exact map `azerothjs`'s form `setError`
  consumes. Speak your own envelope with `new App({ serializeError })` - one place to reshape
  the body (route-miss 404s included), the same guarantees.
- **Bodies with limits on by default** - JSON, urlencoded, raw, and a from-scratch
  multipart/form-data parser (byte-exact, capped on three axes). Uploads beyond memory
  use the pull-based twin: `streamMultipart(request)` iterates parts as they arrive,
  each file payload a ReadableStream piped straight to its sink (disk, object storage).
- **A request is a reactive root** - `createStore` state is request-isolated across
  `await` (the same isolation SSR renders have), and `onWorkUnitCleanup` teardown ALWAYS
  runs: success, throw, or client disconnect. The disconnect `AbortSignal` rides on
  `request.signal`.
- **Typed middleware** - a middleware takes the same `context` and RETURNS its additions
  (an object merged flat onto the context downstream), a `Response` to short-circuit
  (guards), or nothing; ordering is lexical; no `next()`. `app.use()` accumulates the
  additions in the type system; `app.with(mw)` scopes a middleware to just the routes
  registered through it - `app.with(requireAuth).get(...)` - so auth/throttle live at
  registration, not as a repeated guard call inside every handler.
- **Server-Sent Events** - `sse()` produces exactly what the frontend `stream` keyword
  (`createStream({ parse: 'sse' })`) consumes: framed events, comment heartbeats, `[DONE]`.
- **The rest of a real server** - cookies (loud `__Host-`/SameSite validation), static
  files (traversal-safe, etags, 304s, single-range `Range`/`If-Range` 206s for media
  seeking and download resume; the containment decision is exported as `containedFile` for
  any server that maps a path to a file under a directory), negotiated compression (br/gzip/deflate, event streams
  and partial responses exempt), typed env config that reports every problem in ONE boot error,
  structured logging as an interface, graceful shutdown, HTTP/1.1 + h2c adapters.

---

## Serving compressed responses on Node

The production static handler uses a curated extension table. For example,
`.gltf` is served as `model/gltf+json`, `.glb` as `model/gltf-binary`, and
`.webmanifest` as `application/manifest+json`. Browsers can import the JSON
formats as JSON modules and open `.htm` and `.xhtml` as documents. Unlisted
extensions, including `.ts`, use `application/octet-stream`. Vite's development
server can recognize additional formats.

Place `compress()` first in the public pipeline to negotiate Brotli, gzip or
deflate for eligible responses. Live Brotli defaults to quality 5. Gzip uses
the zlib default. Both levels and the minimum declared body size are configurable.
Live compression also covers binary glTF models, TTF and OTF fonts, and BMP images.
WOFF, WOFF2 and ICO files retain their original bytes under live compression.

```ts
import { App, pipeline } from '@azerothjs/http';
import { compress, serve, staticFiles } from '@azerothjs/http/node';

const app = new App();
app.get('/assets/*path', staticFiles('./dist/assets', { precompressed: true }));
await serve(pipeline(app, compress({ threshold: 1024, brotliQuality: 5, gzipLevel: 6 })));
```

A static mount with `precompressed: true` checks for fresh `.br` and `.gz` files
beside the original and uses the highest-ranked available encoding. A byte-range
request uses the original file. Stored files advertise their encoded lengths.
Live compression streams the result and uses a weak ETag because codec settings
and chunk boundaries can change the encoded bytes. Both paths support conditional
GET and HEAD. Responses that can vary by encoding carry `Vary: Accept-Encoding`
even when the client receives identity.

A static mount can supply `allowFile(file, realPath)` to check the original and
each fresh encoding before serving it. The callback receives the logical filename
in `file.path` and the canonical filesystem path in `realPath`. Return `false`
for the original to produce a 404. Returning `false` for an encoding lets the
server try the next eligible representation.

## Other runtimes - Bun, Deno, Workers, Vercel Edge

The `.` entry is a pure fetch-standard kernel (one sanctioned `node:` import, the
AsyncLocalStorage request-root seam, which Bun, Deno and workerd all implement). To serve on a
runtime other than Node, hand its own primitive a `toFetchHandler`:

```ts
import { App, json, toFetchHandler } from '@azerothjs/http';

const app = new App();
app.get('/healthz', () => json({ ok: true }));

Bun.serve({ fetch: toFetchHandler(app) });
Deno.serve(toFetchHandler(app));
export default { fetch: toFetchHandler(app) };   // Cloudflare Workers, Vercel Edge
```

`toFetchHandler` is required, not decoration. `app.handle` returns the kernel's
`PayloadResponse` - a measured optimisation that satisfies `instanceof Response` but is not
built by the host realm's constructor, which `Bun.serve` and `Deno.serve` both reject. The
adapter materialises kernel responses at that one boundary and forwards an already-native
response (a stream, an `sse()` body) untouched. Node's `serve()` never calls it.

One caveat worth knowing before you deploy: `rateLimit` keys on the client IP, and only the
Node adapter can expose a socket address. On any other runtime it refuses loudly rather than
silently sharing one global bucket, so give it the key that runtime does provide:

```ts
Bun.serve({ fetch: (request, server) => toFetchHandler(
    pipeline(app, rateLimit({ limit: 100, windowMs: 60_000, key: () => server.requestIP(request)?.address ?? 'unknown' }))
)(request) });
```

Verified by `runtime-compat.spec.ts`, which boots real Bun and Deno servers over real sockets.

---

## Production hardening

Cross-cutting response concerns wrap the whole app as composable EDGE middleware - a
`(next) => next` decorator that returns new `Response` values, never mutating a channel.
`pipeline()` composes them into a `WebHandler` you hand straight to `serve()`:

```ts
import { App, pipeline, requestId, securityHeaders, cors, rateLimit } from '@azerothjs/http';
import { serve, handleShutdownSignals } from '@azerothjs/http/node';

const app = new App();
// ... routes ...

const handler = pipeline(
    app,
    requestId(),                                          // mints X-Request-Id (trustInbound honors one); rides into the logger
    securityHeaders(),                                    // nosniff, frame-options, referrer-policy, ... (opt-in HSTS/CSP)
    cors({ origin: ['https://app.example'], credentials: true }),
    rateLimit({ limit: 100, windowMs: 60_000 })          // 429 + Retry-After + RateLimit-* headers
);

const served = await serve(handler, {
    port: 3000,
    timeouts: { headersMs: 15_000, keepAliveMs: 5_000 }  // slowloris + idle bounds, all overridable
});
handleShutdownSignals(served);                            // SIGTERM/SIGINT -> bounded drain (held sockets destroyed), then exit
```

Every piece is opt-in and tested through `app.handle(new Request(...))` - no socket required.
`clientIp(request, { trustProxy })` resolves the real address through an explicit trusted-proxy
boundary (the `X-Forwarded-For` spoofing footgun, closed), and `rateLimit`'s `RateStore` interface
is the seam for a Redis-backed limiter across a fleet. The same boundary covers the URL:
`serve(app, { trustProxy: true })` (or `{ proto: true }` / `{ host: true }` granularly) believes
`X-Forwarded-Proto`/`-Host` from a declared terminating proxy, so `context.url` carries the
client's real scheme and host - redirects, absolute links, and secure-cookie decisions stop
seeing the internal hop. Off by default: without a proxy those headers are caller-forgeable.
There is no hop count to configure for those two, however many proxies you stack: every
mainstream one (nginx, HAProxy, Traefik, ALB, Cloudflare) SETS proto and host rather than
appending, so the header carries one value and the value read is the last one written - which
also drops a client's prepended `X-Forwarded-Host` on the floor. `X-Forwarded-For` is the
header that does grow per hop, and that is where `trustedHops` applies (`clientIp`,
`rateLimit`).
`csrfProtect` rides the same declaration: its origin check compares the browser's `Origin`
against `context.url.origin`, so behind TLS termination an undeclared proxy leaves the URL on
`http` while every browser says `https`, and each same-origin POST is rejected as cross-origin
(the 403 names `trustProxy` when the mismatch is scheme-only) until the proxy is declared.

### Comparing routed paths

In a handler, `context.path` is the path identity the router matched. In a
`HandlerWrapper` or `pipeline()` middleware, use `routedPath(request)` for the same
comparison. It also accepts a slash-leading target or an absolute HTTP(S) URL
string. It omits the query and fragment and drops one trailing slash. A path that
cannot be routed returns `null`. A valid path can still have no registered handler.

```ts
import { pipeline, rateLimit, routedPath, type HandlerWrapper } from '@azerothjs/http';

const limitCatalogue: HandlerWrapper = next => {
    const limited = rateLimit({ limit: 120, windowMs: 60_000 })(next);
    return {
        handle(request) {
            const path = routedPath(request);
            const inCatalogue = path === '/catalogue' || path?.startsWith('/catalogue/');
            return inCatalogue ? limited.handle(request) : next.handle(request);
        }
    };
};
const handler = pipeline(app, limitCatalogue);
```

Segments are decoded individually. A gallery label whose value is `A/B` has
the path identity `/gallery/A%2FB`; the handler receives `A/B` in its parameter.
Percent signs and embedded slash, backslash, query and fragment delimiters stay
escaped in the path identity. Use the request URL for links and query parameters.
Behind a proxy, configure `trustProxy` and `trustedHops` for IP-based limits.
On a fetch-hosted runtime, supply an explicit limiter `key`.

Those timeouts bound the PEER. Nothing bounds YOUR handler, and the difference matters: a
handler awaiting a wedged upstream holds its socket until the process dies. `new App({
responseTimeoutMs })` bounds how long a handler may take to produce a Response and answers 503
when it does not. It is opt-in and has no default, because only your application knows how long
its own code should take - and because the clock includes reading the request body, so a value
below `requestMs` (default 300000) would refuse slow uploads the adapter explicitly permits.

Be clear about what it buys, because it is less than it looks. A JavaScript promise cannot be
cancelled from outside, so the handler runs on and keeps its memory, its pool slot, and its
upstream connection until it settles by itself. The deadline frees the SOCKET and answers the
client; it bounds your users' wait, not your server's resources. Under a sustained upstream
stall the connection pool still exhausts - but sockets are released, clients get a 503 instead
of hanging, and a health check fails fast enough to take the instance out of rotation. It does
not bound a streaming body: the clock stops at the Response, so SSE and file serving are
unaffected by design. One drain caveat: the 503 closes the response, so a graceful shutdown
stops counting that request as in-flight and may exit while its handler is still running.

For a full deployment: `timeouts` also takes `requestMs` (whole-request bound for slow bodies)
and `checkIntervalMs` (how promptly a slow connection is reclaimed); `new App({ observe:
logRequests(createLogger()) })` - the logger is `@azerothjs/logger`'s - emits one JSON log line
per request with method, path, status,
duration, and the request id; expose a cheap `GET /healthz` returning 200 for orchestrator
probes; and enable HSTS via `securityHeaders({ hsts })` only when TLS terminates in front - it
is emitted only over a connection proven secure.

---

## Server actions

A server action is a POST-only, param-free route kind whose typed client surface is a
directly-callable function. The wire behavior is exactly a JSON route - input validated
into the 422 field map, output checked against the contract, guards composing through the
ordinary chain - but the call site reads like the function it is:

```ts
// server
export const api = {
    posts: feature('/posts', (routes) => ({
        create: routes.with(csrfProtect(csrf)).action('/create',
            { input: postInput, output: post },
            ({ input }) => db.posts.create(input))
    }))
};

// client - typed end to end from `typeof api`, zero server code in the bundle
const created = await client.posts.create({ title: 'hello' });
```

A declared `Date` arrives client-side as its ISO string, and the call's return type says
so (`Wire<T>`). Validation failures land on a form with one call:

```ts
catch (error)
{
    if (!applyFieldErrors(form, error))
    {
        form.setError('title', 'Could not reach the server - try again.');
    }
}
```

## CSRF

Browser-facing mutations pair `csrfCookie` (edge middleware minting a READABLE token
cookie - readability is the point of double submit) with `csrfProtect` (a guard checking
Sec-Fetch-Site/Origin plus the mirrored `x-azeroth-csrf` header). The typed client mirrors
the cookie automatically on action calls. Non-browser callers hold no ambient cookies, so
they mint their own pair or use token auth without the guard:

```ts
const csrf: CsrfOptions = {};                       // { secure: false } for plain-http dev
const handler = pipeline(app, requestId(), securityHeaders(), csrfCookie(csrf));
// then guard any mutating route: feature('/x', [csrfProtect(csrf)], ...) or routes.with(...)
```

`csrfCookie` never puts the token on a response a shared cache may store - `public`,
`max-age`, `s-maxage`, `no-cache` or `Expires`, which covers ISR pages, prerendered files,
hashed assets and streamed pages, and any response whose CDN field lets a CDN store it:
`CDN-Cache-Control`, any vendor `*-Cache-Control` (`Cloudflare-CDN-Cache-Control`,
`Akamai-Cache-Control`), `Surrogate-Control` or `Edge-Control` - because a CDN that stored it
would hand that one visitor's token to every visitor. It mints on a response marked `private`
or `no-store`, and marks a response that names no cache policy `private` as it mints. It judges
only what the layers inside it set, so list it before every layer that sets `Cache-Control` or a
CDN field (any `*-Cache-Control`, `Surrogate-Control`, `Edge-Control`); the first layer listed
runs outermost. A `pipeline()` layer runs outside every `app.use` layer, so when a `pipeline()`
layer sets one, put `csrfCookie` in `pipeline()` ahead of it.

A visitor who lands on a cached page gets the token from `GET /__azeroth/csrf`, which `csrfCookie`
answers under any path prefix with `204 private, no-store`; keep every cache off that path, since a
stored answer names the token of the visitor who asked. To a request from the page's own origin
(`Sec-Fetch-Site: same-origin`, or none over plain http on a host other than loopback, where
browsers send none; and `Origin` absent or its own) the answer also names the cookie `csrfCookie`
compares and its token, `x-azeroth-csrf-cookie: <name>=<token>`. A token the request already holds
is named only when it is made only of letters, digits, `-` and `_` and is the only value under that
name (a second one came from another host), and is then set again beside it, so a cache that keeps
no answer carrying `Set-Cookie` keeps no token either. `<Form>` and the typed client ask it before a
write when the browser holds no token cookie, sharing one request, once per form and once per
client, and post the token the answer names, so the first write needs no `document.cookie` read and
a cookie another server left on the same host never rides. A form or client asks again once the
cookie that answer named has gone, as after a logout, and one that only joined another's ask posts
that answer's token once and does not keep it, since two servers on one origin can read two names.
Where the browser has Web Locks, one ask runs at a time across the origin's tabs, so two tabs that
write at once post one token; a tab holds that lock at most five seconds over an ask that has not
settled, and one that waits ten seconds for it, or is refused it, asks without it. With the default
names only a lone `__Host-azcsrf` equal to any token the page rendered counts as held, so a plain
`azcsrf` a sibling subdomain planted, one a `secure: false` run left on the same host, or a
`__Host-azcsrf` a secure run left beside the `azcsrf` a `secure: false` server reads, does not stop
the ask; under `secure: false` that is one extra request per form and per client. Where no pair is
named, behind a proxy that drops the header or in a browser that sends no `Sec-Fetch-Site` over
https or on loopback (Safari before 16.4, Firefox before 90), they post the cookie they hold,
`__Host-azcsrf` first. No ask runs for a write to another origin and nothing is filled into it,
though a token the page already holds still rides `<Form>`'s rendered field and the typed client's
header. A client of your own that mirrors the cookie by hand asks it once too, and posts the token
that answer's `x-azeroth-csrf-cookie` names, or the cookie it set when it names none: WebKit over
plain http can show the new cookie too late for that write.

`csrfCookie` is required for a write from such a page: `mountPages` mints only on the pages it
renders for one visitor, and nothing else answers `/__azeroth/csrf`. The typed client asks under
its `baseUrl` and, when nothing answers there, under the page's own path on the page's own origin,
so `csrfCookie` on the server that sends the pages is enough. A `fetch` transport given to
`createClient` carries the ask: where the test has a `document`, the `baseUrl` is on the page's
origin and no token cookie counts as held, a test double sees `GET <baseUrl>/__azeroth/csrf` before
the first action, and `GET <page path>/__azeroth/csrf` after it when it answers that with an error.
Answer by path rather than by position, or create the client with `csrf: false`.

The decision rules, spelled out because "checks the Origin" leaves the interesting cases open:

| Request | Outcome |
| --- | --- |
| `Sec-Fetch-Site: same-origin` or `none`, token matches | allowed |
| `Sec-Fetch-Site: cross-site` or `same-site` | refused - `same-site` is a SIBLING subdomain, not this origin |
| `Origin` present and not this origin | refused, however the token looks |
| `Origin: null` with `Sec-Fetch-Site: same-origin`, token matches | allowed - see below |
| `Origin: null` with anything else, or with no `Sec-Fetch-Site` | refused |
| `Origin` absent, `Sec-Fetch-Site` absent, token matches | allowed - the non-browser lane |
| token missing, empty, short, or off by one character | refused |
| cookie present, header absent (or the reverse) | refused |

Safe methods (GET/HEAD/OPTIONS) skip the guard entirely, so a mutation must never live behind
one. `allowedOrigins` re-admits a named cross-origin caller; nothing else does, and the literal
`null` can never be one of those names - any page can blank its own `Origin`, so an entry for it
would admit every cross-site caller at once (`cors()` refuses the same string).

**Why `Origin: null` is judged by the other header.** A browser blanks the `Origin` on a
same-origin navigation POST when the page was served with `Referrer-Policy: no-referrer` - which
`securityHeaders()` sets by default - so a plain `<form method="post">` arrives carrying a value
that says nothing. `Sec-Fetch-Site` is what tells that apart from a genuinely opaque origin, and a
page cannot forge it: Fetch reserves every `sec-` header name, so `fetch`, `XMLHttpRequest` and a
service worker all fail to set it, and a sandboxed frame, a `data:` document or a cross-site
redirect chain all arrive as `cross-site`.

One limit worth knowing: browsers send `Sec-Fetch-*` only to a potentially trustworthy origin. On
plain `http` to a non-loopback host (a LAN name, a container) there is no such header, so a
no-referrer form submit is refused there. Serve over https, or set a referrer policy that keeps
the origin.

## Streaming and response-wrapping middleware

Edge middleware can turn a streaming response into a buffered one, and **nothing on the wire
says so**. A wrapper that reads the body and rebuilds still answers `transfer-encoding: chunked`
with no `content-length`, and `response.body` is still a `ReadableStream` - so neither the
client nor the application can tell. Only time-to-first-byte moves, measured here on a route
whose last chunk is 400 ms late:

| middleware shape | TTFB | streaming? |
|---|---|---|
| no middleware | 22 ms | yes |
| headers only (`requestId`, `securityHeaders`, `csrfCookie`) | 2 ms | yes |
| `response.clone()`, clone unread | 4 ms | yes |
| `response.clone()`, clone fully read | 2 ms | yes |
| `compressResponse` | 2 ms to first DECODABLE content | yes, but see below |
| `await response.text()` then rebuild | **407 ms** | **no** |
| `await response.arrayBuffer()` then rebuild | **404 ms** | **no** |

The rule is simply: **reading the body buffers it; everything else does not.** `text()`,
`arrayBuffer()`, `json()` and `blob()` must have the whole body before they resolve, so every
byte then waits for the slowest chunk - a ~200x TTFB regression on the measurement above.

**Compression is measured at the decoder, not the socket.** `compressResponse` pipes rather than
collects, so raw bytes leave early - but the compressor holds them in its window, and what
matters is when the client can DECODE the shell. Measured against a route holding its last chunk
for 300 ms, with no per-chunk flush: brotli produced no decodable content before the hold at any
size from 3 KB to 256 KB, and gzip only when the shell was both large and incompressible. The
shell reached the socket in 2 ms and painted at 300 ms, and no header said so. `compressResponse`
therefore flushes per chunk on a streamed response (one with no `content-length`), which puts
first decodable content at 1-14 ms across every size and both encodings. The flush costs about
9-20% of encoded size on real page HTML - roughly 80-110 bytes a page - and buffered responses
keep the tighter encoding, since they have nothing to gain.

`clone()` is the useful surprise: it tees, so an audit or logging sink can read a complete copy
without costing the client its first byte. Prefer it whenever you need to observe a body.

To transform streamed HTML, transform it INSIDE the render rather than around the response, or
skip the routes that stream. `@azerothjs/kit` marks a `render: 'stream'` response with
`x-accel-buffering: no` (its purpose is telling nginx not to buffer, and it doubles as the
signal that reading this body would defeat the point):

```ts
const brand = (next) => ({
    handle: async (request) =>
    {
        const response = await next.handle(request);
        // A streamed page is exactly the one you must not read here.
        if (response.headers.get('x-accel-buffering') === 'no')
        {
            return response;
        }
        return new Response((await response.text()).replace('%TITLE%', title), response);
    }
});
```

The behaviour is pinned in `tests/streaming-middleware-contract.spec.ts`, including the case
proving a buffered response is indistinguishable by inspection.

## The QUERY method (RFC 10008)

> [!IMPORTANT]
> **Experimental.** RFC 10008 is not yet deployed internet reality - proxies, caches,
> and tooling may not recognize QUERY. The API is stable within 1.x but flagged until
> the RFC lands broadly.

For a read whose parameters are too large or too structured for a URL - a complex filter, a
search document - a query string does not fit and a POST wrongly signals a state change. The
QUERY method is the answer: SAFE and IDEMPOTENT like GET, but with a request body like POST,
so responses can be cached and requests retried.

```ts
import { readJson, json } from '@azerothjs/http';

app.query('/products/search', async ({ request }) =>
{
    const filter = await readJson(request); // Content-Type is enforced; a missing one is a 415
    const results = await search(filter);    // MUST NOT mutate state - that is what makes QUERY safe
    return json({ results }, { headers: { 'content-location': '/products/search/results/abc' } });
});
```

The radix router treats QUERY like any method: it appears in the `Allow` header of a 405, and a
handler MUST NOT mutate state. In a typed contract it is a first-class method whose `input` is the
query body:

```ts
search: query('/products/search', { input: FilterSchema, output: ResultsSchema })
```

QUERY is new, so some intermediaries (older proxies, CDNs, browsers) may not pass it yet - verify
the path end to end for your deployment. On Node's own `fetch`/`Request` it works today, both as a
client and a server.

---

## Performance

The hot path is built to stay allocation-light: the request and response are lazy shims over
the Node objects, so headers and body are read on demand rather than eagerly copied, and the
per-request reactive root is a scope entry, not a fresh runtime. That isolation is ON in the
serving path - it is a property of the architecture, not a mode you trade away for speed.

---

## Related

The server half of the [AzerothJS](../../README.md) monorepo. Related packages:
[`azerothjs`](../azerothjs) (the reactive runtime this kernel shares as a peer),
[`@azerothjs/ws`](../ws) (WebSockets), [`@azerothjs/cron`](../cron) (scheduling), and
[`@azerothjs/logger`](../logger) (logging).

---

<div align="center">
<sub>Part of <a href="../../README.md">AzerothJS</a> | <a href="https://github.com/AzerothJS/AzerothJS/blob/main/LICENSE">MIT License</a></sub>
</div>
