/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * The app-level data cache: one registry per store scope, shared by keyed resources, route
 * loaders and prefetch, and invalidated by `revalidate`.
 *
 * A `cached(name, fetcher)` family names a key space; an entry is one argument set's state.
 * Entries own every fetch: instances subscribe and mirror, so two readers of one key share
 * one request, a revalidation reaches every subscriber through the entry's version signal,
 * and an unwatched entry is never fetched on anyone's behalf.
 *
 * Ownership is the store scope. The client's default scope makes the cache app-wide; a
 * server render or request scope makes it die with its owner. On a server the default scope
 * is process-lifetime, so once any server entry point has run, reads resolving there bypass
 * the cache entirely rather than share entries across requests.
 */

import type { Getter } from './types.ts';
import { createSignal } from './create-signal.ts';
import { routeAsyncError } from './create-effect.ts';
import { createStore } from './create-store.ts';
import { getStoreScope, isDefaultScope } from './store-scope.ts';
import { getRenderMode, isStringMode } from './render-mode.ts';
import { untrack } from './untrack.ts';
import { invokeFetcher } from './invoke-fetcher.ts';
import { isSSRNode } from './ssr.ts';
import { DEV } from './dev.ts';

/** Brands a fetcher wrapped by {@link cached}; createResource dispatches on its presence. */
export const CACHED_FAMILY: unique symbol = Symbol('azeroth.cached');

/** Options for {@link cached}. */
export interface CachedOptions
{
    /**
     * How long, in milliseconds, a retained value satisfies a NEW subscription without a
     * background revalidation. `0` (the default) revalidates on every re-subscription;
     * `Infinity` never does. Entries with live subscribers are fresh regardless.
     */
    fresh?: number;

    /**
     * How long, in milliseconds, an unsubscribed entry is retained before eviction. This
     * is also the staleness bound for entries a DEV hot-swap cannot reach: scope-owned
     * caches (requests, renders) are not walked on re-registration, so their unheld
     * entries serve the old code until this window expires - a large retain stretches
     * that accordingly.
     */
    retain?: number;
}

/** The per-family record every entry of one key space shares. */
export interface FamilyRecord
{
    name: string;
    fetcher: (...args: unknown[]) => Promise<unknown>;
    fresh: number;
    retain: number;
}

/** A fetcher wrapped by {@link cached}: callable as a plain fetcher, targetable by revalidate. */
export interface CachedFetcher<A extends unknown[], T>
{
    (...args: [...A, AbortSignal?]): Promise<T>;
    readonly [CACHED_FAMILY]: FamilyRecord;
}

/**
 * A `cached` fetcher of ANY arity. `(...args: never)` is the parameter list every function
 * satisfies under strict variance, so a family taking an id and a family taking nothing are both
 * admissible where only the brand matters (an invalidation list, a whole-family revalidate).
 */
export interface AnyCachedFetcher
{
    (...args: never): Promise<unknown>;
    readonly [CACHED_FAMILY]: FamilyRecord;
}

/**
 * A fetcher may declare its trailing AbortSignal or ignore it; the family's argument list
 * is the parameters WITHOUT that signal either way.
 */
type DropTrailingSignal<P extends unknown[]> = P extends [...infer Rest, AbortSignal] ? Rest : P;

const DEFAULT_RETAIN_MS = 5 * 60 * 1000;

/**
 * One optimistic guess over an entry's value.
 *
 * A guess belongs on the ENTRY rather than beside one resource, because every reader of the
 * family is showing the same number: a cart badge in the header and the cart page itself must
 * move together, and a guess held in one component's scope moves only that component.
 *
 * Layers are a STACK, applied oldest-first on read. Two mutations in flight are two layers, so
 * neither has to know about the other, and a failure removes exactly its own - the projection
 * is recomputed from the base on every read, so nothing needs repairing. A confirmed guess
 * folds into the base at the bottom of the stack, or retires once a fetch begun after its
 * landing settles, since that answer already holds it.
 */
export interface OptimisticLayer
{
    id: number;

    /** Pure: receives the value below it in the stack and returns the guessed one. */
    project: (value: unknown) => unknown;

    /** A development diagnostic has already reported this layer's projection failure. */
    warned?: true;

    /** True once its mutation succeeded; a settled layer folds into the base at the bottom. */
    settled: boolean;

    /** The seq at which its run's write landed; 0 until it lands. */
    landedSeq: number;
}

/** One key's state. Fetches belong to the entry, never to a subscriber. */
export interface CacheEntry
{
    key: string;
    value: unknown;
    hasValue: boolean;
    hasError: boolean;
    error: unknown;
    version: Getter<number>;
    bumpVersion: () => void;
    bumpScheduled: boolean;
    generation: number;
    markSeq: number;

    /** The seq at which a fetch or a written value last set {@link value}; a fold leaves it. */
    baseSeq: number;
    inflight: { controller: AbortController; generation: number; startedSeq: number } | null;

    /**
     * Waiters for a settle whose startedSeq >= minSeq. All resolve without one at a written value,
     * an abort with no audience, a follow-up owed to no subscriber, eviction, reset and teardown.
     */
    settleWaiters: { minSeq: number; resolve: () => void; valueRead?: boolean }[];
    stale: boolean;
    writtenAt: number;
    subscribers: number;
    waiters: number;
    retainTimer: ReturnType<typeof setTimeout> | null;
    zeroCheckScheduled: boolean;
    args: unknown[];

    /** Optimistic guesses over {@link value}, oldest first. Empty for all but a mutating entry. */
    layers: OptimisticLayer[];

    /** The entry this one's last run was handed as its parent. Written by {@link DataCache.linkParent} only. */
    readonly parentKey: string | null;

    /** Whether that run awaited the parent, so its value derives from it. Same single writer. */
    readonly usedParent: boolean;
    family: FamilyRecord;

    /** The producing deployment's build id, recorded at seed adoption for deploy-aware use. */
    build?: string;

    /** The seed's produce time, when adopted from a handoff. */
    seededAt?: number;

    /**
     * Until when a PREFETCHED value may be served to its first subscriber without refetching.
     *
     * A zero-subscriber entry is normally refetched the moment something subscribes, which is
     * right when nobody asked for its value - but a prefetch is somebody asking, just early.
     * Without this hold every prefetch would be thrown away by the very navigation it was meant
     * to make instant, and would look like it worked.
     *
     * Consumed by that first subscriber, so a hold can serve once and never twice.
     */
    warmUntil?: number;
}

