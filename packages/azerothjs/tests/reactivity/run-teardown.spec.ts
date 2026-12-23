// How one run of an effect or a memo is undone: every cleanup runs whatever one of them throws, the
// first failure surfaces once, and a cleanup cannot keep the computation running.
import { afterEach, describe, expect, it } from 'vitest';
import { catchError, createContext, createEffect, createMemo, createRoot, createSignal, getOwner, onCleanup, onRootDispose, onUncaughtError, provideContext } from 'azerothjs';
import type { Owner } from 'azerothjs';
import { subscriberCount } from 'azerothjs/internal';
import { messages } from '../support/panels.ts';

let uninstall: () => void = () => undefined;
afterEach(() =>
{
    uninstall();
    uninstall = (): void => undefined;
});

/** Throws an Error with its name after logging it. */
const failing = (log: string[], name: string) => (): void =>
{
    log.push(name);
    throw new Error(name);
};

interface Run
{
    /** Undoes the last run: by the next one, or for good. */
    undo: () => void;
    dispose: () => void;
}

/** An effect or a memo whose first run is `body`. Its later runs do nothing. */
function computation(kind: string, how: string, body: () => void): Run
{
    const [turn, setTurn] = createSignal(0);
    let read: () => unknown = () => undefined;
    const dispose = createRoot((stop) =>
    {
        const run = (): number =>
        {
            const now = turn();
            if (now === 0)
            {
                body();
            }
            return now;
        };
        if (kind === 'effect')
        {
            createEffect(() => void run());
        }
        else
        {
            read = createMemo(run);
        }
        return stop;
    });
    const next = (): void =>
    {
        setTurn(1);
        read();
    };
    return { undo: how === 'later run' ? next : dispose, dispose };
}

describe.each(['effect', 'memo'])('%s', (kind) =>
{
    describe.each(['later run', 'disposal'])('undone by a %s', (how) =>
    {
        it('runs its cleanups in their order, then ends its work last first, although all of them throw', () =>
        {
            const log: string[] = [];
            const { undo } = computation(kind, how, () =>
            {
                onCleanup(failing(log, 'first'));
                createEffect(() => failing(log, 'owned first'));
                onCleanup(failing(log, 'second'));
                createEffect(() => failing(log, 'owned second'));
                onRootDispose(failing(log, 'owned last'));
            });
            expect(undo).toThrow('first');
            expect(log).toEqual(['first', 'second', 'owned last', 'owned second', 'owned first']);
        });

        it('throws the failure of the work it owned when its own cleanups were fine', () =>
        {
            const log: string[] = [];
            const { undo } = computation(kind, how, () =>
            {
                onCleanup(() => void log.push('own'));
                createEffect(() => failing(log, 'owned'));
            });
            expect(undo).toThrow('owned');
            expect(log).toEqual(['own', 'owned']);
        });

        it('leaves no effect it owned running, and nothing subscribed', () =>
        {
            const [beat, setBeat] = createSignal(0);
            let runs = 0;
            const { undo } = computation(kind, how, () =>
            {
                createEffect(() =>
                {
                    beat();
                    runs++;
                });
                onCleanup(() =>
                {
                    throw new Error('own');
                });
            });
            expect(undo).toThrow('own');
            setBeat(1);
            expect(runs).toBe(1);
            expect(subscriberCount(beat)).toBe(0);
        });

        it('tracks nothing a cleanup reads, also inside a run of another computation', () =>
        {
            const [read, write] = createSignal(0);
            const [go, setGo] = createSignal(false);
            const { undo } = computation(kind, how, () => onCleanup(() => void read()));
            let runs = 0;
            createRoot(() => createEffect(() =>
            {
                runs++;
                if (go())
                {
                    undo();
                }
            }));
            setGo(true);
            expect(subscriberCount(read)).toBe(0);
            write(1);
            expect(runs).toBe(2);
        });

        it('gives a cleanup registered in a cleanup to the scope that caused the undo, not to the run around it', () =>
        {
            const log: string[] = [];
            const { undo } = computation(kind, how, () => onCleanup(() => onCleanup(() => void log.push('nested'))));
            const [turn, setTurn] = createSignal(0);
            const dispose = createRoot((stop) =>
            {
                createEffect(() =>
                {
                    if (turn() === 1)
                    {
                        undo();
                    }
                });
                return stop;
            });
            setTurn(1);
            const before = [...log];
            setTurn(2);
            dispose();
            // A disposal undoes under the root it ends, a memo under the effect that reads it. A flush
            // runs an effect under no scope at all, so nobody keeps the nested cleanup.
            expect({ before, after: log }).toEqual(how === 'disposal' ? { before: ['nested'], after: ['nested'] } : { before: [], after: kind === 'memo' ? ['nested'] : [] });
        });

        it('leaves the run around it tracking, and collecting cleanups of its own', () =>
        {
            const [read, write] = createSignal(0);
            const [go, setGo] = createSignal(false);
            const log: string[] = [];
            const { undo } = computation(kind, how, () => onCleanup(() => undefined));
            let runs = 0;
            createRoot(() => createEffect(() =>
            {
                runs++;
                if (go() && runs === 2)
                {
                    undo();
                    onCleanup(() => void log.push('cleanup'));
                    onRootDispose(() => void log.push('owned'));
                    read();
                }
            }));
            setGo(true);
            write(1);
            expect(runs).toBe(3);
            // One that went to the scope instead would still run, but not before the work the run owned.
            expect(log).toEqual(['cleanup', 'owned']);
        });
    });

    it('hands its creator the error of a first run that failed, reports its cleanup and stays on nothing', async () =>
    {
        const [beat] = createSignal(0);
        const reported: Array<[string, string]> = [];
        uninstall = onUncaughtError((error, context) =>
        {
            reported.push([(error as Error).message, context.source]);
            throw error;
        });
        const heard: unknown[] = [];
        let owner!: Owner;
        const body = (): never =>
        {
            beat();
            onCleanup(() =>
            {
                throw new Error('cleanup');
            });
            throw new Error('body');
        };
        createRoot(() =>
        {
            owner = getOwner() as Owner;
            // The handler gives up on the body, so the creator gets it.
            expect(() => catchError(() => void (kind === 'effect' ? createEffect(body) : createMemo(body)), (error) =>
            {
                heard.push(error);
                if ((error as Error).message === 'body')
                {
                    throw error;
                }
            })).toThrow('body');
        });
        expect(subscriberCount(beat)).toBe(0);
        expect(owner.disposers).toHaveLength(0);
        await Promise.resolve();
        expect(messages(heard).at(-1)).toBe('cleanup');
        expect(reported).toEqual([]);
    });

    it('names itself when nobody handles what undoing its failed first run throws', async () =>
    {
        const reported: unknown[] = [];
        uninstall = onUncaughtError((error, { source, name }) =>
        {
            if ((error as Error).message === 'body')
            {
                throw error;
            }
            reported.push([(error as Error).message, source, name]);
        });
        const body = (): never =>
        {
            onCleanup(() =>
            {
                throw new Error('cleanup');
            });
            throw new Error('body');
        };
        expect(() => createRoot(() => void (kind === 'effect' ? createEffect(body, { name: 'clock' }) : createMemo(body, { name: 'clock' })))).toThrow('body');
        await Promise.resolve();
        expect(reported).toEqual([['cleanup', kind, 'clock']]);
    });

    it('frees its context when it ends, although a cleanup throws', () =>
    {
        const Theme = createContext('light');
        let owner!: Owner;
        const { undo } = computation(kind, 'disposal', () =>
        {
            owner = getOwner() as Owner;
            provideContext(Theme, 'dark');
            onCleanup(() =>
            {
                throw new Error('cleanup');
            });
        });
        expect(owner.context).not.toBeNull();
        expect(undo).toThrow('cleanup');
        expect(owner.context).toBeNull();
    });

    it('is not run again by a cleanup that disposed it', () =>
    {
        const [turn, setTurn] = createSignal(0);
        const runs: number[] = [];
        let read: () => unknown = () => undefined;
        createRoot((dispose) =>
        {
            const run = (): void =>
            {
                runs.push(turn());
                onCleanup(dispose);
            };
            if (kind === 'effect')
            {
                createEffect(run);
            }
            else
            {
                read = createMemo(run);
            }
        });
        setTurn(1);
        read();
        // Whoever reads a memo still gets an answer.
        expect(runs).toEqual(kind === 'effect' ? [0] : [0, 1]);
        expect(subscriberCount(turn)).toBe(0);
    });
});

