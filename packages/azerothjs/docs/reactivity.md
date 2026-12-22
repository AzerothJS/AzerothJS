<p align="center">
    <img src="https://raw.githubusercontent.com/AzerothJS/AzerothJS/main/assets/tile-dark.png" alt="AzerothJS" width="120" />
</p>

# azerothjs / reactivity

[![npm](https://img.shields.io/npm/v/azerothjs?color=2ea44f)](https://www.npmjs.com/package/azerothjs)

Part of [AzerothJS](https://github.com/AzerothJS/AzerothJS) - the fine-grained fullstack framework. Applications usually install [`azerothjs`](https://www.npmjs.com/package/azerothjs); depend on this package directly for a narrower surface.

## Overview

Fine-grained reactivity primitives: signals, effects, and memos, plus the
ownership, batching, and async helpers built on them. This is the foundation the
rest of the framework depends on; it has no dependencies of its own and no DOM
requirement, so it runs in the browser, on the server, and in tests unchanged.

The model is pull-based and fine-grained. A signal holds a value; reading it
inside an effect or memo subscribes that computation to it; writing a new value
re-runs only the computations that actually read it. There is no virtual DOM and
no component-level re-render.

```ts
import { createSignal, createEffect, createMemo } from 'azerothjs';

const [count, setCount] = createSignal(0);
const doubled = createMemo(() => count() * 2);

createEffect(() => console.log(count(), doubled()));  // logs 0 0
setCount(c => c + 1);                                 // logs 1 2
```

## Install

```sh
npm install azerothjs
```

## Architecture

A single module-level "current subscriber" tracks which computation is running.
Reading a signal registers the current subscriber as a dependency; writing
notifies dependents. Effects and memos set themselves as the current subscriber
while they run, which is how dependencies are discovered automatically rather
than declared.

Ownership is explicit. `createRoot` establishes a disposal scope; effects, memos,
and `onCleanup` callbacks created inside it are torn down together when the root
is disposed. This is what lets a component (or a route, or a store) clean up all
of its reactive state at once. During a server render, an `onCleanup` outside an
effect or memo registers nothing.

Batching coalesces synchronous writes: inside `batch`, dependent effects run once
at the end rather than after each write. `untrack` reads a signal without
subscribing to it.

The package also carries the shared render-mode flag and the SSR/hydration
primitives the renderer and server build on, so both client and server reactivity
go through one implementation.

## Components

| File | Role |
| --- | --- |
| `create-signal.ts` | `createSignal`: the reactive value primitive. |
| `create-effect.ts` | `createEffect`: a side effect that re-runs when its dependencies change. |
| `create-memo.ts` | `createMemo`: a cached derived value. |
| `batch.ts` | `batch`: coalesce synchronous writes into one update. |
| `untrack.ts` | `untrack`: read without subscribing. |
| `on.ts` | `on`: explicit dependency lists for effects/memos. |
| `create-root.ts` | `createRoot`, ownership and disposal scopes. |
| `on-cleanup.ts`, `on-root-dispose.ts` | Cleanup registration. |
| `create-resource.ts` | `createResource`: async data as a signal. |
| `data-cache.ts` | `cached`, `revalidate`: the shared cache behind resources, loaders and mutation guesses. |
| `create-mutation.ts` | `createMutation`: writes, with the optimistic guess in the shared cache. |
| `create-stream.ts` | `createStream`: streamed/incremental async data. |
| `create-deferred.ts`, `create-selector.ts` | Deferred values and keyed selection. |
| `catch-error.ts` | `catchError`: scoped error handling for reactive code. |
| `render-mode.ts` | The shared client/string/hydrate render-mode flag. |
| `ssr.ts`, `hydration.ts` | SSR node markers and the hydration cursor. |
| `types.ts` | `Signal`, `Getter`, `Setter`, and related types. |

A `Signal<T>` is the tuple `[Getter<T>, Setter<T>]`, where `Getter<T>` is `() => T` and
`Setter<T>` is called with the next value or with `(prev) => next` - a function argument is
always read as the updater - and also carries `set(value)`, which stores the value as given.

## Resource dependencies

Pass a changing request parameter as the resource source. The runtime tracks the source
and passes its value to the fetcher. For example, `createResource(userId, loadUser)`
calls `loadUser(id, signal)` when `userId()` changes. A standalone resource starts its
initial load and can be refreshed with `refetch()`.

A fetcher that reads `userId()` inside its body samples the current ID for that request.
If an older fetcher relied on that read to trigger another request, move it into the source.
For a `cached` family, make the ID an argument so each user has a separate cache entry.

```ts
const getUser = cached('user', (id: string, signal: AbortSignal) =>
    fetch(`/api/users/${id}`, { signal }).then(response => response.json()));
const user = createResource(userId, getUser);
```

In development, a warning identifies a fetcher that reads reactive state during its
synchronous call. To take a deliberate snapshot, write `untrack(() => token())` inside
the fetcher. Vite production builds disable this diagnostic. When loading the package's
raw ES modules, `NODE_ENV=production` disables it in Node. A browser loading raw modules
without build-mode information or a `process` global uses the development default.

### Resource keys and refetching

Resources and streams compare source keys with `Object.is` by default. For an object
source, compare the fields that determine the request. In a `.azeroth` component,
both keywords accept the same `source` and `equals` options.

```azeroth
const pageKey = () => ({ team: selected.team, page: selected.page });
const samePage = (a: PageKey, b: PageKey) => a.team === b.team && a.page === b.page;
resource results = (key, signal) => fetchPage(key, signal) with { source: pageKey(), equals: samePage };
stream updates = (key, signal) => openUpdates(key, signal) with { source: pageKey(), equals: samePage };
```

Here `PageKey` has a string `team` and a numeric `page`. The comparator runs untracked.
An equal key keeps the previously accepted key and its request. `false`, `null` and
`undefined` skip the request. Both `0` and the empty string are usable keys. To reload
an object mutated in place, or retry a failed read whose key stayed equal, call `refetch()`.

For a plain resource, a new key clears the old value and sets `loading()` while the
first request is pending. A same-key refetch after success leaves the value visible,
sets `refreshing()` and preserves Suspense children. Even a successful `undefined`
counts as a settled value. A failed refresh exposes its error and retains the last
success. For a cached resource, the cache entry for the selected key supplies its state.

`await resource.refetch()` lets you read `data()` and `error()` after the result has
been published. If the request is superseded, pending callers follow the resource to
the first accepted settlement covering their call or an available result on the new key.
A skipped or throwing source and disposal release a pending caller. Calls in one batch
can share a request for the batch's final key. An explicit refetch in the construction
batch of a seeded resource shows the seed while fetching and waits for that request.

Calling `stream.cancel()` on an active stream stops the current response and sets
`done()`. If a batch also changes the key or calls `refetch()`, cancelling the active
stream leaves it stopped when that batch ends. The stream continues to observe its
source. A later change to a different usable key or an explicit `refetch()` starts a
new response. Calling `cancel()` on an idle stream has no effect.

## Mutations

A mutation is the write half of the data layer: the thing a form, a button or a keypress
submits to. It owns the optimistic guess, the rollback, the invalidation and the pending state.

```ts
import { cached, createMutation, createResource } from 'azerothjs';

const getCart = cached('cart', () => api.cart.get());

const addToCart = createMutation(
    (item: CartItem) => api.cart.add(item),
    {
        optimistic: (item, patch) =>
        {
            patch(getCart, cart => ({ ...cart, count: cart.count + item.qty }));
        }
        // invalidates defaults to what the patch touched
    });

addToCart.pending();        // reactive: any run in flight
addToCart.error();          // reactive: the last failure, or null
await addToCart.run(item);  // { ok: true, data } | { ok: false, error }
```

An effect can choose what triggers an autosave with `createEffect(() => { void save.run(draft()); })`.
Here the effect tracks `draft()`. A token or other signal read inside the write is sampled
for that run, so refreshing the token alone does not send another write.

Background async form validation follows edits to its field. The synchronous rule can
sample another signal, such as the current minimum length. Changing that signal alone
leaves the field's current check in place. See [validation layers](form.md#validation-layers).

Resources subscribed to `getCart` share their optimistic changes. A header badge and the
cart page show the new count in the same frame. Before the first value arrives, a resource
keeps its loading or error state and the mutation still sends the write. Once a base arrives,
pending guesses run in call order. A guess that throws leaves its input visible. Development
builds report the exception once for that guess.

Calling `await getCart()` directly returns the committed cache value on a hit or a joined
fetch. This lets a loader keep the result safely if the pending write later rolls back. Use
`createResource(getCart).data()` for optimistic presentation. If a direct read starts after
an invalidation, it waits for a fetch begun after the mark. Aborting the read rejects with
its signal's reason. Other readers can still receive the shared response.

What the mutation guarantees:

- **Rollback is per run.** Two writes in flight are two layers; one failing removes exactly its
  own guess and leaves the other standing, and a confirmed guess it was holding back folds into
  the value, or, when that guess cannot read the value, is dropped and the entry fetched again, or,
  while the entry has no value yet, gives way to the first data fetched for it.
- **A confirmed write is not undone.** On success the guess is promoted into the entry and
  removed in the same synchronous step, so nothing ever renders the confirmed value with its own
  guess still on top. A fetch of the entry already in flight may answer with data from before the
  write, so the landing discards it and, while anything reads the entry, fetches again; an awaited
  `refetch()`, `revalidate()` or one-shot read it interrupted resolves at that new fetch. A refetch
  that is slow, or that fails, cannot revert a change the server already accepted.
- **A confirmed guess needs a usable base.** A cold entry waits for data fetched after
  the write. If its first value is a hydration seed, the resource can show the seed with
  its guesses while a fetch reconciles it. A seed may already include a confirmed write.
  A confirmed projection that throws on an existing base marks the entry for a fresh
  read, including when `invalidates` is empty. The mutation still returns the server receipt.
- **A confirmed guess gives way to data that holds it.** A guess still waiting on an earlier run
  retires once data fetched after its landing arrives, and data that settled while its write was
  on the wire may already hold the write, so it is fetched again: at once while something
  subscribes to the entry, otherwise by its next reader. Until then the change can show twice over
  such data, as no client can tell without server versions.
- **`run` does not reject** for a failed write - it answers `{ ok: false, error }`, so a
  fire-and-forget `onClick` cannot become an unhandled rejection. Misuse (patching something
  that is not a `cached` fetcher) still throws, because that is a bug rather than a refusal.

`revalidate()` waits for data fetched after the call for every entry something subscribes to,
even while a fetch of it is in flight. So a fetcher must not revalidate its own key after an
`await`: the fetch the call waits for starts only when that fetcher's own fetch settles, so
awaiting the call waits for itself, and firing it unawaited refetches without end.

### Cancelling

`run(input, { signal })` cancels one run; `mutation.cancel()` abandons every run in flight.
The write receives the signal as its second argument, so it can stop the request itself.

What a cancel means, exactly:

| | |
| --- | --- |
| the request | its signal aborts; an already-aborted run never calls the write at all |
| the optimistic guess | withdrawn |
| `pending()` | falls as the run leaves flight |
| `error()` | untouched - a cancel is not a failure to show anyone |
| the result | `{ ok: false, cancelled: true }` |
| other runs | untouched; a guess belongs to one run |
| invalidation | still runs |

That last row is the one worth reading twice. Aborting a request cannot un-do a write a
server may already have committed, so the only honest move left is to go and look. Dropping
the guess without refetching would leave the screen asserting a past it no longer knows.

Disposing the surrounding scope does NOT cancel: a click that starts a write should finish
even if the component that started it goes away.

### Concurrency

`policy` decides what happens when a run starts while another is in flight. Every one of
them is deterministic under overlap - the ordering comes from when `run` was called, never
from which request happened to answer first.

| policy | a second run while one is in flight |
| --- | --- |
| `parallel` (default) | both proceed; guesses stack; each settles on its own |
| `drop` | refused before anything happens: no guess, no request. The double-submit guard |
| `restart` | the runs in flight are cancelled and the newcomer takes over. Search-as-you-type, autosave |
| `queue` | the guess applies at once; the writes run one at a time in CALL order |

```ts
const saveDraft = createMutation(
    (draft: Draft, signal: AbortSignal) => api.drafts.save(draft, { signal }),
    { policy: 'restart' });   // only the last keystroke matters
```

A dropped run reports `{ ok: false, cancelled: true }` too: it did not happen, which is all a
caller needs to know, and there is nothing to show the user either way.

Two things it does not do. A patch projection must be PURE: it re-runs on every read and on
every other run's failure. And guesses stack in CALL order while a server applies writes in
COMPLETION order, so two concurrent writes that do not commute can disagree until the
revalidation lands - which is why `invalidates` defaults to what you patched rather than being
opt-in.

## Context

Context hands a value to everything created below a component without passing it through every
component in between.

```azeroth
// theme-context.azeroth
import { createContext, provideContext, useContext } from 'azerothjs';

const Theme = createContext<'light' | 'dark'>('light', 'Theme');

component Badge()
{
    const theme = useContext(Theme);

    <span class={ `badge-${ theme }` }>{ theme }</span>
}

export default component App()
{
    provideContext(Theme, 'dark');

    <Badge />
}
```

- `createContext(defaultValue?, name?)` makes the key. Create it once, at module level. The name appears
  in error messages.
- `provideContext(key, value)` sets the value for the current component and everything created inside it
  afterwards. A nearer provider wins. Outside a component or `createRoot` it throws.
- `useContext(key)` returns the nearest value, or the default. Call it while the component is being set
  up and keep the result: in a later callback there is usually no owner left to look from.

The value is stored as you give it. To share something that changes, provide a getter
(`provideContext(User, () => user())`) and call it where you read it.

## Examples

```ts
import { createSignal, createEffect, batch, onCleanup, createRoot } from 'azerothjs';

createRoot(dispose => {
    const [first, setFirst] = createSignal('Ada');
    const [last, setLast] = createSignal('Lovelace');

    createEffect(() => {
        const handle = setInterval(() => {}, 1000);
        onCleanup(() => clearInterval(handle));
        console.log(`${first()} ${last()}`);
    });

    batch(() => {           // one effect run, not two
        setFirst('Grace');
        setLast('Hopper');
    });

    dispose();              // tears down the effect and its cleanup
});
```

## License

[MIT](https://github.com/AzerothJS/AzerothJS/blob/main/LICENSE)
