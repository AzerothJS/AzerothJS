# The `.azeroth` grammar

NORMATIVE for the major train this package version belongs to. This document specifies the syntax of `.azeroth` source
files: what the compiler recognizes, how every ambiguity is resolved, and what is
deliberately out of scope. The compiler in this package is the reference
implementation; where its behavior and this document disagree, one of the two has a
defect - file it. Syntax evolution across versions is governed by the syntax-stability
policy (see the compiler README).

## 1. Model

A `.azeroth` file is a TypeScript module augmented with ONE construct: the
`component` declaration. Code outside a component declaration is TypeScript: the
compiler reads it only for the `style` section (section 4), for markup (section 6) and
for the keyword statements section 7 lists, and passes the rest through as written.
Inside a component body, a small set of *shape-gated contextual keywords* introduces
reactive declarations and blocks, and `<`-delimited **markup** may appear in
statement position. All expression interiors (initializers, hole contents, attribute
and directive values, handler bodies) remain ordinary TypeScript, delegated to the
TypeScript language itself - this grammar reads inside them only for nested markup and
for a keyword statement nested in them (section 7), which is lowered where it stands:
in a hole, an attribute, a directive value or a handler as in a function declared in
the component body. The props parameter is TypeScript too and is copied as written: a
keyword statement in a default value there is not lowered.

Parsing is TOTAL: malformed input still produces a module (unrecognized text falls
into opaque regions). The one hard error is malformed markup the parser has committed
to (§6.5).

## 2. Lexical structure

The parser advances through source one *structural unit* at a time. Units:

- **Trivia** is whitespace and comments. Whitespace in code is what TypeScript takes for
  it: JavaScript's, and U+0085 and U+200B, which JavaScript does not take. The compiler
  reads those two as whitespace and refuses them where they stand
  (`azeroth/invisible-character`); text, strings, templates, comments and regular
  expressions may hold them. A line terminator can affect postfix operators and
  statement boundaries. Whitespace inside markup follows section 6.
