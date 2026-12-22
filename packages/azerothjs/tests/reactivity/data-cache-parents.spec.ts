// @vitest-environment node
//
// What a settle costs, and whom it reaches. When an entry renews, the entries whose last run
// awaited it are renewed too. That used to be found by walking every entry in the cache on every
// settle, so filling one long-lived scope took quadratic time: 20,000 entries took 12.6 seconds.
//
// Counted, never timed: each unrelated entry reports every look at its parent link.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cached } from 'azerothjs';
import type { CachedFetcher } from 'azerothjs';
import { getDataCache, resetDataCache } from 'azerothjs/internal';

type Cache = NonNullable<ReturnType<typeof getDataCache>>;
type Entry = ReturnType<Cache['allEntries']>[number];

let names = 0;
const settled = (retain = 60_000): CachedFetcher<[n: number], number> => cached(`parents-${ ++names }`, (n: number) => Promise.resolve(n), { retain });

/** The live cache's entry for `family(n)`, read by its key's shape. */
function entry(cache: Cache, value: number): Entry
{
    const found = cache.allEntries().filter((candidate) => candidate.value === value);
    expect(found).toHaveLength(1);
    return found[0] as Entry;
}

afterEach(() =>
{
    vi.useRealTimers();
    resetDataCache();
});

describe('a settle visits its own children only', () =>
{
    it('looks at no unrelated entry, however many the cache holds', async () =>
    {
        const family = settled();
        await Promise.all(Array.from({ length: 500 }, (_, n) => family(n)));
        const cache = getDataCache() as Cache;
        expect(cache.allEntries()).toHaveLength(500);

        let looks = 0;
        for (const unrelated of cache.allEntries())
        {
            Object.defineProperty(unrelated, 'parentKey', {
                get(): null
                {
                    looks++;
                    return null;
                }
            });
        }
        await family(500);

        expect(cache.allEntries()).toHaveLength(501);
        expect(looks).toBe(0);
    });
});

describe('parent renewal', () =>
{
    it('refetches a watched child, marks an unwatched one stale, and leaves the rest alone', async () =>
    {
        const family = settled();
        await Promise.all([family(1), family(2), family(3), family(4)]);
        const cache = getDataCache() as Cache;
        const [parent, watched, unwatched, other] = [1, 2, 3, 4].map((n) => entry(cache, n)) as [Entry, Entry, Entry, Entry];
        cache.linkParent(watched, parent.key, true);
        cache.linkParent(unwatched, parent.key, true);
        cache.linkParent(other, parent.key, false); // handed the parent, never awaited it
        cache.subscribe(watched);
        const refetch = vi.spyOn(cache, 'ensureFetch');

        await cache.revalidateEntry(parent);
        parent.stale = true;
        await family(1);

        expect(refetch.mock.calls.map(([target]) => target)).toContain(watched);
        expect(unwatched.stale).toBe(true);
        expect(other.stale).toBe(false);
    });

    it('follows a child to its new parent and forgets the old one', async () =>
    {
        const family = settled();
        await Promise.all([family(1), family(2), family(3)]);
        const cache = getDataCache() as Cache;
        const [before, after, child] = [1, 2, 3].map((n) => entry(cache, n)) as [Entry, Entry, Entry];
        cache.linkParent(child, before.key, true);
        cache.linkParent(child, after.key, true);

        before.stale = true;
        await family(1);
        expect(child.stale).toBe(false);

        after.stale = true;
        await family(2);
        expect(child.stale).toBe(true);
    });

    it('never revives or holds a child that was evicted', async () =>
    {
        vi.useFakeTimers();
        const long = settled();
        const short = settled(10);
        await Promise.all([long(1), short(2)]);
        const cache = getDataCache() as Cache;
        const [parent, child] = [entry(cache, 1), entry(cache, 2)];
        cache.linkParent(child, parent.key, true);

        await vi.advanceTimersByTimeAsync(20);
        expect(cache.allEntries()).toEqual([parent]);
        cache.linkParent(child, parent.key, true); // a run that outlived its entry awaits the parent late

        parent.stale = true;
        await long(1);
        expect(child.stale).toBe(false);
    });
});
