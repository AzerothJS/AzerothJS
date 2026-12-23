// Named panels for the teardown specs. Each shows its name through a live binding, so a panel nobody
// ended is still counted, and its cleanup can be told to fail or to act on the page.
import { createSignal, h, onCleanup } from 'azerothjs';
import { subscriberCount } from 'azerothjs/internal';

export interface Board
{
    panel: (name: string) => HTMLElement;

    /** What a panel's cleanup does besides being logged. */
    onLeave: Map<string, () => void>;

    /** Makes these cleanups throw an Error with the panel's name. */
    fail: (...names: string[]) => void;

    /** The panels whose cleanup ran since the last call, in order. */
    cleaned: () => string[];

    /** How many panels still have their binding. */
    live: () => number;
}

export function createBoard(): Board
{
    const [beat] = createSignal(0);
    const log: string[] = [];
    const onLeave = new Map<string, () => void>();
    return {
        onLeave,
        panel: (name) =>
        {
            onCleanup(() =>
            {
                log.push(name);
                onLeave.get(name)?.();
            });
            return h('p', { class: 'panel' }, () =>
            {
                beat();
                return name;
            });
        },
        fail: (...names) =>
        {
            for (const name of names)
            {
                const act = onLeave.get(name);
                onLeave.set(name, () =>
                {
                    act?.();
                    throw new Error(name);
                });
            }
        },
        cleaned: () => log.splice(0),
        live: () => subscriberCount(beat)
    };
}

/** The panels on the page, in order. */
export function shown(root: ParentNode): string
{
    return [...root.querySelectorAll('.panel')].map((panel) => panel.textContent).join(' ');
}

/** Everything queued before it, microtasks and mutation records included, has run after it. */
export function settled(): Promise<void>
{
    return new Promise((resolve) =>
    {
        setTimeout(resolve);
    });
}

/** Runs `work` and answers the errors that reached the host, which would fail the test otherwise. */
export async function hostErrors(work: () => void): Promise<unknown[]>
{
    const seen: unknown[] = [];
    const listeners = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', (error) => void seen.push(error));
    try
    {
        work();
        await settled();
    }
    finally
    {
        process.removeAllListeners('uncaughtException');
        for (const listener of listeners)
        {
            process.on('uncaughtException', listener);
        }
    }
    return seen;
}

/** Error messages, for comparing what a handler heard. */
export function messages(errors: readonly unknown[]): string[]
{
    return errors.map((error) => error instanceof Error ? error.message : String(error));
}
