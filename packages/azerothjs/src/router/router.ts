/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * createRouter is the orchestrator. Every other router export is a thin reactive layer over
 * the Router it returns.
 *
 * The flow is one-way: navigate() pushes or replaces on the HistoryAdapter, the adapter's
 * subscription updates a single internal state signal, and the `location` and `match` memos
 * derive from that. A URL is therefore matched once per change, and every downstream read is
 * a near-free structural read.
 *
 * The history subscription is registered with the surrounding scope, so it - and, if it was
 * the last subscriber, the native popstate listener - is torn down on unmount. createRouter
 * MUST therefore run inside a root: render() wraps the tree in one, so a top-level component
 * is covered, but standalone use in a test has to wrap it explicitly.
 *
 * At construction the route tree is flattened to one entry per leaf, each a compiled
 * full-path matcher plus the root-to-leaf chain Outlet needs. Matching is a linear first-hit
 * scan, so configuration order defines priority, as it does in every other router on the web.
 */

import { loaderPresentation } from './loader-presentation.ts';
import { buildResource, type ResourceSeedKey } from '../reactivity/create-resource.ts';
import type { Getter, Resource } from '../reactivity/index.ts';
import {
    batch,
    createSignal,
    createMemo,
    createEffect,
    createRoot,
    getOwner,
    isStringMode,
    onRootDispose,
    untrack
} from '../reactivity/index.ts';
import type {
    GuardContext,
    HistoryAdapter,
    NavigateOptions,
    NavigateTarget,
    NavigationKind,
    Params,
    Query,
    Route,
    RouteComponent,
    RouteLoaderArgs,
    RouteLocation,
    RouteMatch,
    RouteState,
    RouterConfig
} from './types.ts';
import { isExternalUrl, externalRedirectMessage } from '../semantics.ts';
import { acceptRedirectTarget } from './redirect-target.ts';
import { joinBase, normalizeBase, stripBasePrefix } from './base.ts';
import { currentBase } from '../i18n/current-base.ts';
import { compilePath, type PathMatcher } from './path-pattern.ts';
import type { CacheEntry, DataCache, FamilyRecord } from '../reactivity/data-cache.ts';
import { CACHED_FAMILY, entryKeyFor, getDataCache, readValue, stableSerialize } from '../reactivity/data-cache.ts';
import { DEV } from '../reactivity/dev.ts';
import { invokeFetcher } from '../reactivity/invoke-fetcher.ts';
import { isRedirect } from './redirect.ts';
import { currentRenderDenial, deniedStatus, isDenied, seededDenial } from './denied.ts';
import { notFound } from './not-found.ts';
import { LOADER_HANDOFF_VERSION } from './handoff-wire.ts';
import { declaredQuery, parseQuery, reportInvalidSearch, stringifyQuery } from './query.ts';
import { prefixParams } from './loader-inputs.ts';
import { createBrowserHistory } from './history.ts';
import { shallowEqualRecord } from './shallow-equal.ts';

export type { NavigationKind } from './types.ts';

/**
 * Resolved lazy-route components (or their load errors), cached per Route object for
 * the process lifetime - a chunk downloads once no matter how many routers or
 * navigations touch the route.
 *
 * @internal
 */
const LAZY_CACHE = new WeakMap<Route, { component: RouteComponent } | { error: unknown }>();

/** Distinguishes each router's loader family; the position-keyed entries never cross routers. */
let routerSerial = 0;

/** DEV-only: routes already given the declare-a-search-schema hint. */
const queryHinted = new WeakSet<Route>();

/**
 * Resolves a route's component: the direct `component`, or the `lazy` chunk (fetched
 * once, cached). Exposed for the server (`matchAndLoad` pre-resolves lazy chains before
 * a synchronous SSR render) and for ahead-of-need prefetching (hover, viewport).
 */
export async function resolveRouteComponent(route: Route): Promise<RouteComponent>
{
    if (route.component !== undefined)
    {
        return route.component;
    }
    const cached = LAZY_CACHE.get(route);
    if (cached !== undefined)
    {
        if ('component' in cached)
        {
            return cached.component;
        }
        // A failed chunk load is NOT poisoned for the process: drop the failure and retry
        // below. componentOf keeps throwing the recorded error until a retry succeeds.
        LAZY_CACHE.delete(route);
    }
    if (route.lazy === undefined)
    {
        throw new Error(`Route "${ route.path }" has neither component nor lazy - createRouter validation should have caught this.`);
    }
    try
    {
        const loaded = await route.lazy();
        const component = typeof loaded === 'function' ? loaded : loaded.default;
        LAZY_CACHE.set(route, { component });
        return component;
    }
    catch (error)
    {
        LAZY_CACHE.set(route, { error });
        throw error;
    }
}

/**
 * The route's usable component NOW: direct, or the resolved lazy chunk. Throws the
 * chunk's LOAD ERROR when the fetch failed (an `<ErrorBoundary>` above `<Routes>`
 * catches it) and a plain error when called before the chunk arrived - `<Routes>`
 * guards on `router.chainReady()` so that never happens in the render path.
 *
 * @internal Exported for routes.ts and the SSR handoff.
 */
export function componentOf(route: Route): RouteComponent
{
    if (route.component !== undefined)
    {
        return route.component;
    }
    const cached = LAZY_CACHE.get(route);
    if (cached === undefined)
    {
        throw new Error(`Route "${ route.path }": the lazy chunk has not resolved yet. `
            + 'On the server, await matchAndLoad (or resolveRouteComponent) before rendering.');
    }
    if ('error' in cached)
    {
        throw cached.error;
    }
    return cached.component;
}

/**
 * Boot-time shape check: every route carries exactly ONE of `component` / `lazy`.
 * A silent both-or-neither would surface as a confusing render-time failure; the
 * boot error names the route.
 *
 * @internal
 */
function validateRouteTree(routes: Route[]): void
{
    for (const route of routes)
    {
        const hasComponent = route.component !== undefined;
        const hasLazy = route.lazy !== undefined;
        if (hasComponent === hasLazy)
        {
            throw new Error(`Route "${ route.path }" must declare exactly one of \`component\` or \`lazy\`; `
                + `it has ${ hasComponent ? 'both' : 'neither' }.`);
        }
        if (route.children !== undefined)
        {
            validateRouteTree(route.children);
        }
    }
}

/**
 * The object returned by `createRouter()`.
 *
 * Holds the reactive location/match signals and exposes imperative navigation
 * methods. Pass it to `<Link>`, `<Route>`, `<Outlet>`, or to the
 * `useRoute`/`useParams`/`useQuery` composables.
 */
export interface Router
{
    /**
     * Reactive snapshot of the current location.
     *
     * Updates whenever the URL changes, programmatically or via the browser's
     * back/forward buttons.
     */
    location: Getter<RouteLocation>;

    /**
     * The currently matched route, or `null` if no route matches.
     *
     * Reflects guard admission, which can precede lazy component readiness.
     * Structural equality keeps hash-only changes from invalidating this getter.
     */
    match: Getter<RouteMatch | null>;

    /**
     * What this page's ACTION returned when it refused a form submit, or undefined.
     *
     * Set for the render the refusal produced and for the hydration that adopts it, then
     * cleared by the next accepted navigation - a stale refusal outliving the screen it
     * belonged to would show yesterday's field errors on today's form.
     */
    actionResult: Getter<unknown>;

    /**
     * This request's CSRF token, seeded from the handoff. Empty after a client navigation,
     * where `<Form>` reads the cookie instead - a render has no cookie to read, and a
     * first load has no cookie at all until the response that carries this one.
     */
    csrfToken: Getter<string>;

    /**
     * @internal Writes what an ENHANCED submit was refused with, so `useActionResult()`
     * reads one slot whether the server rendered the refusal or a fetch received it.
     */
    setActionResult: (result: unknown) => void;

    /**
     * The current routing verdict. An undecided boot reports `pending`. A settled URL is
     * `match`, `not-found`, or `blocked` with its 401/403 status. Later guards hold the
     * previous verdict until their decision. Use `pending()` for ongoing navigation work.
     *
     * `<Routes>` dispatches on it, so most applications read it only for a header badge,
     * an analytics event, or a sign-in prompt outside the routed region.
     */
    state: Getter<RouteState>;

    /**
     * One resource PER ROUTE LEVEL (index 0 = root of the matched chain), sized
     * to the deepest chain in the route table. On a match change EVERY level
     * with a loader starts simultaneously - parallel by construction. A level
     * whose route has no loader (or is beyond the current chain) idles:
     * `data()` undefined, `loading()` false.
     *
     * Prefer `useLoader()` (nearest level inside a route component, typed via a
     * route handle) over indexing this directly.
     */
    loaders: ReadonlyArray<Resource<unknown>>;