describe('a cleanup that writes what its effect reads', () =>
{
    it('is told apart as a loop when it never settles, at the first render too', () =>
    {
        // A lock that counts its holders and reads the count in the same effect.
        const [holders, setHolders] = createSignal(0);
        let runs = 0;
        expect(() => createRoot(() => createEffect(() =>
        {
            holders();
            // Far past the framework's own limit: a hang would end here, with another error.
            if (++runs > 20_000)
            {
                throw new Error('never told');
            }
            setHolders((n) => n + 1);
            onCleanup(() => setHolders((n) => n - 1));
        }))).toThrow('did not settle');
    });

    it.each([1, 2])('settles when only its first run writes (cleanups in a run: %s)', (cleanups) =>
    {
        const [selection, setSelection] = createSignal<string[]>([]);
        let runs = 0;
        createRoot((dispose) =>
        {
            createEffect(() =>
            {
                const now = selection();
                if (++runs > 100)
                {
                    throw new Error('never settled');
                }
                if (runs === 1)
                {
                    setSelection([...now, 'default']);
                }
                onCleanup(() => setSelection([]));
                for (let i = 1; i < cleanups; i++)
                {
                    onCleanup(() => undefined);
                }
            });
            return dispose;
        });
        expect(runs).toBe(3);
    });

    it('undoes many cleanups in one pass', () =>
    {
        const log: number[] = [];
        const { undo } = computation('effect', 'later run', () =>
        {
            for (let i = 0; i < 5; i++)
            {
                onCleanup(() => void log.push(i));
            }
        });
        undo();
        expect(log).toEqual([0, 1, 2, 3, 4]);
    });
});

it('an effect that fails on every cleanup misses the update it fails on, and gets the next', () =>
{
    const [value, setValue] = createSignal(0);
    const seen: number[] = [];
    createRoot(() => createEffect(() =>
    {
        seen.push(value());
        onCleanup(() =>
        {
            throw new Error('cleanup');
        });
    }));
    expect(() => setValue(1)).toThrow('cleanup');
    setValue(2);
    expect(() => setValue(3)).toThrow('cleanup');
    expect(seen).toEqual([0, 2]);
});
