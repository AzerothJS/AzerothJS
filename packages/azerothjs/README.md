<div align="center">

<img src="https://raw.githubusercontent.com/AzerothJS/AzerothJS/main/assets/tile-dark.png" alt="AzerothJS" width="120" />

# azerothjs

**The AzerothJS frontend framework: fine-grained reactivity, compiled `.azeroth` components, control flow, SSR + islands, router, and forms - one package.**

[![npm](https://img.shields.io/npm/v/azerothjs?color=2ea44f)](https://www.npmjs.com/package/azerothjs)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/AzerothJS/AzerothJS/blob/main/LICENSE)
[![Node >= 26](https://img.shields.io/badge/node-%3E%3D26-brightgreen)](https://nodejs.org)

</div>

---

Signals drive effects that update real DOM nodes in place: a state write re-runs exactly the
effects that read it, and each effect owns specific nodes. There is no Virtual DOM, no diff,
and no component re-render - the reactive graph itself is the update mechanism.

Author `.azeroth` single-file components (compiled by `@azerothjs/compiler`) with
`state`/`derived`/`effect` keywords, or use the primitives (`createSignal`, `createMemo`,
`createEffect`) directly from `.ts`. One install carries the whole frontend - reactivity, the
`h()` renderer, control flow, stores, resources, router, forms, and SSR + hydration - with zero
third-party runtime dependencies. ESM-only, Node >= 26.

```azeroth
// counter.azeroth
export default component Counter(props: { start?: number })
{
    state count = props.start ?? 0;
    derived parity = count % 2 === 0 ? 'even' : 'odd';

    <button class="btn" class:positive={ count > 0 } onClick={ () => count++ }>
        Count: { count } ({ parity })
    </button>
}
```

> [!TIP]
> `state` and `derived` are language keywords - reads and writes stay plain (`count++`), the
> compiler wires the signals. `{count}` updates only its own text node.

---

## Install

```sh
npm install azerothjs
npm install -D @azerothjs/compiler
```

```ts
// vite.config.ts
import { defineConfig } from 'vite';
import { azeroth } from '@azerothjs/compiler';

export default defineConfig({ plugins: [azeroth()] });
```

```ts
// src/main.ts
import { render } from 'azerothjs';
import App from './app';   // ./app.azeroth - the extension may be omitted

render(() => App(), document.getElementById('root')!);
```

The Vite plugin compiles `.azeroth` files with build-time lint, semantic diagnostics, and real
TypeScript type checking. `azerothjs` is the one runtime import an application needs - it carries
the complete API surface:

| Area | Exports |
| --- | --- |
| Reactivity | `createSignal` `createMemo` `createEffect` `batch` `untrack` `on` `createRoot` `onCleanup` `createResource` `createStream` `createDeferred` `createSelector` `catchError` ... |
| Rendering | `render` `hydrate` `h` `Show` `For` `Switch`/`Match` `Dynamic` `Suspense` `Transition` `Portal` `ErrorBoundary` `classList` `styleMap` `css` |
| State | `createStore` (lazy singleton; per-request isolation under SSR) |
| Forms | `createForm` `createFieldArray` + validators (`required` `email` `minLength` `pattern` `combine` `phone` ...) |
| Routing | `createRouter` `Link` `Routes` `Outlet` `useParams` `useQuery` `useNavigate` `useLoader` ... |
| SSR | `renderToString` `renderToDocument` `useRequest` |

---

## The `.azeroth` language

A `.azeroth` file is a TypeScript module with `component` blocks. Inside a component, reactive
declarations are first-class keywords:

| Keyword | Meaning |
| --- | --- |
| `state x = v` | writable reactive state - `x++` just works |
| `derived y = expr` | cached computed value |
| `effect { ... }` | auto-tracked side effect (`effect (deps) { ... }` for explicit deps) |
| `form f = shape with { ... }` | fields, sync/cross-field/async validation, submit lifecycle |
| `form rows[] = blank with { ... }` | a dynamic list of repeated sub-forms |
| `store` / `resource` / `stream` / `selector` / `deferred` | shared state, async data, streams, keyed selection, debounced values |

```azeroth
form login = { email: '', password: '' } with {
    validate: { email: combine(required(), email()), password: required() },
    onSubmit: async (values) => { await signIn(values); }
};

<form onSubmit={ login.handleSubmit }>
    <input type="email" bind:value={ login.email } />
    <button disabled={ login.submitting() }>Sign in</button>
</form>
```

Control flow is components (`<Show>`, `<For>`, `<Switch>`...), styling is `class:`/`style:`
directives, and two-way input binding is `bind:value`/`bind:checked`.

---

## Core API

`azerothjs` is the single runtime import; tree-shaking drops what you don't use. Every symbol below
is a real export of the package.

### Reactivity

`createSignal` (state), `createMemo` (cached derivation), and `createEffect` (reaction) are the
core; `batch`, `untrack`, `createRoot`, and `onCleanup` control scheduling and lifetime.

```ts
import { createSignal, createMemo, createEffect, batch, untrack, createRoot, onCleanup } from 'azerothjs';

const [count, setCount] = createSignal(0);
const doubled = createMemo(() => count() * 2);

createEffect(() => console.log(count(), doubled())); // re-runs when count changes

batch(() => { setCount(1); setCount(2); });          // one flush, one effect run
untrack(() => count());                              // read without subscribing

const dispose = createRoot((dispose) =>
{
    createEffect(() => { /* ... */ });
    onCleanup(() => { /* teardown when the root disposes */ });
    return dispose;
});
dispose(); // tears down every effect created in the root
```

A setter's call form reads a function argument as the updater. `setCount.set(value)` is the raw
store: it writes the value exactly as given, a function included.

```ts
const [view, setView] = createSignal(Home);
setView.set(About); // stores the component itself, no arrow wrapper
```

### Rendering

The same compiled component renders on the client, serializes on the server, and hydrates over
server HTML - from a single intermediate representation, so the hydration markers line up by
construction:

```ts
import { render, hydrate, renderToString } from 'azerothjs';

render(() => App(), root);                 // client: build and mount real DOM
const html = renderToString(() => App()); // server: pure string emission, no DOM shim
hydrate(() => App(), root);                // client over server HTML: adopt, don't rebuild
```

### Control flow

Conditional, list, async, relocated, and error rendering are components, used inside `.azeroth`
markup: `Show`, `For`, `Switch`/`Match`, `Dynamic`, `Suspense`, `Portal`, and `ErrorBoundary`.

For a markup-valued condition, `<Show when={ props.badge } let={ badge }>{ badge }</Show>`
constructs and displays the same badge. See [slots and children](./docs/component.md#slots-and-children)
for named props, children builders and deliberate reuse.

```azeroth
<Show when={ user() } let={ user } fallback={ <a href="/login">Sign in</a> }>
    <p>Welcome, { user.name }</p>
</Show>

<Switch fallback={ <NotFound /> }>
    <Match when={ tab() === 'home' }><Home /></Match>
    <Match when={ tab() === 'about' }><About /></Match>
</Switch>

<ErrorBoundary fallback={ (error, reset) => <button onClick={ reset }>Retry ({ String(error) })</button> }>
    <Profile />
</ErrorBoundary>
```

`For` renders a row for each item. `key` says which item a row belongs to, so a reordered list moves its
rows and keeps their state, and `let` and `index` name the item and its position for the row:

```azeroth
// todo-list.azeroth
interface Todo { id: number; label: string }

export default component TodoList(props: { todos: Todo[] })
{
    <ul>
        <For each={ props.todos } key={ (todo) => todo.id } let={ todo } index={ i }>
            <li>{ i + 1 }. { todo.label }</li>
        </For>
    </ul>
}
```

`Dynamic` renders a component chosen at runtime, `Suspense` shows a fallback while the resources in
its `on` list load, and `Portal` renders its children into a target elsewhere in the document
(default `document.body`).

Inside a `Show` or `Match`, read the value through the `let=` name, as `{ user.name }` does above.
Compiled `Show` preserves its subtree while the condition stays truthy or stays falsy.
`Switch` preserves its subtree while the same case or fallback wins. Bind changing text
and attributes in markup. A component setup value or an explicit child factory runs once
per showing. A manual zero-argument `Show` child retains its condition-driven refresh.
While the branch is mounted, the name follows its truthy value. Cleanup and saved event handlers
can still read the last truthy value observed for that showing, even after the branch reopens.
A read through the signal directly, such as
`{ user()!.name + count() }` in `<Show when={ user() }>`, can run on the cleared value when one
`batch` changes `count` and then clears `user`; its error is dropped with the branch, but an
`ErrorBoundary` around the `Show` still receives it. In a `For`, the `let=` name is the row's own
item; a row that reads the list by index can still throw when one `batch` or effect writes another
value the row reads and then removes an item before it.

### Stores & resources

`createStore` is a lazily-built singleton with per-request isolation under SSR.
`createResource` exposes the current data, loading and refresh state, and any error.
`createStream` exposes a response incrementally through `partial()`.

```ts
import { createStore, createResource, createSignal } from 'azerothjs';

const useCart = createStore(() =>
{
    const [items, setItems] = createSignal<string[]>([]);
    return { items, add: (id: string) => setItems([...items(), id]) };
});

const [id, setId] = createSignal('alice');
const user = createResource(id, (userId, signal) =>
    fetch(`/api/users/${userId}`, { signal }).then((response) => response.json()));
setId('bob');   // starts a fetch for /api/users/bob
user.loading(); // true while the new key is waiting for its first value
user.data();    // the resolved value, or undefined
```

Resources and streams compare source keys with `Object.is`. Pass `equals(previous, next)`
when separately allocated keys represent the same request. Call `refetch()` to request
the current key again. On a plain resource with a successful value for that key,
`refreshing()` becomes true and the displayed value stays available. Overlapping calls
to `refetch()` can await the same published result. [Resource keys and refetching](docs/reactivity.md#resource-keys-and-refetching)

### Forms

`createForm` builds a reactive form from an `initial` shape, per-field `validate` rules (or one
whole-form `schema`), and an `onSubmit`; `createFieldArray` manages a dynamic list of repeated
sub-forms. The single-argument validators (`required`, `email`, `minLength`, `pattern`, `phone`,
...) and `combine` are re-exported from `@azerothjs/schema`.

```ts
import { createForm, combine, required, email } from 'azerothjs';

const form = createForm({
    initial: { email: '', password: '' },
    validate: { email: combine(required(), email()), password: required() },
    onSubmit: async (values) => { await signIn(values); }
});

form.values();     // reactive values snapshot
form.submitting(); // true while onSubmit is pending
// <form onSubmit={form.handleSubmit}> ... <input {...form.register('email')} /> ... </form>
```

### Router

`createRouter` takes a route table (routes are data, not `<Route>` elements); `RouterProvider`
publishes it, `<Routes>` renders the matched component, `<Link>` navigates, and
`useParams`/`useQuery`/`useNavigate` read location state.

```ts
import { createRouter } from 'azerothjs';

const router = createRouter({
    routes: [
        { path: '/', component: Home },
        { path: '/users/:id', component: UserProfile }
    ]
});
```

```azeroth
<RouterProvider router={ router }>
    <nav><Link to="/users/42">Profile</Link></nav>
    <Routes />
</RouterProvider>
```

### The request, on the server

A server render answers a real `Request`, and the read side can see it. Loader and guard
arguments carry it as a value:

```ts
{
    path: '/account',
    component: Account,
    guard: ({ request }) => request !== null && sessionOf(request) !== null,
    loader: ({ request, signal }) => loadAccount(request, signal)
}
```

`request` is null in the browser, and a guard that reads identity MUST fail closed on it: null
means the client router, which authorizes nothing, and the server has already decided. It is
never a synthesised `Request` - `parseCookies` on one would answer `{}` where the visitor's jar
was meant, which is the wrong answer exactly where it matters. The other null case is a shared
render (ISR regeneration, a build-time prerender), which has no visitor to decide about either.

A component takes no arguments, so it reads the same request through `useRequest()`:

```azeroth
const scheme = useRequest()?.headers.get('sec-ch-prefers-color-scheme') ?? 'light';
```

The hydration hazard decides whether you may call it at all: `useRequest()` is null in the
browser, so markup rendered from it CANNOT hydrate - the client rebuilds the same component with
no request and produces different output. The supported way to SHOW identity is to read it in the
loader and let the value ride the handoff to the client; this read is for server-only decisions
that hydrate to identical markup.

Reading either one marks the page a function of the visitor's identity, so a host that serves
pages (`@azerothjs/kit`) answers it `private, no-store` and never caches or shares it.
Destructuring the loader arguments counts as a read: the over-approximation costs a page its
shared cacheability, never its correctness.

---

## The server side

SSR ships in `azerothjs` itself (`renderToString` above). The rest of the backend is its own
zero-dependency stack under the same scope - run it behind an AzerothJS frontend, or entirely on
its own: nothing in it requires the client packages.

| Package | What it is |
| --- | --- |
| [`@azerothjs/http`](https://www.npmjs.com/package/@azerothjs/http) | Web-standard `Request`/`Response` HTTP kernel: radix router, typed middleware, body limits on by default, SSE, cookies, static files, graceful shutdown. |
| [`@azerothjs/schema`](https://www.npmjs.com/package/@azerothjs/schema) | Validation whose TypeScript types are inferred from the declaration - one source of rules for browser forms and server DTOs. |
| `@azerothjs/http/api` (part of [`@azerothjs/http`](https://www.npmjs.com/package/@azerothjs/http)) | Declare an API contract once: the server mount, the handler signatures, and a fully inferred client - no codegen, no drift. |
| [`@azerothjs/ws`](https://www.npmjs.com/package/@azerothjs/ws) | WebSocket server implementing RFC 6455 from scratch, attached to the same `serve()`. |
| [`@azerothjs/cron`](https://www.npmjs.com/package/@azerothjs/cron) | Job scheduler: real cron expressions with honest timezone/DST semantics and overlap policies. |

The halves are designed to meet: every request is a reactive root with the same per-request
`createStore` isolation SSR renders have, `sse()` emits exactly what the `stream` keyword
consumes, and a server validation failure's field map drops straight into a browser form's
`setError`.

---

## Streaming SSR and `<Suspense>`

`renderToStream` sends everything that needs no waiting NOW and the rest the moment it
exists: the shell flushes with each pending `<Suspense>` boundary's fallback in place,
resources fetch eagerly on the server, and every settled boundary streams as an
out-of-order chunk that swaps in before hydration - which then adopts the final DOM with
zero refetches (each chunk carries its resources' data as seeds). A boundary that fails
or times out degrades to exactly the buffered behavior: fallback markup, client fetch
after hydration.

A boundary names the resources it waits on, so nothing has to infer which reads are async:

```azeroth
resource orders = (id) => fetchOrders(id) with { source: userId };
resource offers = (id) => fetchOffers(id) with { source: userId };

<Suspense fallback={ <p>Loading your account...</p> } on={ [orders, offers] }>
    <OrderList rows={ orders.data() ?? [] } />
    <OfferList rows={ offers.data() ?? [] } />
</Suspense>
```

`on` is required and captured once at construction: pass a stable list of resource
references, not an array built from a signal. An empty list renders the children
immediately. A listed resource that is loading shows the fallback. A same-key refresh
of a plain resource with a successful value keeps the children and their local state.

Use the same resources in the same order on the server and client. Each streamed
boundary supplies the initial results for its own list when hydration reaches it.
Setup code before that point can see a loading resource. A resource outside every
adopted list fetches on the client. An explicit refetch or a changed source uses
the new request. An unserializable result leaves the fallback visible and reaches
the streaming renderer's `onError` callback.

```ts
import { renderToStream } from 'azerothjs';

const stream = renderToStream(() => App({ url }), { signal: request.signal });
return new Response(stream, { headers: { 'content-type': 'text/html; charset=utf-8' } });
```

With `@azerothjs/kit`, one route field does all of it: `render: 'stream'`.

## `<Image>`

The responsive image element: `srcset`/`sizes` math over a fixed width ladder, lazy
loading, async decoding, width/height reserved (no layout shift). Without an endpoint it
is an honest `<img>` passthrough; with one (`optimize`, or an `ImageConfig` provider) the
URLs target the kit's `/_image` endpoint, which negotiates AVIF/WebP per browser - and
ships no codec dependency to do it.

```azeroth
<Image src="/hero.png" alt="Hero" width={ 1200 } sizes="100vw" optimize={ true } />
```

## Type checking

`azeroth-tsc` (from `@azerothjs/compiler`) type-checks `.ts` and `.azeroth` files in one program,
the `vue-tsc` equivalent, and `azeroth check` runs it. An editor's own TypeScript server does not
read `.azeroth` files, so it reports their imports in `.ts` files as unresolved; `azeroth-tsc` is
the check that sees both sides.

---

## Which package do I import from?

The canon is one rule per side of the wire:

| You are writing... | Import from |
| --- | --- |
| Anything client-side or SSR - components, signals, control flow, the router, forms, `renderToString` | `azerothjs` (this package - the whole frontend is ONE real package) |
| Schemas / validation shared by both halves | `@azerothjs/schema` |
| The server - routes, middleware, contracts | `@azerothjs/http` (contracts at `@azerothjs/http/api`) (+ `@azerothjs/ws`, `@azerothjs/cron`, `@azerothjs/logger`) |
| The browser half of a typed API contract | `@azerothjs/http/api/shared` (client-safe; never drags server code into a bundle) |
| Tests / dev tooling | `@azerothjs/testing`, `@azerothjs/devtools`; dev-deps: `@azerothjs/compiler`, `@azerothjs/cli` |

Three things are deliberately NOT application API: `azerothjs/internal` (the compiled-output
runtime contract - generated `.azeroth` code imports it, you never do), `@azerothjs/http/internal`
(plumbing `@azerothjs/kit` consumes), and anything a package documents as internal.
Tree-shaking drops unused exports, so importing from the one `azerothjs` package costs a bundle
nothing over the old per-layer packages - which is why the frontend layers are no longer
published separately.

---

## Documentation

Guides, package docs, and the full language reference live in the
[GitHub repository](https://github.com/AzerothJS/AzerothJS); start from the
[monorepo README](../../README.md). Related packages:
[`@azerothjs/schema`](https://www.npmjs.com/package/@azerothjs/schema),
[`@azerothjs/http`](https://www.npmjs.com/package/@azerothjs/http),
[`@azerothjs/compiler`](https://www.npmjs.com/package/@azerothjs/compiler).

---

<div align="center">
<sub>Part of <a href="../../README.md">AzerothJS</a> | <a href="https://github.com/AzerothJS/AzerothJS/blob/main/LICENSE">MIT License</a></sub>
</div>