    /** Loader views for the admitted selection, retained by each rendered Routes instance. @internal */
    loaderPresentation?: Getter<readonly (Resource<unknown> | undefined)[]>;
    /** Query admitted by the guard pipeline. @internal */
    acceptedSearch?: Getter<string>;

    /**
     * Marks every loader entry of the current location stale and refetches the
     * watched ones, resolving when those refetches settle. The one call a
     * mutation needs after changing what the page's loaders would return.
     */
    revalidate: () => Promise<void>;

    /**
     * Warms a URL before anyone navigates to it: its lazy chunks download and its loaders run,
     * into the SAME cache entries the navigation will read.
     *
     * That sharing is the whole design. A prefetch is not a second cache in front of the first
     * - it fills the first - so hovering and then clicking fetches ONCE, two links to the same
     * place cost one fetch, and a prefetch that is still in flight when the click lands is
     * joined rather than restarted.
     *
     * Resolves when the warming settles, so a caller can await it; failures are swallowed,
     * because a prefetch nobody asked for must never surface as an error. A URL that matches
     * no route, or is off-origin, does nothing.
     */
    prefetch: (to: NavigateTarget) => Promise<void>;

    /**
     * Reactive: true while ANY of the current navigation's work is in flight -
     * an undecided guard, a level loader still loading or a lazy route chunk still downloading.
     * The pending-indicator signal (top bars, spinners).
     */
    pending: Getter<boolean>;

    /**
     * Reactive: false while the matched chain contains a lazy route whose chunk
     * has not arrived yet. `<Routes>` holds the PREVIOUS screen until this goes
     * true, so navigation to a code-split route never flashes an empty frame.
     * @internal Consumed by `<Routes>`; user code wants {@link Router.pending}.
     */
    chainReady: Getter<boolean>;

    /** Whether the current URL and presentation match the server's initial route. @internal */
    canAdoptInitialRoute?: () => boolean;

    /** Whether route-change focus management is on (config `focus`, default true). @internal Consumed by `<Routes>`. */
    focusManagement: boolean;

    /**
     * Registers a LEAVE BLOCKER (the unsaved-form case): before any navigation
     * commits, every blocker runs with `{ from, to, kind }`; returning `false`
     * (or resolving to it) keeps the user where they are. Returns the
     * unregister function. Browser back/forward blocking is BEST-EFFORT and
     * SYNCHRONOUS-ONLY (the History API cannot truly veto a pop: the router
     * undoes the move, so use `window.confirm` - synchronous - for pop
     * prompts; an async verdict counts as allow on pop). Leaving the site
     * entirely is `beforeunload` territory - register your own listener.
     *
     * @example
     * const unblock = router.block(({ from }) => form.dirty() ? window.confirm('Discard changes?') : true);
     */
    block: (blocker: (context: { from: RouteLocation; to: NavigateTarget | null; kind: NavigationKind }) => boolean | Promise<boolean>) => () => void;

    /**
     * Navigates to `to`, pushing a new history entry.
     *
     * `to` may be a `fullPath` string or a structured object;
     * `options` accept `replace`, `state`, and `scroll`.
     *
     * @example
     * ```ts
     * router.navigate('/users/42');
     * router.navigate({ pathname: '/search', query: { q: 'azeroth' } });
     * router.navigate('/login', { replace: true, scroll: true });
     * ```
     */
    navigate: (to: NavigateTarget, options?: NavigateOptions) => void;

    /**
     * Replaces the current history entry with `to`.
     *
     * Equivalent to `navigate(to, { replace: true })` but cannot be inverted by
     * setting `replace: false`. Useful for redirects where you don't want the
     * original URL on the back stack.
     *
     * @example
     * ```ts
     * // Redirect after login without leaving the login page on the back stack
     * router.replace('/dashboard');
     * ```
     */
    replace: (to: NavigateTarget, options?: Omit<NavigateOptions, 'replace'>) => void;

    /** Steps back one history entry, same as the browser's Back button. */
    back: () => void;

    /** Steps forward one history entry, same as the browser's Forward button. */
    forward: () => void;

    /**
     * Resolves a `NavigateTarget` to the actual URL string that belongs in an
     * `<a href>`: the base-relative path with the configured `base` prefix
     * applied. External targets (`https://...`, `mailto:...`) are returned
     * unchanged.
     *
     * `<Link>` uses this so its rendered `href` points at the real
     * (base-prefixed) URL while app code keeps writing base-relative `to`
     * values.
     *
     * @example
     * ```ts
     * // With base: '/app'
     * router.href('/users/42');        // -> '/app/users/42'
     * router.href('https://x.com');    // -> 'https://x.com' (unchanged)
     * ```
     */
    href: (to: NavigateTarget) => string;
}

/**
 * Internal flat-list entry produced from the (possibly nested) input route
 * tree. One entry per leaf.
 *
 * @internal
 */
export interface LeafEntry
{
    matcher: PathMatcher;
    /** Root-to-leaf chain, used by `<Outlet>`. */
    matched: Route[];
}

/**
 * Joins a parent path and a child path into a full path.
 *
 * Handles the common edge cases so the user can write either leading-slash or
 * naked child paths and get a sane result.
 *
 *   joinPaths('/',  ''       )  -> '/'
 *   joinPaths('/',  'about'  )  -> '/about'
 *   joinPaths('/users', ''   )  -> '/users'
 *   joinPaths('/users', ':id')  -> '/users/:id'
 *   joinPaths('/users/', ':id') -> '/users/:id'
 *
 * @internal
 */
function joinPaths(parent: string, child: string): string
{
    let p = parent;
    if (p.length > 1 && p.endsWith('/'))
    {
        p = p.slice(0, -1);
    }

    let c = child;
    if (c.startsWith('/'))
    {
        c = c.slice(1);
    }

    if (c === '')
    {
        return p === '' ? '/' : p;
    }
    if (p === '' || p === '/')
    {
        return '/' + c;
    }
    return p + '/' + c;
}

/**
 * Walks the (possibly nested) route tree and emits one entry per leaf, where
 * each entry's matcher is built from the joined parent paths and the `matched`
 * array is the root-to-leaf chain.
 *
 * Internal nodes (routes that have children) become layouts: they're never
 * matched on their own and only appear inside the `matched` chain of one of
 * their descendants.
 *
 * @internal
 */
/**
 * @internal The memo behind {@link flattenRoutesFor}. Keyed on the routes ARRAY, so a table
 * that dies takes its entry with it; the value holds `Route` objects already reachable from
 * the key, so it adds no retention of its own.
 */
const FLATTENED = new WeakMap<Route[], LeafEntry[]>();

/**
 * The memoized TOP-LEVEL flatten - the one every server-side selection goes through.
 *
 * The server re-flattens per selection where the client flattens once at construction, and a
 * selection is not rare: a warm ISR hit pays one (the guarded predicate runs before the cache
 * read), an SSR render pays two, and an ISR cold miss pays three. At a 250-leaf table that is
 * the dominant cost of a cache hit.
 *
 * TOP LEVEL ONLY, and that is a correctness boundary rather than a convenience. {@link
 * flattenRoutes} recurses on `route.children` with a different `parentPath`/`parentChain`, so
 * an array's identity determines its table ONLY at the root. A `children` array mounted under
 * two parents - a settings subtree under both `/admin` and `/account` - is legal, and a memo
 * consulted inside the recursion would hand the second parent the first's chains: the second
 * subtree's URLs would resolve to the first's chain and {@link guardedMatch} would report the
 * first's guard verdict. Mounted the other way round that is an authorization BYPASS. The
 * recursion is therefore left with no knowledge of caching at all, so no later edit to it can
 * reintroduce the hazard.
 *
 * INVARIANT ON THE CALLER: a routes array must not be mutated after its first selection. The
 * memo is keyed on identity, not contents, so a route APPENDED afterwards is invisible - and
 * it fails open, since a guard added late would not be seen and the page could be cached. No
 * route table in this repo is mutated after construction and there is no dynamic-registration
 * API; a server that builds routes per request should build a NEW array, which simply misses
 * the memo.
 *
 * Left unenforced deliberately. A top-level length check would be an incomplete guard - it
 * catches an appended route and misses a push into a nested `children` array - and a partial
 * check on a security-relevant invariant buys false confidence. Setting `.guard` on an existing
 * route object IS seen, since a leaf entry holds the route by reference, so the exposed shape is
 * the exotic one: restructuring a live, shared array mid-flight. {@link buildRouter} has always
 * flattened once at construction, so such an app was already broken on the router path. Sound
 * enforcement would have to re-flatten, which is the cost this memo exists to remove.
 *
 * @internal
 */
export function flattenRoutesFor(routes: Route[]): LeafEntry[]
{
    const memo = FLATTENED.get(routes);
    if (memo !== undefined)
    {
        return memo;
    }
    // Deliberately outside the set: flattenRoutes THROWS on a malformed pattern (a duplicate
    // param, a mid-pattern wildcard), and a negative result must never be cached - the next
    // call has to throw again rather than return a half-built table.
    const flattened = flattenRoutes(routes);
    FLATTENED.set(routes, flattened);
    return flattened;
}