- **String literals** - `'...'` and `"..."` with `\` escapes.
- **Template literals** - `` `...` `` including nested `${ ... }` substitutions. A
  substitution is scanned as verbatim TypeScript (its braces, strings, and regexes are
  balanced) but is NOT recompiled: markup inside a `${ ... }` is not lowered to render
  calls. Place markup at a hole or the render position, not inside a template string.
- **Regular-expression literals** - `/.../flags`, recognized only in expression
  position (§3); with character-class and escape handling.
- **Numeric literals** - a digit begins a number.
- **Identifiers / words** in ordinary TypeScript include Unicode identifier characters.
  Component names, framework keywords, declared reactive names and the names of a
  `let=` or an `index=` are written in ASCII, without escapes. Such a name is read to
  its end, and refused when it holds another letter or an escape
  (`azeroth/non-ascii-name`). An operator word inside a longer identifier is part of
  the name.
- **Markup regions** - a `<` in expression position that parses as markup (§3, §6).
- **Punctuators** - everything else, single characters; `(`/`[`/`{` and their
  closers additionally track nesting depth.

## 3. Expression-position disambiguation (normative)

The module parser, markup expressions and keyword scanner distinguish the start of
an expression from a position that already holds an operand. This decides whether
`/` starts a regular expression and whether `<` can open markup.

### 3.1 Division and regular expressions

A literal, a name, an ordinary call, an object literal and a postfix `!`, `++` or
`--` can be followed by division. This includes member names such as `props.in`,
the value `of`, and a regex literal immediately followed by division, as in
`/re// 2`. A type assertion with type arguments also ends an operand, as in
`size as Box<number> / 2`.

An expression can start with a regex after `throw`, a spread, the operator in a
`for … of` head, or the closing parenthesis of an `if`, `while` or `for` head.
For example, `if (ok) /[}]/.test(text)` keeps the brace inside the regex, and
`obj.if(ok) / 2` divides the result of a method call.

A line break can separate an uninitialized typed declaration from a regex
statement. After `let matched: boolean` the next line can start with
`/class Word/.test(text)`. Division can also continue across a line break, as in
`const result = value` followed by `/2/g`. A newline alone does not introduce a
framework statement (§7).

### 3.2 The `<` rules

After an operand, `<` can compare values and `<<` can shift a value. For example,
`obj.in <limit` compares a member and `1 <<flags.bit` shifts a number. After a
completed statement block, markup can supply the component's render output. The
existing line-break rule also permits markup on the line after a postfix update.

A `<` in expression position, followed by `>` or an identifier-start character, is a
**markup candidate**. It resolves in this order:

1. `<>` - always a fragment (§6). Never a type-parameter list.
2. `<Ident ...` - probed as a **generic arrow type-parameter list**: if the balanced
   `<...>` region is followed (after trivia) by `(`, whose balanced close is followed
   by `:` (return-type annotation) or `=>`, the `<...>` is the type-parameter list of
   a generic arrow function and NOT markup. Markup can never have this shape
   (`<div>(x)</div>` fails the probe: no `:`/`=>` after the parenthesis). The probe
   runs inside a markup expression; 3.3 says how a statement reads the same text.
3. Otherwise the `<` opens **markup**, and the markup parser commits per §6.5.

### 3.3 The TSX rules (author-facing consequences)

`.azeroth` follows the same authoring rules as `.tsx`:

- **No angle-bracket type assertions.** Write `value as Foo`. A `<Foo>value` is read
  as markup, and its missing `</Foo>` is reported as an unclosed tag.
- **Generic arrows: write the trailing comma.** Inside a markup expression (a hole, an
  attribute or directive value, a handler) rule 2 of 3.2 applies: `<T>(v: T) => v` is a
  generic arrow there, with or without the comma, and so is one whose type parameter
  has a constraint, a default or a `const` modifier. In a statement of the module or
  of a component body, in a declaration value and inside a keyword block, the list is
  an arrow's when a comma or a default follows its first name: `<T,>(v: T) => v`,
  `<T, U>(v: T, u: U) => v`, `<T = unknown>(v: T) => v`. A comma-less
  `<T>(v: T) => v` is read there as markup and reported as an unclosed `<T>` tag, and
  a type parameter with a constraint or a `const` modifier is refused there with or
  without the comma, as `<T extends object,>(v: T) => v` is. A declaration value or a
  keyword block written in a markup expression needs the comma as well, and so do the
  expressions of markup written in a value or a block that is not itself a statement of
  a component body.
- **Type arguments in call position are unaffected**: `foo<Bar>(x)`, `new C<Bar>()`.

## 4. Module grammar

```
Module          := (OpaqueTS | ComponentDecl | StyleSection)*
ComponentDecl   := `component` Identifier TypeParams? ParamClause? Block
TypeParams      := `<` ... balanced ... `>`            // verbatim TS type parameters
ParamClause     := `(` Param? `)`                      // Param is ONE verbatim TS parameter
Block           := `{` ... markup-aware balanced ... `}`
StyleSection    := `style` `{` ... CSS-aware balanced ... `}`
```

- `component` is recognized at statement position in module code. A preceding
  `export` / `export default` remains part of the surrounding opaque region (the
  compiler handles the association; the grammar does not).
- A component's single props parameter can have an ordinary identifier such as
  `p`. Reads of `p.title` in markup track that field. A nested JavaScript
  binding of the same name takes precedence in its own scope. This also applies
  to nested bindings that shadow a `let=` or `index=` row getter.
- A destructured prop is a live read, under a name, a string or a number, such as
  `{ 'data-id': id }`. If its value is `null` or `undefined`,
  a read evaluates its default in parameter scope. For example,
  `{ station: name, caption = name }` tracks `station` whenever `caption`
  falls back. A supplied empty string, zero or false is preserved. Defaults
  can return functions and can appear on nested object bindings. A closure
  can read a later binding after its initializer finishes. Reading that
  binding while the initializer is running raises a reference error.
  Assigning to a destructured prop alias in a default produces
  `azeroth/prop-default-write` at the assignment target. A computed or a bigint key and
  an array pattern (`azeroth/unsupported-props-pattern`), and a rest element at any depth
  (`azeroth/unsupported-props-rest`), give a name nothing to read and are refused.
- Object literal shorthand works with `let=` and `index=` values, including
  in event handlers. For example, `save({ item, index })` passes the current
  row and index at the time the handler runs.
- A named value export of a module-level `state`, `derived` or `deferred`
  binding produces `azeroth/reactive-export`, including an export under an alias.
  To expose its current value, declare an exported reader alongside the binding.

  ```ts
  state count = 0;
  export function readCount() { return count; }
  ```

- `style { ... }` is a **section**, not a declaration: module level only, at most one
  per module, build-time only, no runtime value and no reactivity. Its interior is
  plain CSS and is never parsed as such - the compiler only rewrites `.class`
  selectors, so nesting, `@media`, `@layer`, `@supports` and anything CSS adds later
  pass through untouched.
- Its braces are **CSS-aware**, not markup-aware: quoted strings, `/* */` comments and
  `url(...)` bodies are skipped, and nothing else is. The JS scanner cannot be used
  here, because it reads `url(//cdn/x.png)` as a line comment and the `/` in
  `calc(100%/3)` as the start of a regex.
- The section's class names and the markup's are rewritten TOGETHER: `.field-error` in
  the CSS and `class="field-error"` (and `class:field-error`) in the same module's
  markup become one content-hashed name. Only static class syntax is rewritten;
  `class={expr}` and `classList({ ... })` hold TypeScript values and are left alone.
  A class the section does not define is left alone too, so global and utility classes
  keep working.
- The props parameter is a single ordinary TypeScript parameter - a named parameter
  (`props: T`), a destructuring pattern (`{ a, b = 1 }: T`), with or without inline
  object types. Its interior is TypeScript's, not this grammar's.
- The body braces are **markup-aware**: an apostrophe or brace inside markup text
  (`<p>it's {x}</p>`) does not affect brace balance, because whole markup regions
  are consumed as units (§2).

## 5. Component-body grammar

At the TOP LEVEL of a component body (depth 0, statement position), each item is one
of the following; anything unrecognized is an opaque TypeScript statement run.

```
BodyItem        := ReactiveDecl | EffectBlock | WrapperBlock | Markup | OpaqueTS

ReactiveDecl    := DeclKeyword Identifier ArraySuffix? TypeAnnotation? ( `=` Value )? WithClause? `;`
DeclKeyword     := `state` | `derived` | `deferred`
                 | `resource` | `stream` | `store` | `selector` | `form`
ArraySuffix     := `[` `]`                             // permitted ONLY after a `form` name
TypeAnnotation  := `!`? `:` TypeScriptType

EffectBlock     := `effect` WithClause? Block
                 | `effect` `(` Deps `)` ( `(` CallbackParams `)` )? WithClause? Block

WrapperBlock    := (`batch` | `untrack` | `cleanup` | `dispose` | `mount`) Block

WithClause      := `with` `{` ... balanced TS object ... `}`
```

Normative rules:

- **Shape-gating.** A declaration keyword only takes effect when an identifier (the
  declaration name) follows it; otherwise the word is a plain reference -
  `store.get()`, `selector(x)`, and a variable named `state` all parse as ordinary
  TypeScript. `effect(call);` with no following block is a plain call. This is what
  keeps every keyword *contextual*: no word is reserved (§7).
- **No ASI.** A reactive declaration MUST end with an explicit `;`. The terminator
  scan is depth-aware (a `;` inside `(...)`, `[...]`, `{...}`, a string, or markup
  does not terminate) but never infers a terminator from a newline. Rationale: the
  value span feeds the reactive rewrite; a guessed boundary would silently change
  which reads get rewritten.
- Each reactive declaration introduces one binding. A comma after the binding,
  a following statement before its semicolon, or text after its options object
  produces `azeroth/malformed-declaration` on the extra source. Write
  `state open; state spare = 2;` to declare both signals. Write
  `state open; mark();` to run a call after the declaration. Commas inside a
  type, a call or a parenthesized expression retain their TypeScript meaning.
- **`Value` is a verbatim TypeScript expression span** - never parsed here, may
  contain markup, which is consumed as a unit and compiled where it stands -
  inside a parenthesised or block arrow body, a parenthesised ternary branch, an
  array or object literal, or a call argument; at bracket depth 0, `=> <li/>`
  included, markup is not part of the value and is reported: a value meant to
  hold markup wraps it in parentheses, and render markup needs the `;` before it.
  The initializer is syntactically optional (an omitted `= Value` lowers to the
  primitive's no-argument form, e.g. `state x;` -> `createSignal(undefined)`);
  always provide one in practice.
- **Writes to a `state`.** A single plain `=` write stores the value as given, a
  function included: `Dialog = LazyDialog;` stores the component itself, and
  `onConfirm = () => 'yes';` stores the arrow without calling it. A single compound
  write (`+=`, `-=`, `??=`, and the rest) or update write (`++`, `--`) derives the
  next value from the previous one.
- **The two `effect` forms.** Without parentheses: auto-tracked
  (`createEffect`). With an immediate `(` after the keyword: the
  explicit-dependency form - `effect (a, b) (values, prev) with { ... } { body }` -
  where `(Deps)` is a comma-list of dependency expressions and the optional second
  parenthesis names the callback's parameters. Either form is recognized at a
  statement position in the component or at module scope, nested scopes included,
  apart from the places section 7 names; the body brace is required in both forms.
- **Wrapper blocks** lower to `batch(() => {...})`, `untrack(...)`,
  `onCleanup(...)`, `onRootDispose(...)`, `onMount(...)` respectively. Block required.
  During a server render a `cleanup` outside an effect or memo does not run;
  `dispose` runs at the end of the render, as does a `cleanup` inside a memo or a
  `derived` value.

### 5.1 The `with { }` clause

`with { ... }` attaches an options object to the declaration or effect to its left.
The clause is recognized by a depth-0 scan of the statement: the word `with` at
nesting depth 0, followed (after trivia) by `{`. A `with` inside the value - in a
string, a nested lambda, an object literal - is at depth > 0 or not the recognized
word, and is never mistaken for the clause.

A name the declaration does not take is an error (`azeroth/unknown-option`). A spread or a computed
name is not checked.

| Declaration | Options |
|---|---|
| `state`, `derived`, `selector` | `equals`, `name` |
| `deferred` | `delay`, `name` |
| `effect { }`, `store` | `name` |
| `effect (...) { }` | `skipInitial`, `name` |
| `resource` | `source`, `equals`, `initialValue`, `initialError`, `name` |
| `stream` | `source`, `equals`, `parse`, `initial`, `name` |
| `form name` | `validate`, `schema`, `validateForm`, `validateAsync`, `asyncDebounceMs`, `onSubmit`, `initial`, `name` |
| `form name[]` | `validate`, `validateForm`, `validateAsync`, `asyncDebounceMs`, `initial`, `validateArray`, `name` |

**TC39 import-attributes note.** ES modules use `import ... with { type: "json" }`.
No collision exists: the `.azeroth` `with` clause is read only where it is attached
to a reactive declaration's value or an `effect` header, in a component body or
wherever section 7 lowers one, and an import statement is neither. The legacy
`with (obj) { }` *statement* is syntactically excluded in module code (strict mode)
and, inside bodies, is not followed by `{` immediately after the word (it takes a
parenthesis), so the depth-0 rule cannot capture it.

## 6. Markup grammar

```
Markup          := Element | Fragment
Fragment        := `<>` Children `</>`
Element         := `<` TagName Attributes ( `/>` | `>` Children `</` TagName `>` )
TagName         := Identifier ( `.` Identifier )*               // a component
                 | Letter ( Letter | Digit | `-` | `_` )*       // an element
Children        := ( Element | Fragment | Text | Hole )*
Hole            := `{` Expression? `}`
Expression      := one TypeScript expression, a comma outside brackets excluded

Attributes      := ( Attribute | Spread )*
Attribute       := Name
                 | Name `=` StringLiteral
                 | Name `=` `{` Expression `}`
Spread          := `{` `...` Expression `}`
```

- **Component vs element tags**: a tag whose first character is uppercase, or that
  contains a `.` (member path), is a component reference; all others are HTML/SVG
  elements. A tag that is no name of its kind, such as `<My-Widget>` or `<_x>`, is
  refused (`azeroth/tag-name`). Tags are written in ASCII: one with another letter is
  not read as a tag, so the markup parser, TypeScript or the bundler refuses it.
  Built-in components (`Show`, `For`, `Switch`, `Match`, `Portal`, `Dynamic`,
  `Suspense`, `ErrorBoundary`, `Transition`, `Outlet`) are auto-imported.
- **Void elements** (`br`, `img`, `input`, ...) may be written self-closed
  (`<br/>`) or HTML-style (`<br>`); both are childless.
- **Table rows** written directly inside an HTML `table` form a `tbody` around
  each group of consecutive rows. A cell can contain bindings and event handlers.
  If a table also has a direct expression or component, a fresh clone leaves its
  insertion point on the table so that the child can supply an entire section.
  A projected row can therefore be directly under `table` on a client mount
  and inside an implied `tbody` on hydration. Put row-producing expressions
  inside an explicit `tbody` when selectors or refs depend on their parent.
- **Text** carries no expression syntax - an apostrophe in text is text - and is
  normalized in three ways, all HTML's own, and beside a one-element child (below)
  in one more:
  - **Line breaks are LF**: a CR LF and a lone CR in the source are read as one LF, also
    in a quoted attribute value and in the body of a `<style>` or `<script>`. A CR that
    is meant is written `&#13;`, or comes from a hole. An LF that is meant is written
    `&#10;`, or comes from a hole, and is kept at the start of a `<pre>` too, where an
    HTML file loses it.
  - **Entities are decoded**, also in a quoted attribute value: every name of the HTML
    standard (`&amp;`, `&nbsp;`, `&Eacute;`, `&rArr;`, ...) plus numeric decimal and hex
    refs (`&#65;`, `&#x42;`), which mean what they mean in HTML: `&#150;` is an en dash
    and `&#0;` is U+FFFD. A reference ends with its semicolon. Text without one, as in
    `AT&T` or `?a=1&copy=2`, stays literal, and so does an unrecognized `&foo;`.
  - **Newline whitespace collapses**: whitespace is space, tab, line break, form feed
    and vertical tab. Spaces alone between two tags or holes that hold a line break are
    indentation and are dropped, whatever spaces they are, so they emit no text node.
    A reference such as `&nbsp;` is text there. Beside real text each stretch of
    whitespace that holds a line break becomes a single space. Same-line spacing is
    authored spacing - `a <b>x</b> c` keeps both spaces - except beside a one-element
    child (below): beside real text it stays as written, and whitespace alone between
    two tags or holes becomes one space, in a `<pre>` too. Any other space on a line,
    such as a no-break space, is text, typed or written as a reference. Alone and
    straight in a `table`, a section, a row or a column group, where no text can stand,
    it is dropped.
- **One-element children**: a row of the built-in `<For>` is ONE host element,
  because the list moves it by identity; it may instead be one function literal (the
  manual form). A same-line run of ASCII spacing (space, tab, form feed, vertical
  tab) beside the row is dropped, and the compiler warns that it is. Any other text
  beside the row is refused as `azeroth/for-row-shape`: a word, a character reference
  (`&nbsp;`, `&#32;`), or a non-ASCII space typed literally on the row's own line. A
  whitespace-only run that holds a line break is formatting and is dropped, whatever
  spaces it holds. A row that is a component, a fragment, control flow or more than one
  child is refused too; wrap it in an element. The built-in `<Transition>` and `<Portal>`
  drop same-line spacing beside their child; when that child is a host element, the text
  beside it follows the same rule.
- **Holes** capture their interior as a RAW TypeScript span; nested markup inside a
  hole is compiled recursively. A hole containing only comments/whitespace is
  dropped. A comment may stand beside the expression of a hole, an attribute or a
  spread, before the dots of the spread included. The name that a `let=` or an
  `index=` declares stands alone.
- **One expression.** The braces of a hole, an attribute and a spread hold one
  expression, and TypeScript's parser decides what one is. Text left over after it, a
  syntax error that the parser finds in it, and an attribute or a spread with nothing in
  its braces are refused where they stand (`azeroth/malformed-expression`). An error in a
  text that the parser takes, such as `a ?? b || c`, is named by `azeroth check` and the
  bundler. As in `.tsx`, a comma does not join two expressions there; in parentheses it
  does. A function in the expression may hold the keyword statements that section 7
  lowers in one.
- **Directive attribute names** are contextual, resolved by the markup layer (they
  are NOT keywords): `class:name={cond}`, `style:prop={value}`, `bind:value={ref}`,
  and `on*` event handlers. A bare attribute (`disabled`) is boolean-true, and a bare
  `value` is empty, as in HTML.

### 6.5 Commitment

Once the parser has consumed `<tag ` with markup-only evidence (an opening tag, a
fragment `<>`, a self-close), the region IS markup: a malformation past that point
(unclosed tag, bad attribute) is a **located hard error**, never a silent fallback
to opaque TypeScript. An *uncommitted* failure - e.g. `<T,>` - falls through to
plain TypeScript (that is what makes the trailing-comma spelling reliable, §3.3).

### 6.6 Attribute and props semantics (normative)

These rules define what an element's attributes MEAN, independently of any
implementation. Every conforming compiler and every render mode (template clone,
`h()`, SSR string, hydration) must assign the same meaning to the same program.
The shared vocabulary these rules are written against is the `azerothjs/semantics`
module; the executable form of this section is the cross-mode conformance suite
(`packages/compiler/tests/conformance`), which a conforming implementation must
pass without consulting any other implementation's internals.

**Name domains.** The tag selects the domain of every attribute name on it:

- **Host elements**: a *handler-form* name (`on` followed by any character that is
  not a lowercase letter) denotes the DOM event type `lowercase(name[2..])`;
  `onClick` and `onCLICK` both denote `click`. The REST of the `on*` namespace,
  matched case-insensitively (`onclick`, `once`, `ONCLICK`, `onward-link`), is
  **reserved**: HTML compiles `on*` content attributes into live handlers, so these
  names can neither pass through as attributes safely nor name an event, and a
  program using one is REJECTED (`azeroth/reserved-event-name`; the error carries
  the mechanical camelCase repair). Every name OUTSIDE the `on*` namespace denotes
  the attribute/property verbatim; the language does not validate those against the
  DOM (unknown names pass through, exactly as in HTML).
- **Components**: every attribute name denotes a props-object key, **verbatim** -
  handler form changes only the VALUE rule (below), never the name, and the
  reservation above does not apply (`onclick` on a component is an ordinary prop).
  `onSideChange` reaches the component as `onSideChange`.

**Handler values.** In both domains, a handler-form attribute's value must be a
function at the time the event fires; `null`, `undefined`, and `false` mean "no
handler" (so `onClick={ open && fn }` needs no ternary). An expression that would
EXECUTE at setup (an assignment, `++`/`--`, a zero-argument call of a plain
reference) is a compile error - wrap it (`onClick={() => save()}`). Any other
non-function value is rejected with ONE rule text in every mode: at compile time
when it is statically evident, and by the identical runtime error from client
render, the serializer, and `h()` otherwise.

**Element refs.** On a host element, `ref={ value }` hands the element back at
creation: a callback receives it, a `createRef()` box gets it written to `.current`.
The value rule is the handler convention: `null`, `undefined`, and `false` mean "no
ref" (`ref={ open && cb }` needs no ternary), and any other non-callback, non-box
value is rejected - with a located compile error when it is statically evident (a
bare `ref` or `ref="text"` can never receive an element: `azeroth/ref-value`), and
by the identical runtime rule text from the client renderer and the serializer
otherwise. The element's type follows the TAG and its markup NAMESPACE, the same
rule the HTML parser applies: `<input>` gives an `HTMLInputElement`, `<circle>`
inside `<svg>` an `SVGCircleElement`, `<mi>` inside `<math>` a `MathMLElement`, an
ambiguous tag follows its context (`<a>` is an HTML anchor outside `<svg>` and an
SVG anchor inside). Children of SVG `foreignObject`, `desc` and `title` resume HTML.
MathML `mi`, `mo`, `mn`, `ms` and `mtext` also resume HTML except for `mglyph`
and `malignmark`. In MathML `annotation-xml`, a literal `text/html` or
`application/xhtml+xml` encoding selects HTML. An `svg` child enters SVG for
any encoding. With markup children, use explicit attributes and omit the encoding
or give a literal value (`azeroth/annotation-encoding`). An unknown or
custom-element tag gives the context's base element: `HTMLElement` in HTML
content, `SVGElement`/`MathMLElement` in a foreign subtree.
No annotation is needed; an incompatible one is a type error (subject to
TypeScript's structural typing - a structurally identical wrong annotation cannot
be told apart). On a component tag `ref` is an ordinary prop and carries no such
rule.

**Attribute values.** What a value writes depends on the attribute and its element, and
is the same in every mode: `attributeText` in `azerothjs/semantics` is the rule.
`null` and `undefined` are no attribute, and a value is its text unless one of these
says otherwise. A boolean is:

- on an attribute that has words for true and false, the word: `true` and `false` on
  `draggable`, `contenteditable`, `spellcheck` and `writingsuggestions`, `yes` and `no`
  on `translate`, `on` and `off` on `autocorrect`, and `true` and `false` on the ARIA
  attributes that take them, such as `aria-pressed` and `aria-expanded`. On
  `contenteditable` and `writingsuggestions` the empty text says true and is what `true`
  writes. `false` is never "no attribute" on any of these: give `undefined` for that.
  `translate={ code && 'no' }` is therefore `no` for either value of a boolean `code`, and
  the compiler warns of it (`azeroth/off-either-way`) where `code` is a prop, a state or a
  derived value declared as a boolean;
- on every other attribute, `aria-label` and the rest of ARIA included, the empty text
  for `true` and no attribute for `false`.

A boolean attribute of HTML, such as `hidden`, `required` or `open`, is on while it is
there. `0` and `NaN` leave it off, and `''` is on. `disabled`, `checked` and `selected`
count a value by its truth, as their properties do, so `''` leaves them off too. The
`muted` attribute of a `<video>` or an `<audio>` only says how the element starts, so the
client writes its property as well.

`value` is data on an `<input>`, `<textarea>`, `<select>`, `<option>`, `<button>`,
`<data>` and `<output>`: a boolean is its text there. No value is an empty field, a
checkbox that posts `on`, and an option that is its text. On an `<li>`, a `<progress>` and
a `<meter>` it is a number, and a boolean `false`, `NaN` and `Infinity` are no attribute
either, so a bar without a number shows no progress yet. `null` and `undefined` in `innerHTML` and `textContent` are no
content.

A bare attribute is `true`, except that a bare `value` is empty where it is data. A
text in quotes is HTML's own and is written as it stands, so `disabled=""` is on. On a
component it is a value like any other: `<Field disabled="">` hands on `''`. A custom
element and an SVG or MathML element define their own attributes: there only the words
of ARIA hold, and the last rule of the list for any other boolean. The client gives
them `checked`, `selected`, `disabled` and `value` as properties, as they are.

Hydration leaves an attribute alone that holds its text already. It writes them all on
an element the component has a `ref` to or gave a handler of its own, which is one for
an event outside `DELEGATED_EVENTS` such as `onLoad`: the element may have loaded before
hydration, and writing `src` again makes it tell once more. It does so too on a custom
element, whose attribute need not be its state, and on an `<iframe>`, an `<object>` or an
`<embed>` of a page reached by going back or forward, where the browser shows the document
it had then.

An update writes its text whether it changed or not. Only `src` is left alone where it
has the text already, except on a custom element, so that nothing loads again, and `muted`
on a `<video>` or an `<audio>`, so that the sound stays as the person has switched it. A
frame takes a new `sandbox`, `allow` or `referrerpolicy` when it loads next.

**Content ownership.** `innerHTML` and `textContent` OWN an element's content:
combining either with children is a rejected program
(`azeroth/content-property-children`), at compile time for markup and by the same
rule thrown from `h()` in every mode. A child that is only whitespace counts (a
same-line space, `&nbsp;`, `&#10;`); a line break alone is formatting and is
dropped. A void element (`<input>`, `<br>`, ...) owns NO content: children or a
closing tag on one is a located parse error.

When both content properties are present, an own `innerHTML` supplies the content
in every render mode.

**Text-only content.** The HTML parser reads a `<textarea>`'s and a `<title>`'s
content as ONE text. Their children are text and holes in any mix, and they join
into that one text node in every mode: the server writes it escaped with no hole
anchors, hydration adopts it, and one binding keeps it current. A hole gives the
text it renders in any other element (`null`, `undefined` and `false` give
nothing, an array gives its members in order); a hole whose value is an element or
a component's output is refused at runtime in every mode. An element, component,
control flow or fragment written inside is a rejected program
(`azeroth/text-only-content`). Children of a `<textarea>` are its default text,
which the user's edits replace and `form.reset()` restores; a static `value="..."`
with no spread before it is that default text too. An expression `value`,
`bind:value` or a static `value` after a spread writes the textarea's value, and a
reset restores the bound state, including one a handler writes while the reset is
dispatched, unless a window listener that runs first stops the event with
`stopImmediatePropagation()`; it overwrites text typed before hydration. A `value`
beside children, `textContent` or `innerHTML` is a rejected program
(`azeroth/content-property-children`), and a value a spread carries wins over
children. `value` on a `<title>` shows nothing and is rejected
(`azeroth/title-value`). Authored line breaks inside a `<textarea>` follow the
markup whitespace rule, so write `&#10;` or a hole for one; a `value` attribute
keeps its line breaks, and with no spread before it a CR in it written `&#13;` is
read as LF too. A component that forwards its props to a textarea takes `children`
out first, `const { children, ...rest } = props;`
and `<textarea {...rest}>{ children }</textarea>`, because a spread of the whole
props object copies `children` onto the host. The rule applies to HTML tags in any case, including `<textArea>`.
An SVG `<title>` can contain markup. HTML `<iframe>`, `<noembed>`, `<noframes>`
and `<xmp>` take static text only. Entity references in their authored text are
decoded once. A decoded ampersand or less-than sign must precede HTML whitespace
or end the text. A carriage return or null character is also refused. These
restrictions keep text from acquiring markup or entity semantics when an enclosing
component places the element inside foreign content. The diagnostic is
`azeroth/raw-text-content`. An HTML `<noscript>`'s content is
written by the server only: the client builds the element without its content;
hydration adopts it with the content the server wrote, and a component inside
still runs its setup. Braces in `<script>` and `<style>` are literal. Bind a dynamic
value with `textContent`. HTML script and style use the same raw-text encoding in
a client template and in served HTML. Inside SVG and MathML the compiler writes
these bodies as character data. CDATA sections contribute their contents, and
ampersands and comparison signs retain their authored values.

**Event attachment (observable model).** Handlers attach through ONE model in
every mode - client render, hydration, and `h()` alike. Types in the semantics
module's `DELEGATED_EVENTS` set share a single document-level dispatcher per type:
their handlers run when the event bubbles to the document, so a non-framework
listener between the element and the document that calls `stopPropagation()`
suppresses them - identically everywhere. All other types attach per element. The
dispatcher preserves per-handler `currentTarget`, `stopPropagation` ordering, and
`stopImmediatePropagation`.

**Uniqueness.** Within one element, every explicit attribute's CLAIMED name must
be unique, and on components every EMITTED key must be unique; a violation is a
compile error. An attribute claims its name CASE-FOLDED, because HTML parses host
attribute names case-insensitively (`value` and `VALUE` are one parsed
attribute); an expression `bind:p` claims `p`; a handler-form name claims its
EVENT TYPE, so `onInput` and `onINPUT` denote one event and collide. This is not
style policing: repeated keys have no single meaning
across render modes (a template fires both duplicate listeners and keeps the FIRST
duplicate parsed attribute; an object literal keeps the LAST), so the language
refuses the program instead of picking a winner. Consequences:

- `children` is a key like any other: markup children and an explicit
  `children={...}` prop on the same component collide.
- `bind:p` claims BOTH `p` and its write-back callback key (below), so
  `bind:value={x} value={y}` collides.
- Exactly ONE authored handler may share a `bind:`'s callback key - that pairing
  is *composition*, defined below, not a collision.

**Two-way binding.** `bind:p={lvalue}` requires a writable reactive `lvalue` and
means, by definition: the target receives the current value of `lvalue` under key
`p`, and writes back through `wb(p)` - `change`/`onChange` when `p` is `checked`,
`input`/`onInput` otherwise (one rule for hosts and components; the on-chain key
for components, the DOM event for hosts). When an authored handler shares the
write-back key, both survive under ONE key and the write-back runs FIRST, so the
authored handler observes the state the user just produced.

**Merging.** Attributes and spreads merge in **source order, later wins** - the
semantics of a JavaScript object literal, in every mode and regardless of whether
a value is a literal or an expression. Two exceptions, both claims rather than
merges:

- `class:`/`style:` directives CLAIM their base key: the merged
  base + dynamic + toggles expression owns `class`/`style`, and no spread outranks
  it on that element.
- The uniqueness rule above removes explicit-vs-explicit competition entirely.

**Spreads.** A spread is an opaque runtime value; the language cannot and does not
inspect its keys statically. Its semantics are: **snapshot at instantiation** -
the spread's key set and values are read once when the element is created (getters
on the spread object are evaluated by the spread itself, per JavaScript). A spread
therefore does not forward *reactivity*; it forwards *values*. Passing live props
through requires passing them explicitly (or passing thunks as values). A spread
whose keys collide with explicit attributes resolves by the merge rule above; the
compile-time uniqueness rule does not apply to it.

**Mode equivalence.** For every program these rules accept, string rendering
followed by hydration is observably equivalent to client rendering - including
the event-attachment model above. `h()` is a JavaScript API, not markup: the
UNIQUENESS rules cannot apply to it (an object literal cannot express a duplicate
key, `bind:` and the directive forms are not `h()` vocabulary, and case-variant
handler keys in one literal are distinct JavaScript keys with object semantics)
and spreads follow object-literal merge semantics by definition - but the
name-domain, handler-value, content-ownership, and attachment rules of this
section bind `h()` identically, so a reserved name, a non-function handler, or a
content-property/children combination is refused by `h()` with the same rule in
every mode.

**Reserved for the future.** Exact-case event syntax (`on:TypeName`, attaching
the event type verbatim - required for camelCase `CustomEvent` types on custom
elements) is reserved but NOT part of the language today; a conforming
implementation rejects it (`azeroth/reserved-event-name`) rather than guessing.
When adopted, `on:x` and any handler-form name whose lowercased tail is also `x`
denote the same event type and therefore collide under the uniqueness rule.

## 7. Keywords: all contextual, none reserved

`.azeroth` reserves NO identifiers beyond TypeScript's own. Every construct word is
contextual, active only in its exact position and shape:

| Word(s) | Active position | Gate |
| --- | --- | --- |
| `component` | module statement position | followed by `Identifier` and eventually `{` |
| `state` `derived` `deferred` | statement position in the component body, at module scope, or in any function or markup expression nested in either | followed by an identifier (the name) |
| `resource` `stream` `store` `selector` `form` | body statement position | followed by an identifier (the name) |
| `effect` | statement position in the component body, at module scope, or in any function or markup expression nested in either | followed by `(`, `with {`, or `{` |
| `batch` `untrack` `cleanup` `dispose` `mount` | statement position in the component body, at module scope, or in any function or markup expression nested in either | followed by `{` |
| `with` | after a declaration value / effect header, depth 0 | followed by `{` |
| `style` | module statement position | followed by `{` |

A statement position is the start of the module or of a block, or the point after a `;`
or a `}` that is not directly inside an object literal or a class body (comments in
between are skipped). A line break alone does not end the statement before it: after
`const a = 1` with no `;` the keyword stays a plain name, as it does in the body of an
`if`, `else`, `for`, `while` or `do` written without braces and after a `case` or label
colon. Write the `;` or the braces. A keyword statement is not lowered inside a template
literal's substitution, the props parameter, an `effect (deps)` list or the
callback-parameter list after it, or a `with` clause, unless the clause belongs to a
declaration or `effect` that is itself a statement of the component body (not one at
module scope, in a nested block, in a function, in a handler or in another markup
expression).

A declaration keyword followed by `in` or `instanceof` is a plain name before that
operator, as in `store instanceof Map`: the two words are reserved and name nothing.
Followed by `as` or `satisfies` it is a plain name too, as in `state as Row`, unless a
well-formed declaration follows the word: an `=` that is not `==` or `=>`, `:`, `!:`,
`with {` or `;`, or the array suffix `[]` before one of the first four, and after
`form`, the one keyword that takes the suffix, before `;` as well. So `state as = 1;`
declares a state named `as`, on one line or with `as = 1;` on the line after the
keyword, and `form as[];` declares an array form, while `state as [] && run();` and
`state as [];` are casts. A malformed declaration such as `state as! = 1;`
produces `azeroth/malformed-declaration`. A line break after the operator may
still introduce a type operand, as in `state as` followed by `Row && run();`.
Write `state as;` to end a declaration before a separate statement.
The operator word is the whole name: `state inedit = 0;`
declares a state, and a name that goes on with a non-ASCII letter or an escape right
after the word is read as any other name that holds one: it is refused as
`azeroth/non-ascii-name`.

A `{` opens a block after `)`, `=>`, `;`, a `{` or `}`, `else`, `do`, `try`, `finally`,
`catch`, a `case` or label colon, a return type (`): void {` included), or the end of an
expression: a name, a literal, a regular expression, or a postfix `++`, `--` or `!`. It
opens an object literal after an expression lead (`(`, `[`, `,`, `=`, `?`, `...`, an
operator other than `>`, `>>`, `>>>` or `void`, or `return`, `typeof`, `yield`, `await`,
`new`, `delete`, `in`, `instanceof`, `throw`, `default`, `extends`, `with`, and `of` in a
`for` head) and after a property colon or a conditional colon. After `>`, `>>`, `>>>` or
`void` it opens a block, as it does after `=>` and after the `>` that closes a type
argument, so an object literal there needs parentheses. A word ends an expression
instead when it is a member name (`mod.default`), the tail of a name that holds a
non-ASCII character, or a value named `of` outside a `for` head, and after `return` or
`yield` and a line break a `{` opens a block. After `class Name`, `class Name<T>`, an
anonymous `class` with no type parameters, or a heritage such as `extends Base` or
`extends mix(Base)`, a `{` opens a class body; a `{` inside a class header's type
arguments is a type literal, so `class Box<T extends { a: string }>` keeps its body. A
markup expression and a declaration value start in expression position, so a `{` that
opens one is an object literal. The members of such an object literal or class body are
not statements, so `{ effect(v) { return v; } }` and `class K { effect(v) { return v; } }`
keep their methods as written, while a keyword statement inside a method's own body is
lowered.

Four forms are known limits: the `{` is read as a block there, so a method named like a
keyword is rewritten as that keyword and the module does not parse. They are the body of
a class whose heritage holds a class expression, as in
`class B extends mix(class {}) { }`; the body of an anonymous class with type parameters,
`class<T> { }`, and of a class expression that a class field holds after `=>` or `new`;
an object after a conditional whose first branch has a return type, as in
`c ? (v: number): number => v : { }`; and an object after `>`, `>>`, `>>>` or `void`.
Declare the class in a statement of its own, or put the object in parentheses.

Keyword discovery uses the lexical rules in §3. Punctuation and words inside
a regex do not affect the surrounding statement list. Inside the block below,
`batch` groups both writes. Its opening brace may also appear on the keyword's line.

```azeroth
let matched: boolean
/class Word/.test(text)
{
    batch
    {
        left = next;
        right = next;
    }
}
```

Only a keyword with the appropriate shape at an admitted statement position is
lowered. An explicitly terminated name (`batch;`), an ordinary method such as
`effect(value) { return value; }` on an object, and a name used as an unbraced
control body retain their TypeScript meaning.

Everything else - including `ref`, `class:`/`style:`/`bind:` directives and event
names - is an ordinary identifier or a markup-layer attribute name.

`style` in particular stays an ordinary identifier everywhere else: `el.style`,
`const style = ...`, `{ style: x }` and a `style="..."` attribute are untouched,
because the captured shape is the bare word at a module statement start followed by
`{` - which is legal but meaningless TypeScript. The compiler reports that shape
anywhere else (inside a component body, or after a line with no `;`) rather than
letting it reach TypeScript as CSS.

**What earns keyword status** (the rubric, unchanged since the keyword set was
settled): a construct is a keyword only if it is a *reactive declaration that forces
the compiler to transform surrounding code* - rewriting reads, rewriting the
initializer + `with` clause, or binding lifecycle to the component's reactive root.
Imperative, non-reactive features are never keywords. `style` is admitted under the
separate SECTION rule (STABILITY.md §2.2), not this one: it declares nothing, tracks
nothing and disposes nothing.

## 8. Explicit non-goals

- **No ASI for reactive declarations** - ever (§5). TypeScript statements inside
  opaque runs keep TypeScript's own ASI; the grammar takes no position there.
- **No expression grammar.** Interiors of values, holes, attributes, and parameters
  belong to TypeScript. The compiler will never fork expression syntax.
- **No syntax plugins.** The grammar is closed; there is no compiler plugin API and
  no user-extensible syntax.
- **No HTML compatibility promises** beyond §6: no doctype, no comments-in-markup
  (`<!-- -->`) - a hole with a TS comment serves that need. The reading of line
  breaks, entity decoding, newline-whitespace collapsing and the spacing dropped
  beside a one-element child are in §6 and are the whole of it.
- **No angle-bracket casts, no comma-less generic arrows in body positions** (§3.3).
- **No new keywords without the §7 rubric** - and the current keyword set is
  settled; additions follow the syntax-stability policy, not ad-hoc need.

## 9. Pointers

- Reference implementation: `src/parser.ts` (module/body), `src/markup-parser.ts`
  (markup), `src/scanner.ts` (lexical + disambiguation), `src/keyword-spec.ts`
  (keyword -> runtime mapping and the rubric).
- Authoring guide with examples: this package's README, "Authoring idiom and
  reactivity".
