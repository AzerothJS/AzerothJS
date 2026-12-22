// @vitest-environment node
//
// Full behavioral coverage for createResource (create-resource.ts): the data/loading/
// error/refetch state machine, the standalone and source-driven forms, falsy-source
// skipping, and re-fetching. Uses real promises (no mocked async).
import { describe, it, expect, vi } from 'vitest';
import {
    cached,
    createSignal,
    createResource,
    createEffect,
    createRoot,
    catchError,
    type AsWritten,
    type Resource
} from 'azerothjs';

// Flush pending microtasks + a macrotask so the fetcher promise settles.
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe.each(['plain', 'shared'])('createResource - %s source teardown', (mode) =>
{
    it('does not acquire a request when the initial source disposes its owner', () =>
    {
        const fetcher = vi.fn(async (key: string) => key);
        const read = mode === 'shared' ? cached('dispose-at-first-key', fetcher) : fetcher;
        createRoot(dispose => createResource(() =>
        {
            dispose();
            return 'orphan';
        }, read));
        expect(fetcher).not.toHaveBeenCalled();
    });

    it('routes the original error if the source disposes its owner and then throws', () =>
    {
        const thrown = new Error('source failed after teardown');
        const caught = vi.fn();
        const fetcher = vi.fn(async (key: string) => key);
        const read = mode === 'shared' ? cached('dispose-and-throw', fetcher) : fetcher;
        createRoot(dispose => catchError(() => createResource<string, string>(() =>
        {
            dispose();
            throw thrown;
        }, read), caught));
        expect(caught).toHaveBeenCalledExactlyOnceWith(thrown);
        expect(fetcher).not.toHaveBeenCalled();
    });

    it('releases waiting callers and keeps the last value when the next key disposes its owner', async () =>
    {
        const [key, select] = createSignal('kept');
        const requests: Array<{ key: string; signal: AbortSignal }> = [];
        const fetcher = (key: string, signal: AbortSignal): Promise<string> =>
        {
            requests.push({ key, signal });
            return new Promise(() =>
            {
                // This read ignores cancellation. Only the instance can release the wait.
            });
        };
        const read = mode === 'shared' ? cached('dispose-at-next-key', fetcher) : fetcher;
        const resource = createRoot(dispose => createResource(() =>
        {
            const value = key();
            if (value === 'orphan')
            {
                dispose();
            }
            return value;
        }, read, { initialValue: 'seed' }));
        let settled = false;
        void resource.refetch().then(() =>
        {
            settled = true;
        });
        expect(requests.map(request => request.key)).toEqual(['kept']);
        select('orphan');
        await Promise.resolve();
        expect(requests.map(request => request.key)).toEqual(['kept']);
        expect(requests[0]?.signal.aborted).toBe(true);
        expect(settled).toBe(true);
        expect(resource.data()).toBe('seed');
    });
});

describe('createResource - standalone', () =>
{
    it('starts loading, then resolves to data with no error', async () =>
    {
        let resource!: Resource<string>;
        let dispose!: () => void;
        createRoot((d) =>
        {
            dispose = d;
            resource = createResource(async () => 'value');
        });
        expect(resource.loading()).toBe(true);
        expect(resource.data()).toBeUndefined();

        await flush();

        expect(resource.loading()).toBe(false);
        expect(resource.data()).toBe('value');
        expect(resource.error()).toBeNull();
        dispose();
    });

    it('captures a rejected fetch in error() and clears loading', async () =>
    {
        let resource!: Resource<string>;
        let dispose!: () => void;
        createRoot((d) =>
        {
            dispose = d;
            resource = createResource(async () =>
            {
                throw new Error('fail');
            });
        });

        await flush();

        expect(resource.loading()).toBe(false);
        expect((resource.error() as Error).message).toBe('fail');
        expect(resource.data()).toBeUndefined();
        dispose();
    });

    it('a fetcher that throws SYNCHRONOUSLY surfaces the error and clears loading (not stuck true)', async () =>
    {
        let resource!: Resource<string>;
        let dispose!: () => void;
        createRoot((d) =>
        {
            dispose = d;
            // A non-async fetcher that throws BEFORE returning a promise. This must be handled exactly
            // like a rejection - regression for loading wedged at true forever.
            resource = createResource((): Promise<string> =>
            {
                throw new Error('sync-fail');
            });
        });
        expect(resource.loading()).toBe(true);

        await flush();

        expect(resource.loading()).toBe(false);
        expect((resource.error() as Error).message).toBe('sync-fail');
        expect(resource.data()).toBeUndefined();
        dispose();
    });

    it('refetch() re-runs the fetcher', async () =>
    {
        const calls: number[] = [];
        let resource!: Resource<string>;
        let dispose!: () => void;
        createRoot((d) =>
        {
            dispose = d;
            resource = createResource(async () =>
            {
                calls.push(1);
                return 'v';
            });
        });
        await flush();
        expect(calls).toEqual([1]);

        void resource.refetch();
        expect(resource.loading()).toBe(false);
        expect(resource.refreshing()).toBe(true);
        expect(resource.data()).toBe('v');
        await flush();
        expect(calls).toEqual([1, 1]);
        expect(resource.refreshing()).toBe(false);
        expect(resource.data()).toBe('v');
        dispose();
    });
});

