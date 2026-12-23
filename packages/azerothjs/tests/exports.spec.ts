// @vitest-environment happy-dom
//
// Re-export integrity for the azerothjs umbrella. core has no implementation of
// its own: it MUST forward every public runtime value from the originating package
// unchanged. For an umbrella, a dropped or renamed re-export is a real regression that
// silently breaks `import { x } from 'azerothjs'`, so each value is asserted to be
// (a) defined and (b) the SAME reference as the export from its source package. A pure
// star-re-export or a typo in a named re-export would fail these identity checks.
import { describe, it, expect } from 'vitest';

import * as core from 'azerothjs';
import * as reactivity from '../src/reactivity/index.ts';
import * as renderer from '../src/renderer/index.ts';
import * as component from '../src/component/index.ts';
import * as form from '../src/form/index.ts';
import * as router from '../src/router/index.ts';
import * as server from '../src/ssr/index.ts';

// Each tuple is [exported-name, source-namespace]. Driven off the ACTUAL list in
// packages/core/src/index.ts - value exports only (types erase at runtime and cannot be
// reference-checked). Update this table only if core's index actually changes.
const reExports: Array<[string, Record<string, unknown>]> = [
    // Reactivity
    ['createSignal', reactivity],
    ['createEffect', reactivity],
    ['createMemo', reactivity],
    ['batch', reactivity],
    ['untrack', reactivity],
    ['on', reactivity],
    ['onCleanup', reactivity],
    ['onRootDispose', reactivity],
    ['createRoot', reactivity],
    ['createDeferred', reactivity],
    ['createSelector', reactivity],
    ['createResource', reactivity],
    ['createStream', reactivity],
    ['catchError', reactivity],
    ['onUncaughtError', reactivity],
    ['getRenderMode', reactivity],
    ['isStringMode', reactivity],
    ['isHydrating', reactivity],
    ['runInMode', reactivity],
    ['getStoreScope', reactivity],
    ['runInStoreScope', reactivity],

    // Renderer
    ['h', renderer],
    ['render', renderer],
    ['hydrate', renderer],
    ['hydrateIslands', renderer],
    ['Show', renderer],
    ['For', renderer],
    ['Switch', renderer],
    ['Match', renderer],
    ['Portal', renderer],
    ['destroyPortal', renderer],
    ['Dynamic', renderer],
    ['Suspense', renderer],
    ['Transition', renderer],
    ['createRef', renderer],
    ['classList', renderer],
    ['styleMap', renderer],
    ['css', renderer],
    ['collectStyleSheet', renderer],
    ['createRenderFrame', renderer],
    ['resetStyleSheet', renderer],

    // Component
    ['destroyComponent', component],
    ['ErrorBoundary', component],

    ['createStore', reactivity],

    // Form
    ['createForm', form],
    ['required', form],
    ['minLength', form],
    ['maxLength', form],
    ['min', form],
    ['max', form],
    ['pattern', form],
    ['email', form],
    ['url', form],
    ['oneOf', form],
    ['combine', form],
    ['phone', form],
    ['countries', form],
    ['getCountry', form],

    // Router
    ['createRouter', router],
    ['createBrowserHistory', router],
    ['createMemoryHistory', router],
    ['compilePath', router],
    ['parseQuery', router],
    ['stringifyQuery', router],
    ['targetToFullPath', router],
    ['Link', router],
    ['Routes', router],
    ['Outlet', router],
    ['useRoute', router],
    ['useMatch', router],
    ['useParams', router],
    ['useQuery', router],
    ['useNavigate', router],
    ['useRevalidate', router],
    ['useLoader', router],

    // Server (SSR)
    ['renderToString', server],
    ['renderToDocument', server]
];