export function flattenRoutes(
    routes: Route[],
    parentPath = '',
    parentChain: Route[] = []
): LeafEntry[]
{
    const out: LeafEntry[] = [];

    for (const route of routes)
    {
        const fullPath = joinPaths(parentPath, route.path);
        const chain = [...parentChain, route];

        if (route.children && route.children.length > 0)
        {
            out.push(...flattenRoutes(route.children, fullPath, chain));
        }
        else
        {
            out.push({ matcher: compilePath(fullPath), matched: chain });
        }
    }

    return out;
}

/**
 * Splits a full URL fragment into its three components.
 *
 * `fullPath` is treated as `pathname[?search][#hash]`. Any of the three may be
 * empty. We don't use the URL constructor because it requires a base, and we
 * don't want to invent one.
 *
 * @internal
 */
export function splitFullPath(fullPath: string): { pathname: string; search: string; hash: string }
{
    const hashIdx = fullPath.indexOf('#');
    const hash = hashIdx >= 0 ? fullPath.slice(hashIdx) : '';
    const beforeHash = hashIdx >= 0 ? fullPath.slice(0, hashIdx) : fullPath;

    const searchIdx = beforeHash.indexOf('?');
    const search = searchIdx >= 0 ? beforeHash.slice(searchIdx) : '';
    const pathname = searchIdx >= 0 ? beforeHash.slice(0, searchIdx) : beforeHash;

    return { pathname, search, hash };
}

/**
 * Converts a `NavigateTarget` (string or structured) into a canonical
 * `fullPath` string.
 *
 * Adds the leading `?` to a built search and the leading `#` to a hash if the
 * caller forgot. We never strip these: they're part of the path's shape and
 * stripping them would silently change semantics.
 *
 * Exported so `<Link>` can render the same string into the `href` attribute
 * that `navigate()` would push to history. Both code paths produce the same
 * canonical form.
 *
 * @example
 * ```ts
 * targetToFullPath('/users/42');                              // -> '/users/42'
 * targetToFullPath({ pathname: '/search', query: { q: 'js' } }); // -> '/search?q=js'
 * targetToFullPath({ pathname: '/docs', hash: 'intro' });     // -> '/docs#intro'
 * ```
 */
export function targetToFullPath(target: NavigateTarget): string
{
    if (typeof target === 'string')
    {
        return target;
    }

    const search = target.query ? stringifyQuery(target.query) : '';
    const searchPart = search.length > 0 ? '?' + search : '';

    let hashPart = '';
    if (target.hash && target.hash.length > 0)
    {
        hashPart = target.hash.startsWith('#') ? target.hash : '#' + target.hash;
    }

    return target.pathname + searchPart + hashPart;
}

/**
 * Internal state that the location and match memos derive from.
 *
 * Bundling these into one signal means we match the URL exactly once per change
 * (in the history listener); the memos that read it are then near-free
 * structural reads.
 *
 * @internal
 */
interface InternalState
{
    fullPath: string;
    pathname: string;
    search: string;
    hash: string;
    /** Cached match result, used by both `location.params` and the `match` memo. */
    matched: RouteMatch | null;
    /** How this location came to be; rides into RouteLocation. */
    kind: NavigationKind;
    /** Pop distance (see RouteLocation.delta). */
    delta: number;
    /** The entry's stamp (see RouteLocation.key). */
    key: string;
}

/** @internal What the router stores in each history entry's state. */
interface StampedState
{
    __az: { key: string; index: number };
    state: unknown;
}

/** @internal The stamp of an entry's state, or null for unstamped/foreign entries. */
function stampOf(state: unknown): { key: string; index: number } | null
{
    const az = (state as StampedState | null | undefined)?.__az;
    return az !== undefined && typeof az.key === 'string' && typeof az.index === 'number' ? az : null;
}

/** @internal Eight base-36 characters from crypto, else Math.random, else zeros; never throws. */
function entryKeyEntropy(): string
{
    try
    {
        const [high = 0, low = 0] = globalThis.crypto.getRandomValues(new Uint32Array(2));
        return (high * 2 ** 21 + (low >>> 11)).toString(36).padStart(8, '0').slice(-8);
    }
    catch
    {
        try
        {
            return Math.random().toString(36).slice(2, 10).padEnd(8, '0');
        }
        catch
        {
            return '00000000';
        }
    }
}

/** @internal Per evaluation: a new document restores the tab's stamps but restarts the counter. */
const ENTRY_KEY_PREFIX = 'az' + entryKeyEntropy() + '-';
let nextEntryKey = 0;
function freshKey(): string
{
    return ENTRY_KEY_PREFIX + String(++nextEntryKey);
}

/**
 * Builds a {@link Router} from a route config: the reactive `location`, `match` and `loader`,
 * plus the imperative navigate, replace, back, forward and href.
 *
 * MUST be created inside a root, or the history subscription and the native popstate listener
 * leak. render() provides one, so a top-level component is covered; a test has to wrap it.
 *
 * Route ORDER is priority - the first matching leaf wins - so put specific routes before
 * catch-alls.
 *
 * The URL is matched once per change and `match` compares structurally, so a cosmetic change
 * such as a new hash does not invalidate anything downstream. The loader is a resource keyed
 * on the match, which is where its cancellation and race guard come from for free. A `base`
 * is prefixed on write and stripped on read, so routes, params and `<Link to>` all stay
 * base-relative; a URL outside the configured base simply does not match, though `location`
 * still reflects the raw pathname.
 *
 * navigate runs untracked, so calling it inside an effect adds no subscriptions.
 *
 * @param config - Routes, and optionally `base`, `history` and `mode`.
 * @returns The {@link Router}. It cleans up when the surrounding root disposes.
 * @example
 * const router = createRouter({
 *     routes: [
 *         { path: '/', component: Home },
 *         { path: '/users/:id', component: UserPage }
 *     ]
 * });
 *
 * router.navigate('/users/42');
 * router.location().params.id; // '42'
 *
 * @see {@link Link} and {@link Routes}, which read the router this returns.
 */
export function createRouter(config: RouterConfig): Router
{
    // A router built OUTSIDE any ownership scope (module scope, an app-lifetime
    // singleton - a documented shell shape) gets its own root, exactly as createStore
    // gives its factory one: the internal effects need an owner to register against,
    // and an app-lifetime router's disposer is deliberately dropped because the state
    // is meant to outlive every mount. Under an ambient owner nothing changes - a
    // component-scoped router still disposes with its component.
    if (getOwner() === null)
    {
        let built!: Router;
        createRoot(() =>
        {
            built = buildRouter(config);
        });
        return built;
    }
    return buildRouter(config);
}