/** Distinguishes every optimistic layer this process creates. */
let layerSerial = 0;

const refusedProjection = Symbol('refused projection');

/** Only the application projector is fallible. A fetched undefined is a valid value. */
function tryProject(entry: CacheEntry, layer: OptimisticLayer, value: unknown): unknown
{
    try
    {
        return layer.project(value);
    }
    catch (error)
    {
        if (DEV && !layer.warned)
        {
            layer.warned = true;
            queueMicrotask(() => console.warn(`[azeroth] Optimistic projection for '${ entry.family.name }' could not use its input.`, error));
        }
        return refusedProjection;
    }
}

/**
 * The value a reader sees: the entry's own value with every optimistic guess applied, oldest
 * first. Computed on READ rather than stored, so removing a failed guess needs no repair - the
 * remaining layers simply project the base again.
 */
export function projectedValue(entry: CacheEntry): unknown
{
    if (!entry.hasValue)
    {
        return undefined;
    }
    let value = entry.value;
    for (const layer of entry.layers)
    {
        const projected = tryProject(entry, layer, value);
        if (projected !== refusedProjection)
        {
            value = projected;
        }
    }
    return value;
}

let serverLatched = false;
let serverRuntime = false;

/** Scopes whose host already tore down; membership dies with the scope object. */
const releasedScopes = new WeakSet<object>();

let disabledServerWarned = false;
let disabledBrowserWarned = false;
let buildContext = false;

/**
 * DEV-only: family name -> shared record, WEAKLY, so an HMR re-registration swaps in
 * place without the map itself retaining anything: a module-held family stays alive
 * through its fetcher (which carries the record), while a DYNAMIC name (a per-tenant or
 * per-request `cached()`) whose fetcher and entries died becomes collectible instead of
 * pinning its closure forever - the map was the one add-only holder. The reaper prunes
 * the dead name, re-checking liveness first: the name may have been re-registered with a
 * fresh record between collection and callback.
 */
const devFamilies: Map<string, WeakRef<FamilyRecord>> | null = DEV ? new Map() : null;
const devFamilyReaper: FinalizationRegistry<string> | null = DEV
    ? new FinalizationRegistry((name) =>
    {
        if (devFamilies?.get(name)?.deref() === undefined)
        {
            devFamilies?.delete(name);
        }
    })
    : null;

/** DEV-only: live client caches, reachable for HMR-driven family invalidation. */
const devClientCaches: Set<DataCache> | null = DEV ? new Set() : null;

/**
 * Keys whose fetcher is in its SYNCHRONOUS invocation window. A revalidate targeting a
 * key from inside its own fetcher must be a no-op in EVERY mode - awaiting deadlocks and
 * even marking loops (the follow-up re-marks itself) - so the tracking is unconditional;
 * only the diagnostic is DEV-gated.
 */
const executingKeys = new Set<string>();

/**
 * Serializes a key part deterministically: object keys sorted, array order significant.
 *
 * A cache key must be INJECTIVE, so a value this cannot distinguish is refused rather than
 * approximated - in production as well as development. Degrading to `String(value)` returned the
 * constant "[object Object]" for every class instance, collapsing distinct callers onto one entry
 * and serving them each other's data, and it did so only in production where nothing is watching.
 */
export function stableSerialize(value: unknown): string
{
    const kind = typeof value;
    if (value === null || kind === 'number' || kind === 'boolean' || kind === 'string')
    {
        return JSON.stringify(value);
    }
    if (value === undefined)
    {
        return 'undefined';
    }
    if (typeof value === 'bigint')
    {
        // Distinct bigints stringify distinctly, so this is a faithful key. Tagged so 1n and
        // "1" cannot share an entry.
        return `${ String(value) }n`;
    }
    if (Array.isArray(value))
    {
        return `[${ value.map(stableSerialize).join(',') }]`;
    }
    if (kind === 'object')
    {
        // JSON's own contract first: a Date, a URL, or any class carrying toJSON keys on
        // its serialized form - the walker must never be LESS faithful than JSON.stringify.
        const withToJson = value as { toJSON?: () => unknown };
        if (typeof withToJson.toJSON === 'function')
        {
            // A node ssr() made keys apart from data with the same html, which renders as text.
            if (isSSRNode(value))
            {
                return `ssr:${ JSON.stringify(value.html) }`;
            }
            return stableSerialize(withToJson.toJSON());
        }
        // A Map, Set, or class instance without toJSON has no enumerable identity: walking
        // its own keys would collapse distinct values into ONE entry and serve wrong data.
        const proto: unknown = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null)
        {
            const name = (proto as { constructor?: { name?: string } } | null)?.constructor?.name ?? 'unknown';
            throw new TypeError(`[azeroth] cached key parts must be plain data or carry toJSON; received an instance of ${ name }.`);
        }
        const record = value as Record<string, unknown>;
        const keys = Object.keys(record).sort();
        return `{${ keys.map(k => `${ JSON.stringify(k) }:${ stableSerialize(record[k]) }`).join(',') }}`;
    }
    throw new TypeError(`[azeroth] cached key parts must be JSON-serializable, received ${ kind }.`);
}

/** The entry key for a family and argument list. */
export function entryKeyFor(family: FamilyRecord, args: unknown[]): string
{
    return `${ family.name }|${ stableSerialize(args) }`;
}

/**
 * The scope-owned registry. All fetch starts live here; subscribers only read, mirror and
 * hold refcounts.
 */
export class DataCache
{
    readonly #entries = new Map<string, CacheEntry>();

    /**
     * The entries whose last run awaited a parent, by the PARENT's key. A settle visits only its
     * own children through this: walking every entry instead made each settle cost the size of the
     * cache, so filling a long-lived scope took quadratic time.
     */
    readonly #childrenOf = new Map<string, Set<CacheEntry>>();

    /** Monotonic; orders marks, fetches and writes without a clock. */
    #seq = 0;

    /** Set once by {@link release}; a released cache never holds or arms anything again. */
    #released = false;

    constructor()
    {
        // Only the APP-SCOPE cache joins the HMR registry: its lifetime is the app's, and
        // the invalidation walk is its sole consumer. A scope-owned cache (request, render,
        // future unit scopes) is owned by its host and torn down with its scope - admitting
        // it here pinned one cache per request forever on any server that never latched.
        if (DEV && isDefaultScope(getStoreScope()))
        {
            devClientCaches?.add(this);
        }
    }

