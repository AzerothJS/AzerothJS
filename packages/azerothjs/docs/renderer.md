<p align="center">
    <img src="https://raw.githubusercontent.com/AzerothJS/AzerothJS/main/assets/tile-dark.png" alt="AzerothJS" width="120" />
</p>

# azerothjs / renderer

[![npm](https://img.shields.io/npm/v/azerothjs?color=2ea44f)](https://www.npmjs.com/package/azerothjs)

Part of [AzerothJS](https://github.com/AzerothJS/AzerothJS) - the fine-grained fullstack framework. Applications usually install [`azerothjs`](https://www.npmjs.com/package/azerothjs); depend on this package directly for a narrower surface.

## Overview

The DOM renderer. It turns the `h()` hyperscript calls that `.azeroth` markup
compiles to into real DOM elements, and wires reactive bindings so that only the
attributes, text nodes, and children that actually depend on a changed signal are
updated. There is no virtual DOM and no diffing.

```ts
import { createSignal, h, render } from 'azerothjs';

function Counter() {
    const [n, setN] = createSignal(0);
    return h('button', { onClick: () => setN(c => c + 1) }, () => `Count: ${n()}`);
}

render(Counter, document.getElementById('app')!);
```

## Install

```sh
npm install azerothjs
```

## Architecture

`h(tag, props, ...children)` creates an element immediately. For each prop or
child that is a function, it sets up a `createEffect` that re-applies just that
binding when its dependencies change, so updates are localized to the exact node
involved. Event handlers (`onClick`, `onInput`, and the rest) are attached as
listeners; a `ref` prop gives direct access to the created element.

Control-flow components (`Show`, `For`, `Switch`/`Match`, `Portal`, `Dynamic`,
`Suspense`, `Transition`) are ordinary functions returning DOM, built on the same
reactive effects. `For` is keyed: it reuses existing DOM nodes across updates by
key, so only changed rows touch the DOM. The flip side is deliberate: a value baked
into a surviving row at creation time (a captured label, a formatted date) stays as
it was - read changing values through a getter or signal inside the row so they
update in place. Each control-flow component manages the
disposal of the reactive scope for the content it mounts and unmounts, so
removing an element also tears down its effects.

The renderer shares the render-mode flag and SSR/hydration primitives with
`azerothjs`, so `hydrate` can adopt server-rendered markup by walking
it with a hydration cursor instead of creating new nodes.

A value is written as the same attribute by `h()`, by the compiled templates and by the
server. `attributeText(name, value, tag)` from `azerothjs/semantics` gives that text, or
`null` for no attribute. For an element within an `<svg>` or a `<math>`, give its namespace too.

| Value | Attribute | Written |
| --- | --- | --- |
| `null`, `undefined` | any | no attribute; an empty field for `value` |
| `true`, `false` | `draggable`, `spellcheck` | `"true"`, `"false"` |
| `true`, `false` | `contenteditable`, `writingsuggestions` | `""` (which means true), `"false"` |
| `true`, `false` | `translate` | `"yes"`, `"no"` |
| `true`, `false` | `autocorrect` | `"on"`, `"off"` |
| `true`, `false` | the ARIA attributes with those values, such as `aria-pressed` | `"true"`, `"false"` |
| `true`, `false` | `value` of a field, an option, a button or `<data>` | `"true"`, `"false"` |
| `true`, `false` | any other | `""`, no attribute |
| `0`, `NaN` | the boolean attributes of HTML, such as `hidden` and `required` | no attribute |
| `0`, `NaN`, `''` | `disabled`, `checked`, `selected` | no attribute |
| `NaN`, `Infinity` | `value` of an `<li>`, a `<progress>` or a `<meter>` | no attribute |
| anything else | any | its text |

The state of a control, `value`, `checked` and `selected`, is a property in the browser, and
that is what gets assigned there. `muted` on a `<video>` or an `<audio>` is written as both.
An update that gives `src` the text it has writes nothing, so a frame or a sound does not load
again, and one that leaves `muted` as it is leaves the sound as the person has switched it.

In markup a text in quotes is HTML's own, so `disabled=""` is disabled. A custom element
and an SVG or MathML element define their own attributes, so of these rows only the ones
for ARIA and for any other attribute hold there.

A component used inside markup can return text, a number, a DOM node, an array,
or a fragment. Arrays and fragments insert their children in order at the component's
position. `null`, `undefined`, and `false` render nothing. Returning a getter keeps
that position reactive until its owning scope is disposed. `ErrorBoundary` can
display multiple siblings in both its protected content and its fallback. A
`fallback` of any component, and the `blocked` of `Routes`, may return the same; a
getter they return is read once.

Markup can be kept in a constant and shown later, more than once: `const menu = <Menu />;` with
`{ open() ? menu : null }`. It belongs to the component that made it, so it goes on while it is off
the page and comes back as it then is. Make it in the component's body: what a hole or a `derived`
makes belongs to that run. It is in one place at a time, the last one it was put in. A page
from the server shows it in every place it was written in, until one of them changes. A `Portal` is the
exception: taking its placeholder off the page closes it for good.

Such a constant answers as an element in `onMount`, in handlers and in effects that run later:
`menu.focus()`, `menu.hidden = true`. On a page from the server it stands for the element the server
wrote and is not that element itself. To compare it with `event.target`, or to hand it to a function
of the browser or a library, take the element with a `ref`.

In the browser, each `For` row, `Transition` child, and `Portal` child must
produce one `HTMLElement`. Static server rendering can serialize text and
`ssr(html)` in these positions. Raw HTML from `ssr(html)` is server-only.
Returning that object from a component in live markup displays `[object Object]`.
If the server sent an element there, hydration can fall back to a full client
render and discard edits made before startup. Return an element in both modes
when the page needs to preserve that content.

## Components

| File | Role |
| --- | --- |
| `h.ts` | `h()`: element creation and reactive prop/child binding. |
| `render.ts` | `render()`: mount a component tree into a container. |
| `hydrate.ts` | `hydrate()`: adopt server-rendered markup on the client. |
| `show.ts` | `Show`: conditional rendering. |
| `for.ts` | `For`: keyed list rendering. |
| `switch.ts` | `Switch` and `Match`: multi-case rendering. |
| `portal.ts` | `Portal` and `destroyPortal`: render outside the parent DOM. |
| `dynamic.ts` | `Dynamic`: swap components at runtime. Its children go to what it renders. |
| `suspense.ts` | `Suspense`: fallback while resources load. |
| `transition.ts` | `Transition`: CSS enter/leave animation. |
| `ref.ts` | `createRef`: direct element access. |
| `class-binding.ts` | `classList`: reactive class binding. |
| `style-binding.ts` | `styleMap`: reactive inline-style binding. |
| `css.ts` | `css` scoped styles plus `collectStyleSheet`/`resetStyleSheet`. |
| `islands.ts` | `hydrateIslands`: partial hydration of marked islands. |
| `ssr.ts` | Server-output (string-mode) support. |
| `delegate.ts`, `template.ts`, `container-disposers.ts` | Event delegation, compiler-emitted clone helpers, and mount-scope disposal. |
| `types.ts` | `Props`, `Child`, and component prop types. |


## Examples

Control-flow components take their content as a `children` prop (a thunk for
`Show`, a render function for `For`), matching how the markup forms compile:

```ts
import { classList, createSignal, For, h, Show } from 'azerothjs';

const [items] = createSignal<string[]>(['a', 'b']);
const [open] = createSignal(true);

h('section', { class: classList({ panel: true, open }) },
    Show({
        when: open,
        fallback: () => h('p', {}, 'hidden'),
        children: () => For({
            each: items,
            key: (item: string) => item,
            children: (item: string) => h('li', {}, item)
        })
    }));
```

In a `.azeroth` file the same UI is written as markup and compiled to these
calls; you rarely call `h()` by hand.

## License

[MIT](https://github.com/AzerothJS/AzerothJS/blob/main/LICENSE)