describe('azerothjs re-export integrity', () =>
{
    it.each(reExports)('re-exports "%s" as the same reference as its source package', (name, source) =>
    {
        const reExported = (core as Record<string, unknown>)[name];
        const original = source[name];

        // Source package actually exports it (guards against a typo in this test table).
        expect(original, `source package is missing "${ name }"`).toBeDefined();
        // core forwards it (guards against a dropped re-export).
        expect(reExported, `core dropped the re-export "${ name }"`).toBeDefined();
        // Same reference - not a wrapper, copy, or shadowing local.
        expect(reExported).toBe(original);
    });

    it('exposes every value listed in the re-export table', () =>
    {
        // The table itself is the contract; this asserts none are silently undefined,
        // independent of the per-row .each above (a single roll-up signal).
        const missing = reExports
            .map(([name]) => name)
            .filter((name) => (core as Record<string, unknown>)[name] === undefined);
        expect(missing).toEqual([]);
    });

    it('re-exports callables as functions (not accidentally a value snapshot)', () =>
    {
        // Everything in the table except the `countries` dataset is a function. A broken
        // re-export that resolved to `undefined` or a non-callable would slip past a mere
        // `toBeDefined`, so spot-check callability across the whole surface.
        for (const [name] of reExports)
        {
            if (name === 'countries')
            {
                continue;
            }
            expect(typeof (core as Record<string, unknown>)[name], `"${ name }" should be a function`).toBe('function');
        }

        // The one non-function value export: the countries dataset is an array.
        expect(Array.isArray(core.countries)).toBe(true);
        expect(core.countries.length).toBeGreaterThan(0);
    });
});

describe('the compiled runtime lives on the internal subpath, not the public entry', () =>
{
    it('the public entry no longer leaks the compiler-emitted helpers', () =>
    {
        for (const name of ['tmpl', 'bindHole', 'bindContent', 'bindText', 'bindEvent', 'bindSlot', 'bindProps', 'setProp'])
        {
            expect((core as Record<string, unknown>)[name], `"${ name }" must NOT be public`).toBeUndefined();
        }
    });

    it('azerothjs/internal carries them for compiled output', async () =>
    {
        const internal = await import('azerothjs/internal');
        for (const name of ['tmpl', 'bindHole', 'bindContent', 'bindText', 'bindEvent', 'bindSlot', 'bindProps', 'setProp', 'h', 'isStringMode'])
        {
            expect(typeof (internal as Record<string, unknown>)[name], `internal "${ name }"`).toBe('function');
        }
    });
});

describe('azerothjs/semantics', () =>
{
    // The compiler, released versions of it and other tools import this vocabulary, so a name comes or goes on purpose only.
    it('exports these names and no others', async () =>
    {
        expect(Object.keys(await import('azerothjs/semantics')).sort()).toEqual([
            'ATTRIBUTES', 'BINDING_ATTRS', 'BUILTIN_COMPONENTS', 'BUILTIN_SET', 'CONTENT_PROPERTIES', 'DELEGATED_EVENTS',
            'DOM_PROPERTIES', 'FACTORY_ATTRS', 'FACTORY_COMPONENTS', 'HTML_NAMESPACE', 'ONE_ELEMENT_COMPONENTS', 'REFUSED_TAGS',
            'URL_ATTRIBUTES', 'VOID_ELEMENTS', 'attributeText', 'bindWriteBack', 'canonicalForeignTag', 'canonicalHandlerName',
            'contentChildrenMessage', 'contentModel', 'elementNamespace', 'escapeCarriageReturns',
            'executableScriptMessage', 'executableUrlMessage', 'externalRedirectMessage', 'fetcherReadMessage',
            'handlerValueMessage', 'hashCss', 'hostChildContext', 'hostEventType', 'hostNamespaceForTag',
            'isAbsoluteAppPath', 'isBindingAttr', 'isBranchPosition', 'isChildResolvedProperty',
            'isComponentTag', 'isDelegatedEvent', 'isEventNamespace', 'isExecutableUrl', 'isExternalUrl',
            'isFactoryProp', 'isReservedHostAttribute', 'isTagName', 'isTextValueProperty', 'leadingNewlinePad', 'markupValue',
            'neutralizeRawText', 'normalizeLineBreaks', 'rawTextParsedMessage', 'rawTextParsedRefusal', 'refValueMessage', 'refreshRefusal',
            'refreshTarget', 'refusedTagMessage', 'rendersAsImage', 'reservedHostAttributeMessage',
            'resolveMarkupContext', 'scopeSelectors', 'scriptTypeExecutes', 'srcdocMessage', 'textHoleValueMessage',
            'textOnlyChildMessage', 'textValue', 'textValueOwnerMessage', 'titleValueMessage', 'valueText', 'voidChildrenMessage'
        ]);
    });
});