    /** True once {@link release} ran: the cache holds nothing and admits nothing. */
    public get released(): boolean
    {
        return this.#released;
    }

    public nextSeq(): number
    {
        this.#seq += 1;
        return this.#seq;
    }

    public entryFor(family: FamilyRecord, args: unknown[]): CacheEntry
    {
        const key = entryKeyFor(family, args);
        if (DEV && key.length > 2048)
        {
            console.warn(`[azeroth] cached key for '${ family.name }' is ${ key.length } chars; `
                + 'adversarial or unbounded inputs in key parts grow the cache without bound.');
        }
        let entry = this.#entries.get(key);
        if (entry === undefined)
        {
            const [version, setVersion] = createSignal(0, { name: 'cache-version' });
            const created: CacheEntry = {
                key,
                value: undefined,
                hasValue: false,
                hasError: false,
                error: undefined,
                version,
                bumpVersion: () => setVersion(v => v + 1),
                bumpScheduled: false,
                generation: 0,
                markSeq: 0,
                baseSeq: 0,
                inflight: null,
                settleWaiters: [],
                stale: false,
                writtenAt: 0,
                subscribers: 0,
                waiters: 0,
                retainTimer: null,
                zeroCheckScheduled: false,
                args,
                layers: [],
                parentKey: null,
                usedParent: false,
                family
            };
            entry = created;
            this.#entries.set(key, entry);
            // A zero-subscriber creation (prefetch warm, seed write) starts its retention
            // clock immediately; a subscriber arriving cancels it.
            this.#scheduleRetention(entry);
        }
        else
        {
            entry.args = args;
        }
        return entry;
    }

    public peek(family: FamilyRecord, args: unknown[]): CacheEntry | undefined
    {
        return this.#entries.get(entryKeyFor(family, args));
    }

