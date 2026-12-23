<p align="center">
    <img src="https://raw.githubusercontent.com/AzerothJS/AzerothJS/main/assets/tile-dark.png" alt="AzerothJS" width="120" />
</p>

# azerothjs / server

[![npm](https://img.shields.io/npm/v/azerothjs?color=2ea44f)](https://www.npmjs.com/package/azerothjs)

Part of [AzerothJS](https://github.com/AzerothJS/AzerothJS) - the fine-grained fullstack framework. Applications usually install [`azerothjs`](https://www.npmjs.com/package/azerothjs); depend on this package directly for a narrower surface.

## Overview

Server-side rendering. It renders a component tree to an HTML string without a
DOM shim: components run in string render mode and emit HTML directly. The output
carries hydration markers so the client can adopt it with `hydrate()` from
`azerothjs`.

```ts
import { renderToDocument } from 'azerothjs';

const html = renderToDocument(() => App({}), { title: 'Home' });
```

## Install

```sh
npm install azerothjs
```

## Architecture

The renderer and reactivity packages share a render-mode flag. In string mode,
`h()` and the control-flow components produce string output instead of DOM nodes,
so the same component code runs on the server unchanged. There is no jsdom or
DOM emulation; rendering is a pure string emission.

Three entry points cover the common cases:

- `renderToString(component)` renders the component subtree to an HTML string
  with hydration markers.
- `renderToString(component, { markers: false })` renders without hydration markers, for output
  that will not be hydrated (emails, static pages).
- `renderToDocument(component, options)` wraps the rendered markup in a full HTML
  document, with `title`, `head`, and `lang` options.

Scoped styles created with `css` are collected during rendering; the CSS flush
helpers (`collectStyleSheet`, `resetStyleSheet`) are re-exported here so a server
only needs to import from this package.

## Supported SSR patterns

What renders on the server, and how it behaves:

- **Elements, attributes, text, fragments, nested components** - serialized to
  HTML structurally identical to what the DOM path would build, so `hydrate()`
  can adopt it node-for-node.
- **Reactive props and holes** - a function prop/child is read once (no live
  effect on the server) and resolved through while it is still a function, so
  `class={classList(...)}`, `style={styleMap(...)}`, and a `{ p.title }` hole
  whose value is itself a getter all serialize to their concrete string. With
  markers on, a reactive hole is wrapped in exactly one `<!--[-->...<!--]-->`
  anchor pair - the span the client hydrator adopts.
- **Control flow** - `Show`, `For`, `Switch`, `Match`, and `Dynamic` each have a
  string-mode path and wrap their output in a comment co-range marker
  (`<!--azc:type-->...<!--/azc-->`) the client hydrator adopts. Comments, not a
  `display:contents` wrapper, so control-flow output stays valid inside
  `<table>` / `<select>` / `<ul>`.
- **Suspense** - a synchronous render shows the children for an empty watch list
  or when every watched resource is ready. An initial value or error counts as
  ready. A loading resource shows the fallback. An unseeded resource created
  during the render also shows the fallback because its first source read waits
  until the client, even when the source will skip the fetch. To stream content
  as resources settle, use
  [`renderToStream`](../README.md#streaming-ssr-and-suspense).
- **Lifecycle** - a `cleanup` block, or an `onCleanup` call outside an effect or
  memo, does not run during a server render. `dispose` / `onRootDispose` do, at
  the end of the render, as does a cleanup inside a memo or a `derived` value, so
  they must not need a DOM. Code resumed with `runWithOwner` after an await runs
  outside the render, so its effects and cleanups run on the server and must not
  need a DOM either.

### Escaping and XSS

Text content and attribute values are always escaped (`escapeText` /
`escapeAttr`), including the resolved output of reactive props, `classList`, and
`styleMap`, and the `renderToDocument` `title`/`lang`. Attacker-controlled signal
values therefore cannot break out of an attribute or open a tag. A carriage return
is written as `&#13;`, because the browser's parser turns a raw one into a line feed.
A `<pre>`, `<listing>` or `<textarea>` whose content starts with a line feed is served
with two, because the parser drops the first.

The deliberate escape hatches are **not** escaped and must be sanitized by the
caller: the `innerHTML` prop (like `el.innerHTML = x`), the raw `head` /
`bodyAttrs` options of `renderToDocument`, and `ssr(html)`, which marks a string
as finished markup. Only the object `ssr()` returned is trusted. Data that looks
like one, such as an object with an `html` field from JSON, and a copy, clone or
JSON round trip of one are escaped like any other value, and their `html` is
never written, as markup or as text. `ssr()` has no client counterpart: the
browser never treats the node as markup, and hydration can replace its server
markup with the text `[object Object]` without a warning, as it does in a hole.
Keep it to output that is never hydrated, such as an email or a static page, and
use `innerHTML` in a hydrated tree.

### What hydration writes

Hydration keeps the served elements. It assigns the state of a control (`value`,
`checked`, `selected`, `disabled`), so what the person typed or picked before is
replaced by it, and it writes an attribute only where the served one is not right. A
frame, a video or a sound therefore goes on as it is.

An element with a `ref` or a handler of its own, such as `onLoad` or `onPlay`, is
written in any case and loads again. It may have loaded before hydration, and that is
how its handler still hears of it. A page that hears an element another way, such as by
a `message` from a frame, gives it a `ref` for that, or asks the frame. A custom element
is written too, and so is an `<iframe>`, an `<object>` or an `<embed>` on a page the
person came back to, because the browser shows the document it had then. Whether a video or a sound is muted is left as the person has switched it,
unless the server wrote another value than the client has.

### Hydration mismatch

When the browser parses server HTML, adjacent static strings can become one text
node, and empty strings can leave no node. Hydration adopts those shapes in place,
preserving a draft typed before startup. Text and attributes that differ from the
server's are put right where they are.

If the trees differ structurally, `hydrate()` reports the mismatched parent and
the node where adoption stopped, then renders the container again on the client.
Within an `ErrorBoundary` that does not stand straight in a `<table>`, only its content
is built again, and the rest of the page keeps its state. That also holds for an error thrown there during hydration: the
fallback shows when the content fails in the browser's own build too.
For example, a missing closing marker can report `unterminated reactive-hole
anchor (parent <section>, stopped at end of children)`. The warning appears in
the console in development and production, including for a deferred route.
`hydrateIslands()` reports an island replacement and rebuilds only that island.

## Components

| File | Role |
| --- | --- |
| `render-to-string.ts` | `renderToString`, with `{ markers }`. |
| `render-to-document.ts` | `renderToDocument` and `RenderToDocumentOptions`. |
| `island.ts` | `island`: mark an interactivity boundary for partial hydration. |


## Examples

Render a document and flush collected styles:

```ts
import { renderToDocument, collectStyleSheet, resetStyleSheet } from 'azerothjs';

// renderToDocument owns its render's frame and splices the collected styles and head
// itself - no manual collectStyleSheet() call belongs here. (The old example drained
// inside the options literal, which ran BEFORE the render and served the previous
// render's frame.)
const body = renderToDocument(() => App({}), {
    title: 'Home',
    lang: 'en'
});
```

On the client, mount the same component with `hydrate` to adopt this markup:

```ts
import { hydrate } from 'azerothjs';

hydrate(() => App({}), document.getElementById('app')!);
```

## License

[MIT](https://github.com/AzerothJS/AzerothJS/blob/main/LICENSE)