describe('createResource - source-driven', () =>
{
    it('re-runs the fetcher when the source signal changes', async () =>
    {
        const calls: number[] = [];
        let resource!: Resource<string>;
        let setId!: (n: number) => void;
        let dispose!: () => void;
        createRoot((d) =>
        {
            dispose = d;
            const [id, set] = createSignal(1);
            setId = set;
            resource = createResource(id, async (key) =>
            {
                calls.push(key);
                return `user-${ key }`;
            });
        });

        await flush();
        expect(resource.data()).toBe('user-1');
        expect(calls).toEqual([1]);

        setId(2);
        expect(resource.loading()).toBe(true);
        await flush();
        expect(resource.data()).toBe('user-2');
        expect(calls).toEqual([1, 2]);
        dispose();
    });

    it('skips fetching while the source is falsy', async () =>
    {
        const calls: unknown[] = [];
        let resource!: Resource<string>;
        let dispose!: () => void;
        createRoot((d) =>
        {
            dispose = d;
            const [id] = createSignal<number | null>(null);
            resource = createResource(id, async (key) =>
            {
                calls.push(key);
                return 'x';
            });
        });

        await flush();
        expect(calls).toEqual([]);
        expect(resource.loading()).toBe(false);
        expect(resource.data()).toBeUndefined();
        dispose();
    });
});

describe('createResource - the type of the key', () =>
{
    it('is a pair where the source lists two values', async () =>
    {
        const [id] = createSignal(7);
        const [tab] = createSignal<'day' | 'week'>('week');
        const seen: [number, string][] = [];
        const load = async ([at, name]: [number, string]): Promise<string> =>
        {
            seen.push([at, name]);
            return `${ name } ${ at }`;
        };
        await new Promise<void>((resolve) => createRoot(() =>
        {
            const typed = createResource(() => [id(), tab()], load);
            const plain = createResource(() => [id(), tab()], async ([at, name]) => at.toFixed() + name.trim());
            createEffect(() =>
            {
                if (typed.data() !== undefined && plain.data() !== undefined)
                {
                    expect([typed.data(), plain.data()]).toEqual(['week 7', '7week']);
                    resolve();
                }
            });
        }));
        expect(seen).toEqual([[7, 'week']]);
    });

    it('is held to what the fetcher takes', () =>
    {
        // Held to by the type check; never run.
        const uses = (ok: boolean, name: string, ids: number[]): void =>
        {
            createResource(() => (ok ? 'day' : 'week'), async (kind: 'day' | 'week') => kind);
            createResource(() => ids, async (list) => list.map((id) => id + 1));
            createResource(async () => [1, 'x'], { initialValue: [] }).data()?.push('y');
            const posts = async (key: { page: number; sort: 'new' | 'old' }): Promise<string> => `${ key.sort } ${ key.page }`;
            createResource(() => ({ page: 1, sort: 'new' }), posts);
            createResource(() => ok && { page: 1, sort: 'new' }, async (key) => posts(key), { name: 'posts' });
            createResource(() => ({ range: [1, 2] }), async (key: { range: [number, number] }) => key.range[1]);
            const passed = <S>(source: () => S | AsWritten, load: (key: S) => Promise<string>): Resource<string> => createResource(source, load);
            passed(() => [1, name], async ([at, text]) => at.toFixed() + text.trim());
            // What an async fetcher gives is typed as before.
            createResource(async () => ({ kind: 'a' }), { initialValue: { kind: 'b' } }).data()?.kind.trim();
            // @ts-expect-error another word
            createResource(() => ({ page: 1, sort: 'up' }), posts);
            // @ts-expect-error a wrong pair
            createResource(() => [name, 1], async ([at, text]: [number, string]) => text + at);
            // @ts-expect-error nothing for a pair
            createResource(() => (ok ? [1, name] : []), async ([at, text]: [number, string]) => text + at);
            // @ts-expect-error text for a number
            createResource(() => name, async (id: number) => id);
        };
        expect(uses).toBeTypeOf('function');
    });
});