    /**
     * Records which entry a run was handed as its parent, and whether it awaited it. The only
     * writer of both fields, so the index parent renewal reads cannot drift from them.
     */
    public linkParent(child: CacheEntry, parentKey: string | null, used: boolean): void
    {
        this.#unlinkParent(child);
        const link = child as { parentKey: string | null; usedParent: boolean };
        link.parentKey = parentKey;
        link.usedParent = used;
        // An evicted entry renews nothing, and indexing it would keep it alive.
        if (parentKey === null || !used || this.#entries.get(child.key) !== child)
        {
            return;
        }
        let siblings = this.#childrenOf.get(parentKey);
        if (siblings === undefined)
        {
            siblings = new Set();
            this.#childrenOf.set(parentKey, siblings);
        }
        siblings.add(child);
    }

    #unlinkParent(child: CacheEntry): void
    {
        if (child.parentKey === null)
        {
            return;
        }
        const siblings = this.#childrenOf.get(child.parentKey);
        if (siblings?.delete(child) === true && siblings.size === 0)
        {
            this.#childrenOf.delete(child.parentKey);
        }
    }

    public entriesOf(family: FamilyRecord): CacheEntry[]
    {
        const prefix = `${ family.name }|`;
        const matches: CacheEntry[] = [];
        for (const entry of this.#entries.values())
        {
            if (entry.key.startsWith(prefix))
            {
                matches.push(entry);
            }
        }
        return matches;
    }

    public allEntries(): CacheEntry[]
    {
        return [...this.#entries.values()];
    }

    public subscribe(entry: CacheEntry): void
    {
        entry.subscribers += 1;
        if (entry.retainTimer !== null)
        {
            clearTimeout(entry.retainTimer);
            entry.retainTimer = null;
        }
    }

    public unsubscribe(entry: CacheEntry): void
    {
        entry.subscribers -= 1;
        this.#deferZeroCheck(entry);
    }

    public holdWaiter(entry: CacheEntry): void
    {
        entry.waiters += 1;
    }

    public releaseWaiter(entry: CacheEntry): void
    {
        entry.waiters -= 1;
        this.#deferZeroCheck(entry);
    }

    /**
     * The zero-audience consequences (abort, retention) run a microtask late, so an effect
     * re-run that releases and immediately re-acquires the same entry never kills its own
     * fetch through the transient zero.
     */
    #deferZeroCheck(entry: CacheEntry): void
    {
        if (entry.zeroCheckScheduled)
        {
            return;
        }
        entry.zeroCheckScheduled = true;
        queueMicrotask(() =>
        {
            entry.zeroCheckScheduled = false;
            if (this.#hasAudience(entry))
            {
                return;
            }
            if (entry.inflight !== null)
            {
                entry.inflight.controller.abort();
                entry.inflight = null;
                this.#resolveWaitersUpTo(entry, Infinity);
            }
            this.#scheduleRetention(entry);
        });
    }

    #scheduleRetention(entry: CacheEntry): void
    {
        // The #released term is load-bearing, not defensive: release() resolves waiters,
        // whose readValue continuations run as microtasks AFTER release returns and reach
        // this method through the zero-check - without the gate, a fresh retain timer would
        // re-arm on the released cache, pinning it for the retain window. Timers otherwise
        // arm for EVERY cache: an entry nobody holds dies after its retain window wherever
        // it lives, which is what makes a long-lived server scope bounded.
        if (this.#released || entry.retainTimer !== null || entry.subscribers > 0)
        {
            return;
        }
        entry.retainTimer = setTimeout(() =>
        {
            entry.retainTimer = null;
            if (!this.#hasAudience(entry))
            {
                this.#entries.delete(entry.key);
                this.#unlinkParent(entry);
                this.#resolveWaitersUpTo(entry, Infinity);
            }
        }, entry.family.retain);
        // A dangling timer must never hold a Node test process open.
        (entry.retainTimer as { unref?: () => void }).unref?.();
    }

    /**
     * The read machine, first matching rule wins: in-flight > error > stale > no-value >
     * value. Every fetch decision funnels through ensureFetch, so a re-entrant read can only
     * ever join.
     */
    public read(entry: CacheEntry, flags: { subscribing?: boolean; fromZero?: boolean; mandate?: boolean } = {}): void
    {
        if (entry.inflight !== null)
        {
            return;
        }
        if (entry.hasError)
        {
            if (flags.subscribing === true || flags.mandate === true)
            {
                this.ensureFetch(entry);
            }
            return;
        }
        if (entry.stale)
        {
            if (entry.subscribers > 0)
            {
                this.ensureFetch(entry);
            }
            return;
        }
        if (!entry.hasValue)
        {
            this.ensureFetch(entry);
            return;
        }
        if (flags.subscribing === true && flags.fromZero === true)
        {
            const warm = entry.warmUntil !== undefined && Date.now() < entry.warmUntil;
            delete entry.warmUntil;
            const age = Date.now() - entry.writtenAt;
            if (!warm && !(age < entry.family.fresh))
            {
                this.ensureFetch(entry);
            }
        }
    }

    /**
     * Holds a prefetched value for its first subscriber, so the navigation a prefetch predicted
     * reads it instead of fetching it again. `until` bounds how long that claim is worth
     * anything: past it the entry is an ordinary unheld value and the usual rule applies.
     */
    public holdWarm(entry: CacheEntry, until: number): void
    {
        entry.warmUntil = until;
    }

    public ensureFetch(entry: CacheEntry): void
    {
        if (entry.inflight !== null)
        {
            return;
        }
        this.#startFetch(entry);
    }

    /** A late private failure seed replaces only this subscriber's original cold fetch. */
    public cancelSoleSeedRead(entry: CacheEntry, flight: NonNullable<CacheEntry['inflight']>): void
    {
        if (entry.inflight === flight && entry.subscribers === 1 && entry.waiters === 0 && entry.settleWaiters.length === 0)
        {
            flight.controller.abort();
            entry.inflight = null;
        }
    }

    /** Bypasses freshness: aborts any in-flight fetch and starts over. */
    public restart(entry: CacheEntry): void
    {
        if (entry.inflight !== null)
        {
            entry.inflight.controller.abort();
            entry.inflight = null;
        }
        this.#startFetch(entry);
    }

    public force(entry: CacheEntry): Promise<void>
    {
        this.restart(entry);
        return new Promise(resolve => this.observeFetch(entry, resolve));
    }

    /** Join the current generation. An instance changing keys withdraws its own listener. */
    public observeFetch(entry: CacheEntry, resolve: () => void): (() => void) | undefined
    {
        if (entry.inflight === null)
        {
            resolve();
            return undefined;
        }
        const waiter = { minSeq: entry.inflight.startedSeq, resolve };
        entry.settleWaiters.push(waiter);
        return () =>
        {
            const index = entry.settleWaiters.indexOf(waiter);
            if (index !== -1)
            {
                entry.settleWaiters.splice(index, 1);
            }
        };
    }

    /**
     * Resolves at the first settle whose startedSeq >= minSeq, or earlier when the entry's waiters
     * all resolve without one (see {@link CacheEntry.settleWaiters}).
     */
    public settlementFor(entry: CacheEntry, minSeq: number, reader?: { signal: AbortSignal | undefined; release: () => void }): Promise<void>
    {
        if (entry.inflight === null && entry.markSeq < minSeq)
        {
            return Promise.resolve();
        }
        if (reader?.signal === undefined)
        {
            return new Promise(resolve => entry.settleWaiters.push({ minSeq, valueRead: reader !== undefined, resolve }));
        }
        const { signal, release } = reader;
        return new Promise((resolve, reject) =>
        {
            const waiter = {
                minSeq,
                valueRead: true,
                resolve(): void
                {
                    signal.removeEventListener('abort', abort);
                    resolve();
                }
            };
            const abort = (): void =>
            {
                entry.settleWaiters = entry.settleWaiters.filter(candidate => candidate !== waiter);
                release();
                // Reproduce the caller's cancellation reason verbatim.
                reject(signal.reason);
            };
            entry.settleWaiters.push(waiter);
            if (signal.aborted)
            {
                abort();
            }
            else
            {
                signal.addEventListener('abort', abort, { once: true });
            }
        });
    }

    #takeWaitersUpTo(entry: CacheEntry, settledSeq: number): CacheEntry['settleWaiters']
    {
        if (entry.settleWaiters.length === 0)
        {
            return [];
        }
        const remaining: CacheEntry['settleWaiters'] = [];
        const ready: CacheEntry['settleWaiters'] = [];
        for (const waiter of entry.settleWaiters)
        {
            if (settledSeq >= waiter.minSeq)
            {
                ready.push(waiter);
            }
            else
            {
                remaining.push(waiter);
            }
        }
        entry.settleWaiters = remaining;
        return ready;
    }

    #resolveWaitersUpTo(entry: CacheEntry, settledSeq: number): void
    {
        for (const waiter of this.#takeWaitersUpTo(entry, settledSeq))
        {
            waiter.resolve();
        }
    }

    #startFetch(entry: CacheEntry): void
    {
        entry.generation += 1;
        const generation = entry.generation;
        const controller = new AbortController();
        const startedSeq = this.nextSeq();
        entry.inflight = { controller, generation, startedSeq };
        this.#scheduleBump(entry);

        let pending: Promise<unknown>;
        executingKeys.add(entry.key);
        try
        {
            const fetcher = entry.family.fetcher;
            pending = Promise.resolve(invokeFetcher(fetcher, entry.family.name, () => fetcher(...entry.args, controller.signal)));
        }
        catch (thrown)
        {
            // The fetcher's thrown value propagates verbatim.
            pending = Promise.reject(thrown);
        }
        finally
        {
            executingKeys.delete(entry.key);
        }

        pending.then(
            (result) =>
            {
                this.#settle(entry, generation, startedSeq, { value: result });
            },
            (failure: unknown) =>
            {
                this.#settle(entry, generation, startedSeq, { error: failure });
            }
        );
    }

    #settle(entry: CacheEntry, generation: number, startedSeq: number, outcome: { value?: unknown; error?: unknown }): void
    {
        // A superseded fetch writes nothing; its waiters are the surviving fetch's problem.
        if (entry.generation !== generation || entry.inflight === null || entry.inflight.generation !== generation)
        {
            return;
        }
        entry.inflight = null;
        if ('value' in outcome)
        {
            entry.value = outcome.value;
            entry.baseSeq = this.nextSeq();
            entry.hasValue = true;
            entry.hasError = false;
            entry.error = undefined;
            entry.writtenAt = Date.now();
            if (startedSeq >= entry.markSeq)
            {
                entry.stale = false;
            }
            // A settled guess still waiting to fold is already in an answer fetched after its
            // write landed; projecting it over that answer would count it twice.
            if (entry.layers.length > 0)
            {
                entry.layers = entry.layers.filter((layer) => !(layer.settled && layer.landedSeq < startedSeq));
            }
        }
        else
        {
            entry.hasError = true;
            entry.error = outcome.error;
        }
        // An observer notified below may force another fetch or move its resource to a
        // different key. Reserve the callers covered by THIS result before publishing it.
        const ready = this.#takeWaitersUpTo(entry, startedSeq);
        try
        {
            entry.bumpVersion();
        }
        catch (error)
        {
            // This async settle has no user call stack. Surface an escaped observer error
            // after completing the cache transition, even if the application's handler throws.
            queueMicrotask(() => routeAsyncError(error, null, entry.family.name));
        }
        finally
        {
            for (const waiter of ready)
            {
                waiter.resolve();
            }
            this.#finishSettlement(entry, startedSeq, 'value' in outcome);
        }
    }

    #finishSettlement(entry: CacheEntry, startedSeq: number, succeeded: boolean): void
    {
        // The post-mark follow-up: a settle that predates the last mark owes the mark one
        // fetch for a subscriber or a direct reader that arrived after the mark. An earlier
        // read settles here. A mark-only revalidation cannot start a fetch on its own.
        if (startedSeq < entry.markSeq)
        {
            if (entry.subscribers > 0 || entry.settleWaiters.some(waiter => waiter.valueRead))
            {
                this.ensureFetch(entry);
            }
            else
            {
                this.#resolveWaitersUpTo(entry, Infinity);
            }
        }

        // Parent renewal propagates to the children that AWAITED it: subscribed children
        // refetch (an in-flight child just joins), unsubscribed ones go stale for their
        // next reader. Trees have no cycles, so the chain terminates.
        if (succeeded)
        {
            // A copy, because a refetch started here records the child's link again, which would
            // put it back at the end of the set being walked. Checked again on each visit: an
            // earlier sibling's refetch can have changed the link since.
            for (const child of [...this.#childrenOf.get(entry.key) ?? []])
            {
                if (child.parentKey === entry.key && child.usedParent)
                {
                    if (child.subscribers > 0)
                    {
                        this.ensureFetch(child);
                    }
                    else
                    {
                        child.stale = true;
                    }
                }
            }
        }
    }

    /**
     * Fetch-start bumps are deferred a microtask so the reading effect that started the
     * fetch never writes the signal it tracks within its own frame; settles bump
     * synchronously from promise reactions.
     */
    #scheduleBump(entry: CacheEntry): void
    {
        if (entry.bumpScheduled)
        {
            return;
        }
        entry.bumpScheduled = true;
        queueMicrotask(() =>
        {
            entry.bumpScheduled = false;
            entry.bumpVersion();
        });
    }

    /**
     * Marks an entry stale and, while it has subscribers, refetches: a fetch already in flight
     * began before the call, so it is kept and the follow-up starts at its settle, and the returned
     * promise resolves when a fetch begun after the call settles. With no subscriber the call marks
     * and resolves at the mark - nothing was watching, so nothing was triggered to await. A call
     * made synchronously from inside the entry's own fetcher, before its first await, is a no-op.
     *
     * `since` is passed only by a mutation's own revalidation: the seq at which its write landed.
     * A fetch in flight begun after it already carries the write, so the call joins that fetch
     * instead of owing a follow-up, and with no subscriber marks the entry for the next reader.
     */
    public revalidateEntry(entry: CacheEntry, since?: number): Promise<void>
    {
        // Self-targeting from inside the key's own executing fetcher: a NO-OP in every
        // mode. Awaiting the follow-up would deadlock (it cannot start until this settle),
        // and even marking would loop - the follow-up's own body would re-mark itself
        // forever. The running fetch already delivers this entry's freshest data.
        if (executingKeys.has(entry.key))
        {
            if (DEV)
            {
                console.warn(`[azeroth] revalidate targeted '${ entry.key }' from inside its own fetcher; `
                    + 'ignored - the running fetch is already producing this entry\'s freshest data. '
                    + 'Revalidate a DIFFERENT family, or after the fetch settles.');
            }
            return Promise.resolve();
        }
        if (since !== undefined && entry.inflight !== null && entry.inflight.startedSeq > since)
        {
            if (entry.subscribers === 0)
            {
                // Marked all the same: if the zero check aborts the joined fetch, the next reader
                // still refetches, and if it settles, its settle satisfies the mark.
                entry.markSeq = Math.max(entry.markSeq, since + 1);
                entry.stale = true;
                return Promise.resolve();
            }
            const joined = this.settlementFor(entry, entry.inflight.startedSeq);
            this.holdWaiter(entry);
            return joined.finally(() =>
            {
                this.releaseWaiter(entry);
            });
        }
        // A fetch in flight here began before the call and may predate what the caller revalidates
        // for: the mark makes its settle owe the follow-up, and the call awaits that.
        entry.markSeq = this.nextSeq();
        entry.stale = true;
        entry.bumpVersion();
        if (entry.subscribers === 0)
        {
            return Promise.resolve();
        }
        const settlement = this.settlementFor(entry, entry.markSeq);
        if (entry.inflight === null)
        {
            this.read(entry, { mandate: true });
        }
        this.holdWaiter(entry);
        return settlement.finally(() =>
        {
            this.releaseWaiter(entry);
        });
    }

    /**
     * Pushes an optimistic guess onto an entry and notifies every reader of the family.
     * Returns the layer's id, which is how its author later settles or drops exactly its own.
     */
    public patchEntry(entry: CacheEntry, project: (value: unknown) => unknown): number
    {
        const id = ++layerSerial;
        entry.layers.push({ id, project, settled: false, landedSeq: 0 });
        entry.bumpVersion();
        return id;
    }

    /**
     * Marks a guess CONFIRMED at its run's landing and folds it into the entry's value, so a
     * later refetch failure cannot revert what the server already accepted.
     *
     * A fetch in flight that began before the landing may answer with data older than the write,
     * so it is superseded first, the way force() replaces one: while the entry has an audience a
     * fresh fetch starts and its waiters carry over, and with none they resolve. A base that
     * settled after the write was sent may already hold it, so the entry is marked and, with a
     * subscriber, fetched again.
     *
     * Folding runs from the BOTTOM of the stack and stops at the first unsettled layer. A layer
     * projects the value below it, so promoting one out of order would apply its predecessor
     * twice; a settled layer held back that way retires instead once a fetch begun after its
     * landing settles. The fold and the removal are one SYNCHRONOUS step, and a reader only
     * re-reads on the version effect, so nobody can observe the promoted value with its own
     * guess still on top - which is the double count an application sequencing this by hand has
     * to avoid.
     */
    public settleLayer(entry: CacheEntry, id: number, sent: number, landed: number): void
    {
        const layer = entry.layers.find((candidate) => candidate.id === id);
        if (layer === undefined)
        {
            return;
        }
        layer.settled = true;
        layer.landedSeq = landed;
        // A cold entry needs authoritative data. A base received while the write was on the
        // wire may already include it. Both need a fetch that began after the landing.
        const suspect = !entry.hasValue || entry.baseSeq > sent;
        if (suspect)
        {
            entry.markSeq = Math.max(entry.markSeq, landed + 1);
            entry.stale = true;
        }
        this.#supersede(entry, landed);
        this.#fold(entry);
        if (suspect && entry.subscribers > 0)
        {
            this.ensureFetch(entry);
        }
        entry.bumpVersion();
    }

    /** Folds the settled layers at the bottom of the stack into the entry's value. */
    #fold(entry: CacheEntry): void
    {
        if (!entry.hasValue)
        {
            return;
        }
        let folded = false;
        while (entry.layers[0]?.settled === true)
        {
            const bottom = entry.layers.shift() as OptimisticLayer;
            const projected = tryProject(entry, bottom, entry.value);
            if (projected === refusedProjection)
            {
                // Preserve successful earlier folds but leave their original freshness window.
                entry.markSeq = Math.max(entry.markSeq, bottom.landedSeq + 1);
                entry.stale = true;
                if (entry.subscribers > 0)
                {
                    this.ensureFetch(entry);
                }
                return;
            }
            entry.value = projected;
            folded = true;
        }
        // Only a fold that completes restarts the freshness window.
        if (folded)
        {
            entry.writtenAt = Date.now();
        }
    }

    /**
     * Discards a fetch begun before `seq`, whose answer may predate the write, as force() does:
     * with an audience a fresh fetch starts and the waiters carry over; with none they resolve.
     */
    #supersede(entry: CacheEntry, seq: number): void
    {
        const superseded = entry.inflight;
        if (superseded === null || superseded.startedSeq >= seq)
        {
            return;
        }
        superseded.controller.abort();
        entry.inflight = null;
        entry.generation += 1;
        if (this.#hasAudience(entry))
        {
            this.#startFetch(entry);
        }
        else
        {
            this.#resolveWaitersUpTo(entry, Infinity);
        }
    }

    /** A subscriber or a held waiter: a one-shot reader is its own audience. */
    #hasAudience(entry: CacheEntry): boolean
    {
        return entry.subscribers > 0 || entry.waiters > 0;
    }

    /**
     * Drops a refused guess and folds the confirmed ones it held back; one that cannot read the
     * value is dropped and the entry marked, and the rest, or all with no value, wait for a fetch.
     */
    public dropLayer(entry: CacheEntry, id: number): void
    {
        const index = entry.layers.findIndex((candidate) => candidate.id === id);
        if (index === -1)
        {
            return;
        }
        entry.layers.splice(index, 1);
        this.#fold(entry);
        entry.bumpVersion();
    }

    /** The mutation seam: writes a settled value as if fetched, notifying subscribers. */
    public writeEntry(entry: CacheEntry, value: unknown): void
    {
        // A first seed can predate a cold write. Its fetch and mark-bound readers still need
        // a post-landing answer. Every other write supersedes the fetch normally.
        const reconcile = !entry.hasValue && entry.layers.some(layer => layer.settled);
        // A write is newer than anything in flight: the superseded fetch must not
        // overwrite it at settle (stale results never overwrite newer state, for writes
        // exactly as for fetches), and its waiters resolve HERE - the superseded settle
        // exits at the generation guard without touching them, and a stranded waiter
        // would both hang its reader and block eviction forever.
        if (!reconcile && entry.inflight !== null)
        {
            entry.inflight.controller.abort();
            entry.inflight = null;
            this.#resolveWaitersUpTo(entry, Infinity);
        }
        if (!reconcile)
        {
            entry.generation += 1;
        }
        entry.value = value;
        entry.baseSeq = this.nextSeq();
        entry.hasValue = true;
        entry.hasError = false;
        entry.error = undefined;
        entry.writtenAt = Date.now();
        entry.stale = reconcile;
        if (reconcile && this.#hasAudience(entry))
        {
            this.ensureFetch(entry);
        }
        entry.bumpVersion();
    }

    public abortAll(): void
    {
        for (const entry of this.#entries.values())
        {
            if (entry.inflight !== null)
            {
                entry.inflight.controller.abort();
                entry.inflight = null;
            }
            this.#resolveWaitersUpTo(entry, Infinity);
        }
    }

    /**
     * The scope-owned teardown: latch first, so nothing re-arms or re-admits from the
     * waiter continuations this very call resolves; then abort, resolve, and drop
     * everything. Waiters resolve BEFORE the map clears - the same order reset() uses -
     * so a detached reader still observes today's settle semantics. Idempotent by the
     * latch. After release, getDataCache answers null for this cache's scope and reads
     * degrade to the cache-disabled path: direct fetch, no entry, no single-flight.
     */
    public release(): void
    {
        if (this.#released)
        {
            return;
        }
        this.#released = true;
        for (const entry of this.#entries.values())
        {
            if (entry.retainTimer !== null)
            {
                clearTimeout(entry.retainTimer);
                entry.retainTimer = null;
            }
            if (entry.inflight !== null)
            {
                entry.inflight.controller.abort();
                entry.inflight = null;
            }
            this.#resolveWaitersUpTo(entry, Infinity);
        }
        this.#entries.clear();
        this.#childrenOf.clear();
    }

    public reset(): void
    {
        for (const entry of this.#entries.values())
        {
            if (entry.retainTimer !== null)
            {
                clearTimeout(entry.retainTimer);
                entry.retainTimer = null;
            }
            if (entry.inflight !== null)
            {
                entry.inflight.controller.abort();
                entry.inflight = null;
            }
            this.#resolveWaitersUpTo(entry, Infinity);
        }
        this.#entries.clear();
        this.#childrenOf.clear();
    }
}

const useDataCache = createStore(() => new DataCache(), { name: 'azeroth.data-cache' });

/** Materialized caches by scope, so a request's teardown can abort its outstanding fetches. */
const scopeCaches = new WeakMap<object, DataCache>();

/**
 * Aborts every outstanding entry-fetch of `scope`'s cache, if one ever materialized. The
 * request-end backstop: settle closures must not outlive the request that started them.
 *
 * @internal
 */
export function abortDataCacheFetches(scope: object): void
{
    scopeCaches.get(scope)?.abortAll();
}

/**
 * Releases `scope`'s cache, if one ever materialized: the scope-owning host's teardown
 * call. Runs as the LAST act of teardown - after user cleanups, which may still read the
 * settled entries - and is idempotent, so racing settle paths are harmless.
 *
 * @internal
 */
export function releaseDataCache(scope: object): void
{
    // The scope latches as released even when no cache ever materialized: a straggler
    // whose FIRST read arrives after teardown must not create a live cache that nothing
    // will ever release and whose fetches escape the teardown abort.
    releasedScopes.add(scope);
    scopeCaches.get(scope)?.release();
}

/**
 * The active scope's registry, or `null` when caching is disabled here: a server process
 * resolving to the default scope, where entries would outlive their request and be served
 * across identities. The server is known by positive evidence - a render latched, or an
 * `@azerothjs/http` entry point marked the runtime - never guessed from the environment.
 *
 * @internal
 */
export function getDataCache(): DataCache | null
{
    if ((serverLatched || serverRuntime) && isDefaultScope(getStoreScope()))
    {
        if (DEV && !buildContext)
        {
            if (getRenderMode() === 'dom' && typeof document !== 'undefined')
            {
                if (!disabledBrowserWarned)
                {
                    disabledBrowserWarned = true;
                    console.warn('[azeroth] a server entry point ran in this DOM context, so shared-scope '
                        + 'data caching is disabled. In a test that constructs a server and then exercises '
                        + 'components, call resetDataCache() between the two; real browsers never host server entry points.');
                }
            }
            else if (!disabledServerWarned)
            {
                disabledServerWarned = true;
                console.warn('[azeroth] data caching is disabled at the default scope on this server. '
                    + 'Wrap HTTP work in the request root (runInRequestRoot) and background units - '
                    + 'WebSocket handlers, cron runs - in a work-unit root (runInWorkUnit) so each owns its cache.');
            }
        }
        return null;
    }
    if (releasedScopes.has(getStoreScope()))
    {
        // The scope's host already tore down; a read reaching it now is a dead-frame
        // straggler (a late timer, a still-in-flight pull). No warning - it is not a
        // misconfiguration - and no cache, whether one existed at release or the scope
        // never materialized one: the caller's null path direct-fetches.
        return null;
    }
    const cache = useDataCache();
    if (cache.released)
    {
        // Released through a path that never latched the scope (a direct reset flow);
        // same silent straggler semantics as above.
        return null;
    }
    scopeCaches.set(getStoreScope(), cache);
    return cache;
}

/**
 * Latches server mode: from the first server entry point on, default-scope reads bypass the
 * cache so nothing is ever shared across requests.
 *
 * @internal
 */
export function latchServerData(): void
{
    serverLatched = true;
}

/**
 * Marks the process a server on positive evidence: an `@azerothjs/http` entry point ran.
 * From then on default-scope reads fail closed even where no render ever latches, so a
 * server that only serves an API cannot share one cache across identities.
 *
 * @internal
 */
export function markServerRuntime(): void
{
    serverRuntime = true;
}

/** Marks a build (prerender) context: the disable stands but stays silent. @internal */
export function setBuildContext(active: boolean): void
{
    buildContext = active;
}

/**
 * Whether a build (prerender) context is active. Every default-scope refusal this runtime makes
 * is expected during a build, so each of them reads this to stay silent there.
 *
 * @internal
 * @returns True while {@link setBuildContext} is on.
 */
export function isBuildContext(): boolean
{
    return buildContext;
}

/** Test-only: clears the active scope's entries, timers, the server latch and runtime mark. @internal */
export function resetDataCache(): void
{
    untrack(() =>
    {
        useDataCache().reset();
    });
    serverLatched = false;
    serverRuntime = false;
    disabledServerWarned = false;
    disabledBrowserWarned = false;
    buildContext = false;
}

/**
 * Wraps a fetcher into a shared, keyed cache family. Two readers of one key share one
 * request and one entry; `revalidate(fn)` reaches every subscriber.
 *
 * Composes with `createResource` (and the `resource` keyword) as an ordinary fetcher, and
 * is callable directly. A direct call reads the committed base on a hit or a joined fetch.
 * Subscribed resources also apply pending optimistic layers to that base. An aborted direct
 * read rejects with its signal's reason and releases its share of the fetch.
 *
 * @param name - The family's key-space name. One name = one fetcher; reusing a name for a
 *               different fetcher is undefined behavior in production builds.
 * @param fetcher - Receives the arguments and an AbortSignal, returns a promise.
 * @param options - Freshness and retention, see {@link CachedOptions}.
 */
export function cached<F extends (...args: never[]) => Promise<unknown>>(
    name: string,
    fetcher: F,
    options: CachedOptions = {}
): CachedFetcher<DropTrailingSignal<Parameters<F>>, Awaited<ReturnType<F>>>
{
    type A = DropTrailingSignal<Parameters<F>>;
    type T = Awaited<ReturnType<F>>;
    const rawFetcher = fetcher as unknown as FamilyRecord['fetcher'];
    let family: FamilyRecord = {
        name,
        fetcher: rawFetcher,
        fresh: options.fresh ?? 0,
        retain: options.retain ?? DEFAULT_RETAIN_MS
    };

    if (DEV && devFamilies !== null)
    {
        const existing = devFamilies.get(name)?.deref();
        if (existing !== undefined && existing.fetcher !== rawFetcher)
        {
            // Hot module replacement re-evaluates data modules: replace in the SHARED record
            // so live entries fetch through the new code, and drop their settled values. If
            // this logs at cold start, two modules share a family name. The walk reaches
            // app-scope caches only; a scope-owned cache's entries self-evict at their
            // retain window instead - a bound the retain option controls.
            console.info(`[azeroth] cached family '${ name }' re-registered; app-scope entries invalidated `
                + '(scope-owned entries are not walked; unheld ones refresh as their retention '
                + 'expires, so a large retain stretches their staleness accordingly).');
            existing.fetcher = rawFetcher;
            existing.fresh = family.fresh;
            existing.retain = family.retain;
            family = existing;
            devClientCaches?.forEach((cache) =>
            {
                for (const entry of cache.entriesOf(family))
                {
                    void cache.revalidateEntry(entry);
                }
            });
        }
        else if (existing !== undefined)
        {
            // Same fetcher reference: KEEP the shared record - replacing it severs record
            // identity, and a later genuine swap would then mutate the new record while
            // live entries refetch through the old one, serving old code under an
            // invalidation log. Options still land: an options-only edit re-registers with
            // the same imported fetcher.
            existing.fresh = family.fresh;
            existing.retain = family.retain;
            family = existing;
        }
        else
        {
            // A dead WeakRef under this name is simply overwritten; the reaper's liveness
            // re-check keeps it from deleting the fresh registration afterwards.
            devFamilies.set(name, new WeakRef(family));
            devFamilyReaper?.register(family, name);
        }
    }

    const call = (...args: [...A, AbortSignal?]): Promise<T> =>
    {
        const trailing = args.length > 0 && args[args.length - 1] instanceof AbortSignal;
        const plainArgs = (trailing ? args.slice(0, -1) : args) as unknown[];
        const signal = trailing ? args[args.length - 1] as AbortSignal : undefined;
        const cache = getDataCache();
        if (cache === null)
        {
            const controller = new AbortController();
            if (signal !== undefined)
            {
                if (signal.aborted)
                {
                    controller.abort();
                }
                else
                {
                    signal.addEventListener('abort', () => controller.abort(), { once: true });
                }
            }
            return invokeFetcher(rawFetcher, family.name, () => rawFetcher(...plainArgs, controller.signal)) as Promise<T>;
        }
        return readValue<T>(cache, family, plainArgs, signal);
    };

    return Object.assign(call, { [CACHED_FAMILY]: family });
}

/**
 * A one-shot value read through the machine: serves a fresh value synchronously-settled,
 * joins or starts the fetch otherwise, and holds a waiter until it resolves.
 *
 * @internal
 */
export function readValue<T>(cache: DataCache, family: FamilyRecord, args: unknown[], signal?: AbortSignal): Promise<T>
{
    if (signal?.aborted === true)
    {
        // Preserve the caller's abort reason.
        return Promise.reject(signal.reason);
    }
    const entry = cache.entryFor(family, args);
    if (entry.inflight === null && entry.hasValue && !entry.stale && !entry.hasError)
    {
        // A one-shot result may itself be cached by a loader. Only resources can roll back
        // an optimistic layer, so a hit and a joined fetch both serve the committed base.
        return Promise.resolve(entry.value as T);
    }
    // A one-shot reader is its own audience: it holds a waiter, so a stale or errored entry
    // fetches for it even with zero subscribers (a fresh consumer always retries).
    cache.ensureFetch(entry);
    const started = entry.inflight;
    if (started === null)
    {
        // Not a synchronous fetcher: #startFetch sets `inflight` before calling it and settles
        // only through a microtask, so even a fetcher that returns an already-resolved promise
        // leaves it set. The reachable route is a fetcher that synchronously writes, forces or
        // resets its OWN key, clearing the entry from under the read that started it.
        return new Promise<T>(resolve =>
        {
            // The fetcher may also have aborted its caller before adopting a seed. Take
            // the result synchronously, with the same cancellation precedence as a join.
            signal?.throwIfAborted();
            if (entry.hasError)
            {
                throw entry.error;
            }
            if (!entry.hasValue)
            {
                throw new Error('[azeroth] a cached read found no value: its fetcher '
                    + 'cleared its own entry while the read was starting.');
            }
            resolve(entry.value as T);
        });
    }
    const awaited = Math.max(started.startedSeq, entry.markSeq);
    cache.holdWaiter(entry);
    let held = true;
    const release = (): void =>
    {
        if (held)
        {
            held = false;
            cache.releaseWaiter(entry);
        }
    };
    return cache.settlementFor(entry, awaited, { signal, release }).then(() =>
    {
        if (entry.hasError)
        {
            throw entry.error;
        }
        return entry.value as T;
    }).finally(release);
}

/** Whether a fetcher carries the {@link cached} brand. @internal */
export function cachedFamilyOf(fetcher: unknown): FamilyRecord | null
{
    if (typeof fetcher === 'function' && CACHED_FAMILY in fetcher)
    {
        return (fetcher as CachedFetcher<unknown[], unknown>)[CACHED_FAMILY];
    }
    return null;
}

/**
 * Marks cached data stale and refetches what is being watched.
 *
 * - `revalidate()` - every entry in the active scope.
 * - `revalidate(fn)` - every entry of one `cached` family.
 * - `revalidate(fn, args)` - one entry.
 *
 * For each entry with a subscriber, resolves when a fetch begun after the call settles: a fetch
 * already in flight is kept and the follow-up after it awaited, or the fetch a write's landing
 * starts in place of either. Entries with no subscribers are marked and count as settled at the
 * mark - the next subscriber serves the retained value and revalidates behind it.
 */
export function revalidate<A extends unknown[]>(target?: CachedFetcher<A, unknown>, args?: A): Promise<void>;
export function revalidate(target?: unknown, args?: readonly unknown[]): Promise<void>
{
    return revalidateTarget(target, args);
}

/**
 * The any-arity door for a caller that holds the brand but not the family's argument list -
 * a mutation revalidating what it patched. The public signature keys arguments to the family;
 * this one trusts the caller's. `since` is the seq at which the caller's write landed.
 *
 * @internal
 */
export function revalidateFamily(target: AnyCachedFetcher, args?: readonly unknown[], since?: number): Promise<void>
{
    return revalidateTarget(target, args, since);
}

function revalidateTarget(target: unknown, args: readonly unknown[] | undefined, since?: number): Promise<void>
{
    if (DEV && isStringMode())
    {
        console.warn('[azeroth] revalidate() during a server render is not a supported operation; '
            + 'server reads are one-shot per request and there is nothing to invalidate.');
    }
    const cache = getDataCache();
    if (cache === null)
    {
        return Promise.resolve();
    }
    const family = target !== undefined ? cachedFamilyOf(target) : null;
    if (target !== undefined && family === null)
    {
        throw new TypeError('[azeroth] revalidate targets a cached(...) fetcher.');
    }
    let entries: CacheEntry[];
    if (family === null)
    {
        entries = cache.allEntries();
    }
    else if (args !== undefined)
    {
        const entry = cache.peek(family, [...args]);
        entries = entry !== undefined ? [entry] : [];
    }
    else
    {
        entries = cache.entriesOf(family);
    }
    return Promise.all(entries.map(entry => cache.revalidateEntry(entry, since))).then(() => undefined);
}