/** @internal The construction body; runs under whichever owner createRouter resolved. */
function buildRouter(config: RouterConfig): Router
{
    validateRouteTree(config.routes);
    // NOT flattenRoutesFor, and not because there is nothing to gain (there isn't - this runs
    // once per router). `RouteMatch.matched` is PUBLIC and MUTABLE (types.ts) and matchPathname
    // hands out `entry.matched` verbatim below, so a component reaching it through useMatch()
    // can write to it. createRouter runs per SSR request, which is what keeps that array
    // request-private; sharing one table here would hand every concurrent render the same
    // mutable chain.
    const leaves = flattenRoutes(config.routes);
    const history: HistoryAdapter = config.history ?? createBrowserHistory();

    // The deepest possible chain, known statically: one loader resource per level
    // is created up front (resources need the surrounding ownership scope).
    const maxDepth = leaves.reduce((deepest, entry) => Math.max(deepest, entry.matched.length), 0);

    // Canonical base prefix ('' when there's no base). The router works in
    // base-relative space internally: route patterns, location.pathname,
    // params, and <Link to> are all base-relative. The prefix is added only
    // when writing to history and stripped only when reading from it.
    // With no base configured the router adopts the prefix the document lives under (the
    // server's render pin, the client's <html data-azeroth-base>), so a prefixed url matches
    // the same route on both sides. '' or '/' opts out.
    const base = normalizeBase(config.base ?? currentBase());

    // Resolves a NavigateTarget to the final URL string used for history writes
    // and <Link> hrefs: base-prefixed for internal paths, untouched for
    // external URLs.
    function resolve(target: NavigateTarget): string
    {
        const full = targetToFullPath(target);
        return isExternalUrl(full) ? full : joinBase(base, full);
    }

    function matchPathname(pathname: string): RouteMatch | null
    {
        for (const entry of leaves)
        {
            const result = entry.matcher.match(pathname);
            if (result === null)
            {
                continue;
            }

            const leaf = entry.matched[entry.matched.length - 1];
            if (leaf === undefined)
            {
                continue; // matched chains are never empty; satisfies the indexed-access check
            }

            return {
                route: leaf,
                params: result.params,
                matched: entry.matched,
                pathname
            };
        }
        return null;
    }

    function buildState(rawFullPath: string, kind: NavigationKind, delta: number, key: string): InternalState
    {
        const { pathname: rawPathname, search, hash } = splitFullPath(rawFullPath);

        // Match (and expose) in base-relative space. When the URL is outside
        // the base, `inner` is null so nothing matches, and we fall back to the
        // raw pathname for the location snapshot.
        const inner = stripBasePrefix(rawPathname, base);
        const pathname = inner ?? rawPathname;

        return {
            fullPath: pathname + search + hash,
            pathname,
            search,
            hash,
            matched: inner === null ? null : matchPathname(inner),
            kind,
            delta,
            key
        };
    }

    // ENTRY STAMPS. Each router-written history entry carries { key, index } in its
    // state (the user's own state rides beside it, under `.state`), which is what
    // makes pop DIRECTION (delta) knowable and gives scroll restoration its keys.
    // The index/key trackers follow the CURRENT entry.
    const bootStamp = stampOf(history.state?.());
    let currentIndex = bootStamp?.index ?? 0;
    let currentKey = bootStamp?.key ?? freshKey();
    if (bootStamp === null && history.state !== undefined)
    {
        // Stamp the entry the router booted on (no subscriber is attached yet, so
        // this replace notifies nobody). A revisit of this entry then restores.
        history.replace(history.current(), { __az: { key: currentKey, index: 0 }, state: undefined } satisfies StampedState);
    }

    // Initial state, read straight from the live URL.
    const initialState = buildState(history.current(), 'push', 0, currentKey);
    const [state, setState] = createSignal<InternalState>(initialState);
    const seed = config.initialLoaderData;
    const adopt = seed !== undefined
        && seed.version === LOADER_HANDOFF_VERSION
        && Array.isArray(seed.data)
        && seed.path === initialState.pathname + initialState.search;
    const initialDenial = currentRenderDenial() ?? (adopt ? seededDenial(seed) : null);

    // What CAUSED the latest location change. performNavigate stamps a pending
    // kind just before the adapter call (whose subscribers run synchronously);
    // a change arriving with NO pending stamp came from the browser itself -
    // popstate, i.e. back/forward - and reads as 'pop'.
    let pendingKind: 'push' | 'replace' | null = null;

    // React to URL changes.
    let suppressPop = false;
    const unsubHistory = history.subscribe((fullPath) =>
    {
        const kind: NavigationKind = pendingKind ?? 'pop';
        pendingKind = null;

        const stamp = stampOf(history.state?.());
        let delta = 0;
        if (kind === 'pop' && stamp !== null)
        {
            delta = stamp.index - currentIndex;
        }

        // Pop blocking, best-effort: the browser already moved, so a block means
        // UNDOING the move (whose own pop must not re-consult the blockers). Only
        // synchronous verdicts can hold a pop - see Router.block.
        if (kind === 'pop')
        {
            if (suppressPop)
            {
                suppressPop = false;
                currentIndex = stamp?.index ?? currentIndex;
                currentKey = stamp?.key ?? currentKey;
                return;
            }
            if (blockers.size > 0)
            {
                const context = { from: untrack(location), to: null, kind };
                const blocked = [...blockers].some((blocker) => blocker(context) === false);
                if (blocked)
                {
                    suppressPop = true;
                    if (delta < 0)
                    {
                        history.forward();
                    }
                    else
                    {
                        history.back();
                    }
                    return;
                }
            }
        }

        if (kind === 'pop')
        {
            recordScroll();
        }
        currentIndex = stamp?.index ?? (kind === 'push' ? currentIndex + 1 : currentIndex);
        currentKey = stamp?.key ?? freshKey();

        setState(buildState(fullPath, kind, delta, currentKey));
    });

    // Cleanup when the surrounding root tears down. If this call happens
    // outside a root, the disposer is silently dropped (see onRootDispose docs)
    // and the popstate listener will leak; the JSDoc on createRouter spells out
    // the requirement.
    onRootDispose(unsubHistory);

    /**
     * Everything one level's loader run needs, staged by the level's KEY MEMO the moment it
     * computes the key. The fetcher reads the CURRENTLY staged record for its key - same
     * key, same declared inputs, so re-staging is idempotent and a re-run for a non-query
     * reason receives current values.
     *
     * @internal
     */
    interface StagedTrigger
    {
        level: number;
        loader: (args: RouteLoaderArgs) => Promise<unknown>;
        params: Params;
        query: Query;
        parentKey: string | null;
    }

    /**
     * The matched route, with structural equality so cosmetic URL changes (e.g.
     * only the hash) don't invalidate downstream effects that watch the matched
     * route.
     */
    // Structural match equality: cosmetic URL changes (hash-only) must not invalidate
    // downstream effects. `a`/`b` are previous/next values (a memo's first computed
    // value bypasses `equals`); either side can be null ("no route matched").
    const matchEquals = (a: RouteMatch | null, b: RouteMatch | null): boolean =>
    {
        if (a === b)
        {
            return true;
        }
        if (a == null || b == null)
        {
            return false;
        }
        // The CHAIN, not the leaf. One route config reused under two parents occupies two
        // POSITIONS that share a leaf object, so comparing the leaf alone reports them equal:
        // the memo never updates, the previous position keeps rendering, and its guards are
        // never re-entered - wrong-route data and an authorization bypass at once. The leaf is
        // the chain's last element, so comparing the chain subsumes comparing it.
        if (a.matched.length !== b.matched.length)
        {
            return false;
        }
        for (let level = 0; level < a.matched.length; level++)
        {
            if (a.matched[level] !== b.matched[level])
            {
                return false;
            }
        }
        return shallowEqualRecord(a.params, b.params);
    };

    // The guard receives pathname, parameters and query. The hash and history stamp are
    // cosmetic. Preserve the structural equality of the public match independently below.
    const guardLocation = createMemo(state, {
        equals: (a, b) => a.pathname === b.pathname && a.search === b.search && matchEquals(a.matched, b.matched)
    });

    // Navigation machinery the guard effect below can reach on its FIRST synchronous run
    // (a guard that vetoes or redirects the boot URL calls performNavigate immediately).
    // These bindings must exist before that run - the scroll/blocker state is declared here,
    // ahead of the guard effect, rather than beside the scroll/block code lower down, so a
    // boot-time guard redirect cannot hit a temporal-dead-zone ReferenceError.
    const scrollManaged = config.scroll !== false && typeof window !== 'undefined';
    const scrollPositions = new Map<string, { x: number; y: number }>();
    /**
     * How many history entries' scroll positions to keep. A saved position is only useful
     * while its entry can still be navigated BACK to, and browsers cap that themselves
     * (Chrome keeps about 50 entries per tab), so a bound comfortably above the reachable
     * depth loses nothing observable - while an unbounded map grew one entry per
     * navigation for the tab's lifetime, repeated navigations to the same URL included,
     * because every push mints a fresh history key. Evicting degrades to the path a
     * never-visited entry already takes: `saved` is null and the hash-anchor / scroll-to-top
     * branch runs.
     */
    const SCROLL_MEMORY = 64;
    let navScrollOverride: boolean | undefined = undefined;
    const blockers = new Set<(context: { from: RouteLocation; to: NavigateTarget | null; kind: NavigationKind }) => boolean | Promise<boolean>>();

    // An unresolved boot has no verdict. Later guards keep the last settled presentation.
    // A known server denial is already a presentation and can be adopted synchronously.
    const [routeState, setRouteState] = createSignal<RouteState>(
        initialDenial !== null ? { kind: 'blocked', status: initialDenial }
            : initialState.matched === null ? { kind: 'not-found' } : { kind: 'pending' },
        {
            equals(a, b)
            {
                if (a.kind === 'match')
                {
                    return b.kind === 'match' && matchEquals(a.match, b.match);
                }
                if (a.kind === 'blocked')
                {
                    return b.kind === 'blocked' && a.status === b.status;
                }
                return a.kind === b.kind;
            }
        }
    );
    const match = createMemo<RouteMatch | null>(() =>
    {
        const verdict = routeState();
        return verdict.kind === 'match' ? verdict.match : null;
    });
    const [guarding, setGuarding] = createSignal(false);
    const [searchString, setSearchString] = createSignal(initialState.search);

    // Seeded like the denial and for the same reason: the server rendered the refusal, so the
    // client has to start holding it rather than discover it.
    const [actionResult, setActionResult] = createSignal<unknown>(config.initialLoaderData?.action);

    // WHERE that refusal belongs, captured here rather than read from `initialState` later in
    // this function: the guard effect's first run is SYNCHRONOUS and reaches `accept` before
    // those bindings exist, so reading one is a temporal-dead-zone ReferenceError - the same
    // hazard the scroll and blocker state is hoisted above the effect to avoid.
    const csrfSeed = config.initialLoaderData?.csrf ?? '';
    let refusalPath: string | null = config.initialLoaderData?.action !== undefined
        ? config.initialLoaderData.path
        : null;

    // A user-facing snapshot. Re-derives only when state changes. `params` come from the
    // GUARDED match (declared below; the memo body runs lazily, after it exists): params
    // are MATCH OUTPUT - the thing guards gate - not URL truth, so a pending navigation's
    // params must not surface through live components while the old chain is still
    // rendered. pathname/search/hash stay raw URL truth, so
    // during an async guard hold the pathname may briefly LEAD the params.
    const location = createMemo<RouteLocation>(() =>
    {
        const s = state();
        return {
            pathname: s.pathname,
            search: s.search,
            hash: s.hash,
            params: match()?.params ?? {},
            query: parseQuery(s.search),
            fullPath: s.fullPath,
            navigationKind: s.kind,
            delta: s.delta,
            key: s.key
        };
    });
    let bootSeedOpen = adopt && initialDenial === null;
    let guardRun = 0;
    onRootDispose(() =>
    {
        guardRun++;
    });
    let lastAcceptedLocation: RouteLocation | null = null;

    createEffect(() =>
    {
        const input = guardLocation();
        // A guard re-run due to a tracked signal still snapshots the latest history
        // stamp and fragment, even though those alone do not trigger a run.
        const s = untrack(state);
        const m = input.matched;
        const run = ++guardRun;

        const finish = (): void =>
        {
            if (run === guardRun)
            {
                setGuarding(false);
            }
        };
        const settle = (verdict: RouteState): void =>
        {
            finish();
            if (verdict.kind !== 'match' || s.pathname !== initialState.pathname || s.search !== initialState.search)
            {
                bootSeedOpen = false;
            }
            // Composed from the ACCEPTED match directly rather than read from location():
            // location's params now derive from the guarded match, which at this point
            // still holds the PREVIOUS navigation - reading it here would pair the
            // accepted target's pathname with stale params, and that snapshot is exactly
            // what the NEXT navigation's GuardContext.from receives (the one pipeline
            // carve-out, pinned by the from-params spec).
            lastAcceptedLocation = {
                pathname: s.pathname,
                search: s.search,
                hash: s.hash,
                params: verdict.kind === 'match' ? verdict.match.params : {},
                query: parseQuery(s.search),
                fullPath: s.fullPath,
                navigationKind: s.kind,
                delta: s.delta,
                key: s.key
            };
            setSearchString(s.search);
            setRouteState(verdict);
        };
        const accept = (value: RouteMatch | null): void =>
        {
            // A refusal belongs to the submit that produced it. Navigating away accepts a new
            // location, and carrying it over would put those field errors on the next form.
            if (refusalPath !== null && s.pathname + s.search !== refusalPath)
            {
                refusalPath = null;
                setActionResult(() => undefined);
            }
            settle(value === null ? { kind: 'not-found' } : { kind: 'match', match: value });
        };
        const veto = (status: 401 | 403): void =>
        {
            // The vetoed navigation SETTLES here rather than rewinding to the previous URL:
            // the URL a deep link answers 401/403 for is the URL an in-app click lands on, so
            // both reach the same blocked UI. The route itself still never renders - `match`
            // goes null, and only `denied` says why.
            settle({ kind: 'blocked', status });
        };
        // True = pass; false = this navigation is settled (veto or redirect performed).
        const applyVerdict = (verdict: unknown): boolean =>
        {
            if (isDenied(verdict))
            {
                veto(deniedStatus(verdict));
                return false;
            }
            if (verdict === false)
            {
                veto(403);
                return false;
            }
            if (verdict === true || verdict === undefined || verdict === null)
            {
                return true;
            }
            const target = isRedirect(verdict) ? verdict : { to: verdict as NavigateTarget, replace: true };
            const accepted = acceptRedirectTarget(target.to);
            if (!accepted.accepted)
            {
                // Fails CLOSED, like a throwing guard below: the guarded route must not render
                // just because its redirect was refused. Reported unconditionally - this path
                // used to reach history.pushState, which throws SecurityError on a cross-origin
                // URL from OUTSIDE the guard's try/catch, so the navigation half-settled.
                console.error(`[azerothjs/router] ${ externalRedirectMessage(accepted.target) }`);
                veto(403);
                return false;
            }
            // A new URL's guard owns the next verdict. A leave blocker may decline or
            // delay this automatic navigation, just as it can a user-initiated one.
            const redirected = (committed: boolean): void =>
            {
                if (run !== guardRun)
                {
                    return;
                }
                if (committed)
                {
                    if (untrack(guardLocation) === input)
                    {
                        // Identical guard input (including a fragment-only redirect).
                        // The current guard did not admit this page.
                        veto(403);
                    }
                }
                else if (untrack(routeState).kind === 'pending')
                {
                    veto(403);
                }
                else
                {
                    finish();
                }
            };
            const result = untrack(() => performNavigate(accepted.to, { replace: target.replace }, run));
            if (typeof result === 'boolean')
            {
                redirected(result);
            }
            else
            {
                setGuarding(true);
                void result.then(
                    committed => batch(() => redirected(committed)),
                    (error: unknown) => batch(() =>
                    {
                        if (run === guardRun)
                        {
                            settleThrow(error);
                        }
                    })
                );
            }
            return false;
        };
        const settleThrow = (error: unknown): void =>
        {
            if (isRedirect(error) || isDenied(error))
            {
                applyVerdict(error);
                return;
            }
            // A throwing guard fails CLOSED at 403: the guarded route must not render, and a
            // fault is not a reason to serve it. Deliberately NOT dev-gated - the exception is
            // swallowed here, and a production navigation stopping dead needs its one signal.
            console.error('[azerothjs/router] a route guard threw; navigation vetoed.', error);
            veto(403);
        };

        if (m === null)
        {
            accept(null);
            return;
        }

        const context: GuardContext = {
            params: m.params,
            pathname: m.pathname,
            query: parseQuery(s.search),
            from: lastAcceptedLocation,
            // Null, explicitly, and never a synthesised Request: a fabricated one would answer
            // `{}` for the visitor's cookies, and a guard reading identity must fail closed
            // here rather than believe an empty jar.
            request: null
        };
        const proceed = (index: number): void =>
        {
            for (let i = index; i < m.matched.length; i++)
            {
                const guardFn = m.matched[i]?.guard;
                if (guardFn === undefined)
                {
                    continue;
                }
                let verdict: unknown;
                try
                {
                    verdict = guardFn(context);
                }
                catch (error)
                {
                    settleThrow(error);
                    return;
                }
                if (typeof (verdict as PromiseLike<unknown> | null)?.then === 'function')
                {
                    // Async guard: the navigation HOLDS (pending() true) until it settles;
                    // a newer navigation supersedes this run entirely.
                    setGuarding(true);
                    void Promise.resolve(verdict as PromiseLike<unknown>).then(
                        resolved => batch(() =>
                        {
                            if (run === guardRun && applyVerdict(resolved))
                            {
                                proceed(i + 1);
                            }
                        }),
                        (error: unknown) => batch(() =>
                        {
                            if (run === guardRun)
                            {
                                settleThrow(error);
                            }
                        })
                    );
                    return;
                }
                if (!applyVerdict(verdict))
                {
                    return;
                }
            }
            accept(m);
        };
        proceed(0);
    });

    // SSR: effects never run in string mode, so the guarded-match pipeline above
    // stays silent and <Routes> would serialize the fallback for EVERY url. Guards
    // gate NAVIGATION; by the time a server renders, the request was already routed
    // and authorized - matchAndLoad runs the chain's guards server-side and turns a
    // redirecting/vetoing guard into a real 302/skip BEFORE any rendering starts.
    // The string render is a pure serializer of that decision: accept the raw match
    // synchronously and do not re-run guards (an async guard could never settle
    // inside a synchronous render anyway).
    // A pinned denial is the ONE case where that decision was "do not render this": accepting
    // the raw match here would serialize the component the guard declined, at the 403 the
    // server is about to send. `match` stays null and only `state()` says why.
    if (isStringMode() && initialDenial === null)
    {
        const current = initialState.matched;
        setRouteState(current === null ? { kind: 'not-found' } : { kind: 'match', match: current });
    }

    // Hydration/SSR handoff: server-loaded data is adopted for the INITIAL location only -
    // and only when its path (pathname + search) is EXACTLY what this router booted at AND
    // the wire-format version matches, so a stale payload, a URL mismatch, or an old-server
    // shape all fall back to a normal fetch instead of serving the wrong data. Adoption
    // seeds each LEVEL's resource as already settled: data is synchronously readable during
    // an SSR render and the hydrating client never refetches what the server just loaded.
    /**
     * Whether the server could not load this level. Its resource is seeded ERRORED rather
     * than left to fetch: the server rendered that level's own failure UI, and a client
     * that boots it loading renders something the server did not - a hydration mismatch,
     * not a cosmetic difference. The reason never crosses the wire (see LoaderHandoff.failed),
     * so the client's error is a generic one; the server logged the real fault.
     */
    const seedFailed = (level: number): boolean =>
        adopt && (
            (Array.isArray(seed.failed) && seed.failed.includes(level))
            || (Array.isArray(seed.missing) && seed.missing.includes(level)));

    /**
     * The failure a seeded level reports. Built per level, so no two share an identity, and a
     * declared not-found rebuilds the real SENTINEL - `isNotFound(error())` is the branch the
     * level's component writes, and it has to answer the same on the server as it does after a
     * client navigation. A fault gets a generic error: its reason never crossed the wire.
     */
    const seededFailure = (level: number): unknown =>
        (adopt && Array.isArray(seed.missing) && seed.missing.includes(level)
            ? notFound()
            : new Error('This route\'s data could not be loaded on the server.'));

    // --- loader identity ----------------------------------------------------------------
    // Every POSITION in the tree gets an id - the chain PREFIX, not the config object, and not
    // the joined pattern (which collides across same-path sibling layouts). A config object
    // reused under two parents occupies TWO positions and must key separately, while two
    // sibling leaves still SHARE their layout's id because they share every prefix above
    // themselves. A level's cache key is that position id +
    // the PREFIX params slice (params bound by levels 0..N - never a descendant's, which is
    // what confined a leaf navigation's refetch to the leaf) + the search component: a
    // route WITH a `search` schema keys on the serialized parse output (declared subset,
    // defaults and coercions normalized, invalid degrades to {}), a route WITHOUT one keys
    // on the full search string - schema-less routes keep refetching on any query change.
    const positionIds = new WeakMap<Route[], number[]>();
    {
        let nextId = 0;
        interface PositionNode { id: number; below: Map<Route, PositionNode> }
        const top = new Map<Route, PositionNode>();
        for (const entry of leaves)
        {
            const ids: number[] = [];
            let level = top;
            for (const route of entry.matched)
            {
                let node = level.get(route);
                if (node === undefined)
                {
                    node = { id: nextId, below: new Map() };
                    nextId += 1;
                    level.set(route, node);
                }
                ids.push(node.id);
                level = node.below;
            }
            // Keyed on the chain ARRAY, which is the very array the match carries
            // (`matched: entry.matched` above), so a key lookup is one WeakMap read plus an
            // index rather than a walk down the tree on every level of every navigation.
            positionIds.set(entry.matched, ids);
        }
    }

    /** The declared query a level's loader receives and its key serializes: parsed through
     * the route's schema when one exists (so key and arguments can never skew), the full
     * parsed query otherwise. */
    function levelQuery(route: Route, search: string): Query
    {
        const query = parseQuery(search);
        if (route.search === undefined)
        {
            // DEV hint, once per route: a schema-less loader touching `query` refetches on
            // EVERY query change; declaring a `search` schema confines it to the declared
            // subset. An optimization pointer, not a correctness warning.
            if (DEV && route.loader !== undefined && !queryHinted.has(route))
            {
                return new Proxy(query, {
                    get: (target, property, receiver): unknown =>
                    {
                        if (!queryHinted.has(route))
                        {
                            queryHinted.add(route);
                            console.info(`[azerothjs/router] the loader for "${ route.path }" reads query without a `
                                + 'search schema, so ANY query change refetches it; declare `search` to key on the fields it uses.');
                        }
                        return Reflect.get(target, property, receiver);
                    }
                });
            }
            return query;
        }
        // Reported through the same door useSearch uses, sharing its throttle: the loader key
        // and the loader argument are both built from the degraded {}, so a schema that cannot match
        // makes a loader refetch on a query it cannot see. The SSR path stays silent by design.
        const schema = route.search;
        return declaredQuery(schema, query, (errors) => reportInvalidSearch(schema, search, errors));
    }

    function levelKeyFor(m: RouteMatch | null, search: string, level: number, query?: Query): string | null
    {
        const route = m?.matched[level];
        if (m === null || route === undefined || !route.loader)
        {
            return null;
        }
        // The SAME slice the loader argument is built from, so the key cannot describe less
        // than the value describes. The schema-less search component stays the raw STRING:
        // a key FINER than the argument only costs a cache hit, which is the safe direction.
        const prefix = prefixParams(m.matched, level, m.params);
        const searchComponent = route.search === undefined ? search : query ?? levelQuery(route, search);
        return `${ positionIds.get(m.matched)?.[level] ?? -1 }#${ level }|${ stableSerialize(prefix) }|${ stableSerialize(searchComponent) }`;
    }

    /** The nearest ancestor level WITH a loader, as a key, or null at the root. */
    function parentKeyFor(m: RouteMatch, search: string, level: number): string | null
    {
        for (let above = level - 1; above >= 0; above--)
        {
            const key = levelKeyFor(m, search, above);
            if (key !== null)
            {
                return key;
            }
        }
        return null;
    }

    // One loader FAMILY per router: entries are keyed by the level key, fetched by reading
    // the staged trigger back. The family record is branded straight onto the fetcher so
    // createResource takes the shared-entry path.
    routerSerial += 1;
    // The trigger's OWNER is the cache entry that will be fetched with it, so it is held
    // BY that entry and dies with it. A name-keyed Map here would be a second lifetime
    // with no eviction of its own: its keys fold route params, so it grew once per
    // distinct URL for the router's lifetime while the cache beside it expired normally.
    const triggerFor = new WeakMap<CacheEntry, StagedTrigger>();
    // Without cache entries, the level source stages this descriptor as its key is sampled.
    // Its driver consumes it synchronously. An explicit refetch resamples the source even
    // on the same key, so another level's earlier stage cannot displace this one.
    let handoff: { key: string; trigger: StagedTrigger } | null = null;

    /** Records one level's trigger against the entry that will carry it. */
    function stageTrigger(key: string, trigger: StagedTrigger): void
    {
        const cache = getDataCache();
        if (cache !== null)
        {
            triggerFor.set(cache.entryFor(loaderFamily, [key]), trigger);
        }
        handoff = { key, trigger };
    }
    const loaderFamily: FamilyRecord = {
        name: `azeroth.loader#${ routerSerial }`,
        fetcher: (async (key: string, signal: AbortSignal): Promise<unknown> =>
        {
            const cache = getDataCache();
            const selfEntry = cache?.peek(loaderFamily, [key]);
            const trigger = (selfEntry === undefined ? undefined : triggerFor.get(selfEntry))
                ?? (handoff?.key === key ? handoff.trigger : undefined);
            if (trigger === undefined)
            {
                throw new Error('[azerothjs/router] internal: a loader fetch ran for a key that was never staged.');
            }
            if (selfEntry !== undefined)
            {
                // Parent renewal looks children up by ENTRY key, so the stamp must be the parent
                // entry's full key, not the raw level key it wraps. Unused until this run awaits
                // the parent, which records it again.
                cache?.linkParent(selfEntry, trigger.parentKey === null
                    ? null
                    : entryKeyFor(loaderFamily, [trigger.parentKey]), false);
            }
            const parent = parentPromiseFor(cache ?? null, trigger.parentKey, selfEntry);
            // `request` is null in the browser, for the reason the guard context states: a
            // synthesised Request would carry an empty cookie jar and read as the visitor's.
            return invokeFetcher(trigger.loader, undefined, () =>
                trigger.loader({ params: trigger.params, query: trigger.query, signal, parent, request: null }));
        }) as FamilyRecord['fetcher'],
        fresh: 0,
        retain: 5 * 60 * 1000
    };
    const brandedLoaderFetcher = Object.assign(
        (key: string, signal: AbortSignal) => (loaderFamily.fetcher as (k: string, s: AbortSignal) => Promise<unknown>)(key, signal),
        { [CACHED_FAMILY]: loaderFamily }
    );

    /**
     * `args.parent` over the parent level's ENTRY - a partition: in-flight awaits its
     * settlement; a VALUED idle parent (fresh, stale, or errored) delivers its retained
     * value; an absent or valueless parent is read through the registry, which starts its
     * fetch. Lazily resolved through a thenable so awaiting it is what records the
     * parent-child dependency edge.
     */
    function parentPromiseFor(cache: DataCache | null, parentKey: string | null, childEntry: CacheEntry | undefined): Promise<unknown>
    {
        const resolveParent = (): Promise<unknown> =>
        {
            if (parentKey === null || cache === null)
            {
                return Promise.resolve(undefined);
            }
            const parentEntry = cache.peek(loaderFamily, [parentKey]);
            if (parentEntry === undefined)
            {
                // The parent's entry is gone, and its trigger went with it, so there is
                // nothing to fetch WITH: reading it would create a fresh entry whose fetch
                // has no staged trigger and would throw the internal error above. A parent
                // whose data has expired resolves undefined - the same answer as no parent.
                return Promise.resolve(undefined);
            }
            if (parentEntry.inflight === null && !parentEntry.hasValue)
            {
                return readValue(cache, loaderFamily, [parentKey]);
            }
            if (parentEntry.inflight !== null)
            {
                // The awaiting child is an audience: the waiter keeps a zero-subscriber
                // parent's fetch from aborting under it mid-settlement.
                cache.holdWaiter(parentEntry);
                return cache.settlementFor(parentEntry, parentEntry.inflight.startedSeq).then(() =>
                {
                    if (parentEntry.hasError && !parentEntry.hasValue)
                    {
                        throw parentEntry.error;
                    }
                    return parentEntry.value;
                }).finally(() =>
                {
                    cache.releaseWaiter(parentEntry);
                });
            }
            return Promise.resolve(parentEntry.value);
        };
        let inner: Promise<unknown> | null = null;
        const thenable = {
            then<TOk, TErr>(onOk?: (value: unknown) => TOk, onErr?: (reason: unknown) => TErr): Promise<TOk | TErr>
            {
                if (childEntry !== undefined)
                {
                    cache?.linkParent(childEntry, childEntry.parentKey, true);
                }
                inner ??= resolveParent();
                return inner.then(onOk, onErr);
            },
            catch(onErr?: (reason: unknown) => unknown): Promise<unknown>
            {
                return thenable.then(undefined, onErr);
            },
            finally(onFinally?: () => void): Promise<unknown>
            {
                return thenable.then(
                    (value) =>
                    {
                        onFinally?.();
                        return value;
                    },
                    (reason: unknown) =>
                    {
                        onFinally?.();
                        throw reason;
                    }
                );
            }
        };
        return thenable as unknown as Promise<unknown>;
    }

    // v3 seed adoption writes ENTRIES before the level resources exist, so the data is
    // shared state from the first paint: subscription-fresh for a fresh seed; STALE-marked
    // with a deferred heal for one older than the adoption bound (a page cache served it
    // stale - the client revalidates once after hydration instead of pinning that age in).
    const SEED_FRESH_MS = 30_000;

    /**
     * How long a prefetched value stays worth serving to the click it was fetched for.
     *
     * Long enough for the navigation a hover predicts, short enough that a prefetch nobody
     * used does not hand month-old data to a click minutes later - the loader family retains
     * for five, which is a lifetime for a screen the user is about to read.
     */
    const PREFETCH_WARM_MS = 30_000;
    const bootMatch = initialState.matched;
    const seedKeys = adopt && bootMatch !== null
        ? bootMatch.matched.map((_route, level) => seed.data[level] !== undefined || seedFailed(level)
            ? levelKeyFor(bootMatch, initialState.search, level) : null)
        : [];
    if (adopt)
    {
        const cache = getDataCache();
        const m0 = initialState.matched;
        if (cache !== null && m0 !== null)
        {
            for (let level = 0; level < seed.data.length; level++)
            {
                // A failed level has no value to share. The cache holds VALUES, so writing
                // one here would hand the failure's absence to every other reader of the key.
                if (seed.data[level] === undefined || seedFailed(level))
                {
                    continue;
                }
                const key = seedKeys[level];
                if (key == null)
                {
                    continue;
                }
                stageTrigger(key, {
                    level,
                    loader: (m0.matched[level] as Route & { loader: NonNullable<Route['loader']> }).loader,
                    params: prefixParams(m0.matched, level, m0.params),
                    query: levelQuery(m0.matched[level] as Route, initialState.search),
                    parentKey: parentKeyFor(m0, initialState.search, level)
                });
                const entry = cache.entryFor(loaderFamily, [key]);
                if (!entry.hasValue)
                {
                    cache.writeEntry(entry, seed.data[level]);
                    // The parent edge exists BEFORE any client run: a seeded chain whose
                    // parent renews must reach its seeded children, so the edge is stamped
                    // conservatively (used: true - the worst case is one refetch that reads the
                    // fresh parent, never a child left deriving from the old one).
                    const parentLevelKey = parentKeyFor(m0, initialState.search, level);
                    cache.linkParent(entry, parentLevelKey === null ? null : entryKeyFor(loaderFamily, [parentLevelKey]),
                        parentLevelKey !== null);
                    if (seed.build !== undefined)
                    {
                        entry.build = seed.build;
                    }
                    if (seed.at !== undefined)
                    {
                        entry.seededAt = seed.at;
                    }
                    const at = seed.static === true ? undefined : seed.at;
                    if (at !== undefined)
                    {
                        entry.writtenAt = at;
                        const age = Date.now() - at;
                        if (age > SEED_FRESH_MS)
                        {
                            // After the synchronous hydration pass: the level resource has
                            // subscribed by then, so the heal refetches exactly once.
                            queueMicrotask(() =>
                            {
                                void cache.revalidateEntry(entry);
                            });
                        }
                    }
                }
            }
        }
    }

    // Only a level whose route has a loader takes a value seed: a handoff that crossed as JSON
    // carries null for a level with no loader, which is no result.
    const atBootLocation = (): boolean =>
    {
        const current = state();
        return current.pathname === initialState.pathname && current.search === initialState.search
            && matchEquals(current.matched, bootMatch);
    };
    const seedStatus: ResourceSeedKey<string>['status'] = () =>
    {
        if (!bootSeedOpen || !atBootLocation())
        {
            return 'discarded';
        }
        return routeState().kind === 'pending' ? 'pending' : 'accepted';
    };

    // One resource per level, keyed by the level's KEY STRING with string equality: a
    // navigation that leaves a level's key unchanged (a leaf param change, an undeclared
    // query change) does not re-run it - the blast-radius fix. Computing the key stages
    // the trigger; the branded fetcher reads it back, so all levels with changed keys
    // still start IN PARALLEL by construction.
    const loaders: Array<Resource<unknown>> = [];
    const presentations: Array<() => Resource<unknown> | undefined> = [];
    for (let level = 0; level < maxDepth; level++)
    {
        const seedKey = seedKeys[level];
        const options = seedKey == null ? undefined : seedFailed(level)
            ? { initialError: seededFailure(level) } : { initialValue: seed?.data[level] };
        const presentation = loaderPresentation(() => levelKeyFor(match(), searchString(), level));
        presentations.push(presentation.read);
        loaders.push(buildResource<unknown, string>(
            () =>
            {
                const m = match();
                const search = searchString();
                const route = m?.matched[level];
                if (m === null || route?.loader === undefined)
                {
                    return null;
                }
                const query = levelQuery(route, search);
                const key = levelKeyFor(m, search, level, query);
                if (key !== null)
                {
                    stageTrigger(key, {
                        level,
                        loader: route.loader,
                        params: prefixParams(m.matched, level, m.params),
                        query,
                        parentKey: parentKeyFor(m, search, level)
                    });
                }
                return key;
            },
            brandedLoaderFetcher,
            options,
            seedKey == null ? undefined : { key: seedKey, status: seedStatus },
            presentation
        ));
    }

    // Lazy chunks: resolution starts the moment a match containing an unresolved
    // lazy route lands (racing the same levels' loaders); arrivals bump a version
    // signal so chainReady/pending re-evaluate.
    const [lazyVersion, setLazyVersion] = createSignal(0);
    createEffect(() =>
    {
        const m = match();
        if (m === null)
        {
            return;
        }
        for (const route of m.matched)
        {
            const chunk = LAZY_CACHE.get(route);
            // A recorded FAILURE retries on the next demand instead of poisoning the route
            // for the process - resolveRouteComponent drops it and re-runs the import.
            if (route.lazy !== undefined && (chunk === undefined || 'error' in chunk))
            {
                void resolveRouteComponent(route).catch(() => undefined).then(() =>
                {
                    setLazyVersion((v) => v + 1);
                });
            }
        }
    });

    // A loader that THREW redirect(...) is a navigation instruction, not an error:
    // perform it (replace by default - the interrupted entry must not survive).
    createEffect(() =>
    {
        for (const resource of loaders)
        {
            const error = resource.error();
            if (isRedirect(error))
            {
                // Judged like a guard redirect: a loader derives its target from data, so an
                // unjudged one is the open-redirect shape. acceptRedirectTarget rather than
                // isExternalUrl, because it also unbrands an author-vetted unsafeUrl - a brand
                // OBJECT typed as a string, which the object branch of targetToFullPath would
                // otherwise read a missing pathname from.
                const accepted = acceptRedirectTarget(error.to);
                if (!accepted.accepted)
                {
                    // A refusal STOPS the scan instead of falling through to the next level's
                    // redirect: the safe outcome is staying put with the loader error visible.
                    console.error(`[azerothjs/router] ${ externalRedirectMessage(accepted.target) }`);
                    return;
                }
                void untrack(() => performNavigate(accepted.to, { replace: error.replace }));
                return;
            }
        }
    });

    /** True when every route in the current chain has a usable component. */
    const chainReady = createMemo<boolean>(() =>
    {
        lazyVersion();
        const m = match();
        if (m === null)
        {
            return true;
        }
        return m.matched.every((route) => route.lazy === undefined || LAZY_CACHE.has(route));
    });

    const pending = createMemo<boolean>(() =>
        routeState().kind === 'pending' || !chainReady() || guarding() || loaders.some((resource) => resource.loading()));

    // MANAGED SCROLLING (browser only; config scroll !== false). Positions are
    // recorded per entry KEY the moment we leave an entry - commitNavigate and the
    // pop path both call recordScroll() BEFORE the URL moves - and applied one
    // microtask after the location lands (the same flush <Routes> swapped in, so
    // the new DOM is in place). A per-navigation `scroll` option overrides.
    // scrollManaged / scrollPositions / navScrollOverride are declared above the guard
    // effect (a boot-time guard redirect reaches them synchronously); recordScroll and the
    // scroll effect below close over those same bindings.
    function recordScroll(): void
    {
        if (scrollManaged)
        {
            // Delete-then-set refreshes recency: a Map iterates in insertion order, so the
            // oldest live key is always the first, and a key the user keeps returning to
            // never ages out.
            scrollPositions.delete(currentKey);
            scrollPositions.set(currentKey, { x: window.scrollX, y: window.scrollY });
            while (scrollPositions.size > SCROLL_MEMORY)
            {
                const oldest = scrollPositions.keys().next().value;
                if (oldest === undefined)
                {
                    break;
                }
                scrollPositions.delete(oldest);
            }
        }
    }
    if (scrollManaged)
    {
        let appliedKey = untrack(location).key;
        createEffect(() =>
        {
            const l = location();
            if (l.key === appliedKey)
            {
                return;
            }
            appliedKey = l.key;
            const override = navScrollOverride;
            navScrollOverride = undefined;
            queueMicrotask(() =>
            {
                if (override === false)
                {
                    return;
                }
                if (override === true)
                {
                    window.scrollTo({ top: 0, left: 0 });
                    return;
                }
                const saved = scrollPositions.get(l.key) ?? null;
                if (config.scrollBehavior !== undefined)
                {
                    const target = config.scrollBehavior({ location: l, saved });
                    if (target !== false)
                    {
                        window.scrollTo({ left: target.x, top: target.y });
                    }
                    return;
                }
                if (l.navigationKind === 'pop' && saved !== null)
                {
                    window.scrollTo({ left: saved.x, top: saved.y });
                    return;
                }
                if (l.hash.length > 1)
                {
                    const anchor = document.getElementById(l.hash.slice(1));
                    if (anchor !== null)
                    {
                        anchor.scrollIntoView();
                        return;
                    }
                }
                window.scrollTo({ top: 0, left: 0 });
            });
        });
    }

    // `blockers` (the router.block() leave-guards set) is declared above the guard effect;
    // performNavigate reads it on a boot-time guard redirect.

    function performNavigate(target: NavigateTarget, options: NavigateOptions, redirectRun?: number): boolean | Promise<boolean>
    {
        if (blockers.size > 0)
        {
            const context = {
                from: untrack(location),
                to: target,
                kind: (options.replace === true ? 'replace' : 'push') as NavigationKind
            };
            const verdicts = [...blockers].map((blocker) => blocker(context));
            if (verdicts.some((verdict) => verdict === false))
            {
                return false;
            }
            const holds = verdicts.filter((verdict): verdict is Promise<boolean> => typeof verdict === 'object');
            if (holds.length > 0)
            {
                // Async blockers HOLD the navigation; it commits only if every one allows.
                return Promise.all(holds).then((resolved) =>
                {
                    if ((redirectRun === undefined || redirectRun === guardRun) && resolved.every((allowed) => allowed))
                    {
                        commitNavigate(target, options);
                        return true;
                    }
                    return false;
                });
            }
        }
        commitNavigate(target, options);
        return true;
    }

    function commitNavigate(target: NavigateTarget, options: NavigateOptions): void
    {
        recordScroll();
        navScrollOverride = options.scroll;

        // resolve() applies the base prefix (internal targets only), so history
        // always holds the real browser URL.
        const fullPath = resolve(target);

        // Every router-written entry is STAMPED: a fresh key, and an index one
        // past the current entry for a push (a replace keeps the index). The
        // user's own state rides beside the stamp.
        const stamped: StampedState = {
            __az: { key: freshKey(), index: options.replace ? currentIndex : currentIndex + 1 },
            state: options.state
        };
        currentIndex = stamped.__az.index;
        currentKey = stamped.__az.key;

        pendingKind = options.replace ? 'replace' : 'push';
        if (options.replace)
        {
            history.replace(fullPath, stamped);
        }
        else
        {
            history.push(fullPath, stamped);
        }
        pendingKind = null;
    }

    return {
        location,
        match,
        state: routeState,
        acceptedSearch: searchString,
        loaderPresentation: () => presentations.map(read => read()),
        canAdoptInitialRoute(): boolean
        {
            if (!atBootLocation() || (seed !== undefined && !adopt))
            {
                return false;
            }
            const verdict = routeState();
            if (initialDenial !== null)
            {
                return verdict.kind === 'blocked' && verdict.status === initialDenial;
            }
            return bootMatch === null
                ? verdict.kind === 'not-found'
                : verdict.kind === 'match' && matchEquals(verdict.match, bootMatch);
        },
        actionResult,
        csrfToken: () => csrfSeed,
        setActionResult(result): void
        {
            setActionResult(() => result);
        },
        loaders,
        revalidate(): Promise<void>
        {
            const cache = getDataCache();
            if (cache === null)
            {
                return Promise.resolve();
            }
            const m = untrack(match);
            const search = untrack(searchString);
            const settlements: Promise<void>[] = [];
            for (let level = 0; level < maxDepth; level++)
            {
                const key = levelKeyFor(m, search, level);
                if (key === null)
                {
                    continue;
                }
                const entry = cache.peek(loaderFamily, [key]);
                if (entry !== undefined)
                {
                    settlements.push(cache.revalidateEntry(entry));
                }
            }
            return Promise.all(settlements).then(() => undefined);
        },
        prefetch(to): Promise<void>
        {
            const full = resolve(to);
            if (isExternalUrl(full))
            {
                return Promise.resolve();
            }
            const { pathname: rawPathname, search: query } = splitFullPath(full);
            const inner = stripBasePrefix(rawPathname, base);
            const m = inner === null ? null : matchPathname(inner);
            if (m === null)
            {
                return Promise.resolve();
            }
            const work: Promise<unknown>[] = [];

            // The chunk and the data race, exactly as they do on a real navigation - the point
            // is to have paid for both before the click, not to serialize them now.
            for (const route of m.matched)
            {
                if (route.lazy !== undefined)
                {
                    work.push(resolveRouteComponent(route).catch(() => undefined));
                }
            }

            const cache = getDataCache();
            if (cache !== null)
            {
                for (let level = 0; level < m.matched.length; level++)
                {
                    const key = levelKeyFor(m, query, level);
                    if (key === null)
                    {
                        continue;
                    }
                    const route = m.matched[level] as Route & { loader: NonNullable<Route['loader']> };
                    // Staged the same way a navigation stages it, so the entry the prefetch
                    // fills is the entry the navigation subscribes to - not a lookalike.
                    stageTrigger(key, {
                        level,
                        loader: route.loader,
                        params: prefixParams(m.matched, level, m.params),
                        query: levelQuery(route, query),
                        parentKey: parentKeyFor(m, query, level)
                    });
                    // Held BEFORE the read, so a value already in the cache is claimed too and
                    // a second prefetch does not fetch merely to re-establish the hold.
                    cache.holdWarm(cache.entryFor(loaderFamily, [key]), Date.now() + PREFETCH_WARM_MS);
                    // readValue serves a fresh entry without fetching and JOINS one in flight,
                    // so repeat prefetches and a prefetch-then-click cost one request.
                    work.push(readValue(cache, loaderFamily, [key]).catch(() => undefined));
                }
            }
            return Promise.all(work).then(() => undefined);
        },
        pending,
        chainReady,
        focusManagement: config.focus !== false,
        block(blocker): () => void
        {
            blockers.add(blocker);
            return (): void =>
            {
                blockers.delete(blocker);
            };
        },
        navigate(to, options = {}): void
        {
            // untrack so navigate can be called from inside an effect without
            // that effect subscribing to whatever signals the user might
            // evaluate while building `to`.
            void untrack(() => performNavigate(to, options));
        },
        replace(to, options = {}): void
        {
            void untrack(() => performNavigate(to, { ...options, replace: true }));
        },
        back(): void
        {
            history.back();
        },
        forward(): void
        {
            history.forward();
        },
        href(to): string
        {
            return resolve(to);
        }
    };
}