describe('initialValue: the SSR/hydration adoption seam', () =>
{
    it('serves the seed synchronously with loading false and SKIPS the first fetch', async () =>
    {
        const fetcher = vi.fn(async () => 'fetched');
        let resource!: Resource<string>;
        createRoot(() =>
        {
            resource = createResource(() => 'key-1', fetcher, { initialValue: 'seeded' });
            // Synchronous availability - a server render reads this immediately.
            expect(resource.data()).toBe('seeded');
            expect(resource.loading()).toBe(false);
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(fetcher).not.toHaveBeenCalled(); // adoption, not a refetch
        expect(resource.data()).toBe('seeded');
    });

    it('a SOURCE CHANGE after adoption fetches normally', async () =>
    {
        const fetcher = vi.fn(async (key: string) => `fetched:${ key }`);
        let resource!: Resource<string>;
        let setKey!: (value: string) => void;
        createRoot(() =>
        {
            const [key, set] = createSignal('first');
            setKey = set;
            resource = createResource(key, fetcher, { initialValue: 'seeded' });
        });
        setKey('second');
        await vi.waitFor(() => expect(resource.data()).toBe('fetched:second'));
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(fetcher).toHaveBeenCalledWith('second', expect.anything());
    });

    it('refetch() after adoption performs a real fetch', async () =>
    {
        const fetcher = vi.fn(async () => 'fresh');
        let resource!: Resource<string>;
        createRoot(() =>
        {
            resource = createResource(() => 'k', fetcher, { initialValue: 'seeded' });
        });
        void resource.refetch();
        await vi.waitFor(() => expect(resource.data()).toBe('fresh'));
        expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it('a skip-key start discards the seed along with the data it resets', async () =>
    {
        const fetcher = vi.fn(async (key: string) => `fetched:${ key }`);
        let resource!: Resource<string>;
        let setKey!: (value: string | null) => void;
        createRoot(() =>
        {
            const [key, set] = createSignal<string | null>(null);
            setKey = set;
            resource = createResource(key, fetcher, { initialValue: 'seeded' });
            expect(resource.data()).toBeUndefined(); // the skip reset already ran
        });
        setKey('real');
        await vi.waitFor(() => expect(resource.data()).toBe('fetched:real'));
        expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it('the standalone overload accepts options too', async () =>
    {
        const fetcher = vi.fn(async () => 'fetched');
        let resource!: Resource<string>;
        createRoot(() =>
        {
            resource = createResource(fetcher, { initialValue: 'seeded' });
        });
        await Promise.resolve();
        expect(resource.data()).toBe('seeded');
        expect(fetcher).not.toHaveBeenCalled();
    });
});

describe('createResource - settle error routing', () =>
{
    it('routes a subscriber that throws during settle to the enclosing catchError, not an unhandled rejection', async () =>
    {
        // A resolve/reject arm runs batch(), whose flush rethrows a subscriber's error AFTER the
        // drain - a promise reaction with nothing downstream (an unhandled rejection that kills the
        // process on Node). It must instead route to the handler captured when the resource was made.
        let caught: unknown = null;
        let calls = 0;
        let resource!: Resource<string>;
        let dispose!: () => void;
        createRoot((d) =>
        {
            dispose = d;
            catchError(
                () =>
                {
                    resource = createResource(async () => String(++calls));
                },
                (err) =>
                {
                    caught = err;
                }
            );
            // A subscriber (outside the catchError, so it has no handler of its own) that throws
            // the moment the resource settles - the throw travels the settle batch's rethrow.
            createEffect(() =>
            {
                if (resource.data() !== undefined)
                {
                    throw new Error('subscriber-boom');
                }
            });
        });

        await flush();
        expect(caught).toEqual(new Error('subscriber-boom'));
        caught = null;
        await resource.refetch();
        expect(resource.data()).toBe('2');
        dispose();
        expect(caught).toEqual(new Error('subscriber-boom'));
    });
});
