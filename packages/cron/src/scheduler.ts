/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * Named jobs over the expression engine.
 *
 * What a hand-rolled setInterval gets wrong, fixed by construction:
 *
 *   - DRIFT. Every arm computes the NEXT wall-clock occurrence and sets ONE timeout to it -
 *     "daily at midnight" stays midnight, it does not become midnight-plus-accumulated-lag.
 *   - OVERLAP. A slow run cannot stack behind itself: the default policy SKIPS a tick that
 *     fires while the previous run is in flight (and counts it), `concurrent` opts out.
 *   - VISIBILITY. `jobs()` is the printable table - name, expression, timezone, next run,
 *     last run, last outcome, overlaps skipped - the route-table idiom for scheduled work.
 *   - SHUTDOWN. `stop({ drain: true })` disarms every timer and awaits in-flight runs up to
 *     a grace period - built to sit next to @azerothjs/http's shutdown().
 *   - CRASHES. A throwing job reports to the scheduler's onError observer and KEEPS its
 *     schedule; the observer's and the logger's own throws are swallowed.
 *
 * Registration is loud: a malformed expression, an unknown timezone, a duplicate name, or an
 * expression that can never match throws AT schedule() time, not at 3am. Missed occurrences
 * (the process slept, the laptop lid closed) are SKIPPED, never replayed in a burst - the
 * next arm always computes from the current wall clock.
 */

import { parseExpression, nextOccurrence, localKeyOf, assertTimeZone, type CronFields } from './expression.ts';

/** Options for one job. */
export interface JobOptions
{
    /** IANA timezone the expression is evaluated in (default: the system zone). */
    timeZone?: string;

    /** What a tick does while the previous run is still in flight (default 'skip'). */
    overlap?: 'skip' | 'concurrent';
}

/** One row of the printable job table. */
export interface JobInfo
{
    name: string;

    /** The cron expression, or `every <ms>ms` for interval jobs. */
    expression: string;

    timeZone: string | undefined;

    nextRun: Date | null;

    lastRun: Date | null;

    lastOutcome: 'ok' | 'error' | null;

    /** Ticks dropped because a previous run was still in flight (overlap: 'skip'). */
    overlapsSkipped: number;

    /** Runs currently in flight (0 or 1 under 'skip'; unbounded under 'concurrent'). */
    running: number;
}

/**
 * The lifecycle-visibility logger the scheduler writes to: runs at debug, overlap skips
 * at warn, failures at error. STRUCTURAL on purpose - `@azerothjs/logger` (or anything
 * with these three methods) plugs in without this package depending on it. Exported so
 * an application can name the exact contract it passes.
 */
export interface SchedulerLogger
{
    debug(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
    error(message: string, fields?: Record<string, unknown>): void;
}

/**
 * Options for {@link createScheduler}: failure reporting, structural logging, and the clock
 * seam tests use. Defaults are production-lean - jobs arm on registration and failures are
 * reported, never thrown into the timer loop.
 */
export interface SchedulerOptions
{
    /** Called with every job failure. Its own throws are swallowed - watching must not break. */
    onError?: (error: unknown, jobName: string) => void;

    /**
     * Wraps each run in a work unit - `unit` executes the run; what it reports routes to
     * `onError` with the job's name. Build one with `createWorkUnitInterceptor` from
     * `@azerothjs/http` so every run owns a per-unit cache scope; without it an unwrapped
     * run on a marked server reads uncached (safe, slower), and a process with no http
     * import at all keeps the process-wide default scope - wire this on any scheduler
     * whose jobs touch per-identity data. The type is structural: this package stays
     * zero-dependency. Cross-run single-flighting is per unit, exactly as HTTP requests
     * are per request. `stop({ drain })` awaits the RUNS, not their units' async
     * teardown: onWorkUnitCleanup registrations settle in the run's continuation, so
     * close shared resources from your own teardown signal, or keep cleanups synchronous.
     */
    intercept?: (unit: () => unknown, report: (error: unknown) => void) => unknown;

    /**
     * Lifecycle visibility: runs at debug, overlap skips at warn, failures at error
     * (in addition to onError - the observer is programmatic, this is for humans).
     * Its own throws are swallowed, like the observer's.
     */
    logger?: SchedulerLogger;

    /**
     * Keep the process alive for armed timers (default false: timers are unref'd, so a
     * server exits on its own terms and a scheduler never pins a finished process).
     */
    pin?: boolean;
}

/**
 * The scheduler handle {@link createScheduler} returns: registration (`schedule`/`every`/`at`),
 * manual runs, the live job table, and start/stop with drain. Every job runs on the ONE
 * process clock; there is no persistence - a restart re-registers and re-arms.
 */
export interface Scheduler
{
    /** Registers a cron job. Validates the expression, timezone, and name HERE - loudly. */
    schedule(name: string, expression: string, fn: () => void | Promise<void>, options?: JobOptions): void;

    /** Registers a fixed-interval job (fixed DELAY between arms, not fixed rate). */
    every(name: string, intervalMs: number, fn: () => void | Promise<void>, options?: Pick<JobOptions, 'overlap'>): void;

    /** Registers a daily job at 'HH:MM' - sugar for `schedule(name, 'MM HH * * *')`. */
    at(name: string, timeOfDay: string, fn: () => void | Promise<void>, options?: JobOptions): void;

    /** Runs a job immediately (respecting its overlap policy). Failures report to onError. */
    runNow(name: string): Promise<void>;

    /** The job table - print it at boot, expose it on a health endpoint. */
    jobs(): JobInfo[];

    /** Re-arms every job after a stop(). Jobs auto-arm at registration; this is the restart. */
    start(): void;

    /**
     * Disarms every timer; with `drain` (default true) awaits in-flight runs up to the grace.
     *
     * Do NOT await this from inside a job: draining waits on the in-flight set, which
     * includes the caller, so the job awaits itself and only the grace timer ends it. A job
     * that needs to end the schedule should call `stop({ drain: false })`, or hand the stop
     * to the shutdown path that owns the scheduler.
     */
    stop(options?: { drain?: boolean; gracePeriodMs?: number }): Promise<void>;
}

/** @internal */
interface Job
{
    name: string;
    kind: 'cron' | 'every';
    fields: CronFields | null;
    intervalMs: number;
    timeZone: string | undefined;
    overlap: 'skip' | 'concurrent';
    fn: () => void | Promise<void>;
    timer: ReturnType<typeof setTimeout> | null;
    nextAt: number | null;
    /** The local wall-clock key of the last cron firing (dedupes the DST fall-back twin). */
    lastLocalKey: string | undefined;
    lastRun: Date | null;
    lastOutcome: 'ok' | 'error' | null;
    overlapsSkipped: number;
    running: number;
    inflight: Set<Promise<void>>;
}

/** setTimeout's ceiling; longer spans re-arm at the cap and recompute from the wall clock. */
const MAX_DELAY = 2_147_483_647;

/**
 * Creates a job scheduler over the cron expression engine. Register work with
 * {@link Scheduler.schedule} (cron), {@link Scheduler.every} (fixed interval), or
 * {@link Scheduler.at} (daily time); each job arms as it is registered and re-arms itself from
 * the wall clock after every run. Reach for it when work must run on a schedule inside a
 * long-lived process - a server, a worker - rather than an external cron daemon.
 *
 * @param options - Failure observer, lifecycle logger, and whether armed timers pin the process alive.
 * @returns A {@link Scheduler} for registering jobs, reading the table, and draining on shutdown.
 * @example
 * ```ts
 * const scheduler = createScheduler({ onError: (err, job) => report(err, job) });
 *
 * scheduler.schedule('digest', '0 8 * * 1', sendWeeklyDigest, { timeZone: 'Europe/Berlin' });
 * scheduler.every('heartbeat', 30_000, ping);
 * scheduler.at('backup', '02:30', runBackup);
 *
 * console.table(scheduler.jobs());
 * await scheduler.stop({ drain: true }); // on SIGTERM: disarm, await in-flight runs
 * ```
 */
export function createScheduler(options: SchedulerOptions = {}): Scheduler
{
    const jobs = new Map<string, Job>();
    let stopped = false;

    function report(error: unknown, jobName: string): void
    {
        try
        {
            options.onError?.(error, jobName);
        }
        catch
        {
            // The observer must never be able to break the scheduler.
        }
    }

    /**
     * One run as one work unit when an interceptor is wired. The wrap sits at the CALL
     * sites, never inside run's own promise chain and never around fire/arm; the per-call
     * closure supplies unit identity to the reporter. run() never rejects, so the
     * interceptor's report only ever carries the unit's own findings (a deadline). A
     * throwing interceptor is contained here: the run is what must not be lost.
     */
    function runUnit(job: Job): Promise<void>
    {
        const intercept = options.intercept;
        if (intercept === undefined)
        {
            return run(job);
        }
        // A holder, not a bare let: the only write is inside the closure, which flow
        // analysis would otherwise miss and read the flag as always-false at the catch site.
        const started = { ran: false };
        const unit = (): Promise<void> =>
        {
            started.ran = true;
            return run(job);
        };
        try
        {
            // The rejection arm guards a user interceptor whose returned promise rejects:
            // fire() void-discards this chain, so without it the rejection would land on
            // the process channel, and runNow would reject to its caller against its
            // report-to-onError contract.
            return Promise.resolve(intercept(unit, (error) => report(error, job.name)))
                .then(() => undefined, (error: unknown) => report(error, job.name));
        }
        catch (error)
        {
            report(error, job.name);
            // The run must not be lost - unless the throwing interceptor already started
            // it, in which case a fallback run would execute the job twice in one tick.
            return started.ran ? Promise.resolve() : run(job);
        }
    }

    /**
     * Visibility, isolated exactly like {@link report}. A logger call runs SYNCHRONOUSLY inside
     * a timer callback or a promise handler here, so an unguarded throw is an uncaughtException
     * or an unhandled rejection - the process dies for a log line, and the failure it was
     * describing is never reported.
     */
    function tell(level: 'debug' | 'warn' | 'error', message: string, fields: Record<string, unknown>): void
    {
        try
        {
            options.logger?.[level](message, fields);
        }
        catch
        {
            // Watching must never break the scheduler.
        }
    }

    /** Computes the job's next occurrence from the current wall clock. */
    function computeNext(job: Job): number
    {
        if (job.kind === 'every')
        {
            return Date.now() + job.intervalMs;
        }
        return nextOccurrence(job.fields as CronFields, Date.now(), job.timeZone, job.lastLocalKey);
    }

    function arm(job: Job): void
    {
        if (stopped)
        {
            return;
        }
        job.nextAt = computeNext(job);
        armTimerTo(job);
    }

    /** Sets the single timeout toward job.nextAt, clamped; re-checks the clock on fire. */
    function armTimerTo(job: Job): void
    {
        const delay = Math.min(Math.max(0, (job.nextAt as number) - Date.now()), MAX_DELAY);
        job.timer = setTimeout(() => fire(job), delay);
        if (options.pin !== true)
        {
            (job.timer as { unref?: () => void }).unref?.();
        }
    }

    function fire(job: Job): void
    {
        job.timer = null;
        if (stopped)
        {
            return;
        }
        // A clamped long span (or a backwards clock jump) can fire before the occurrence:
        // re-arm toward it without running. Occurrences MISSED while asleep are skipped by
        // construction - the next arm computes from the wall clock, never replays a backlog.
        if (job.nextAt !== null && Date.now() < job.nextAt - 500)
        {
            armTimerTo(job);
            return;
        }
        if (job.kind === 'cron' && job.nextAt !== null)
        {
            job.lastLocalKey = localKeyOf(job.timeZone, job.nextAt);
        }
        if (job.running > 0 && job.overlap === 'skip')
        {
            job.overlapsSkipped++;
            tell('warn', 'cron overlap skipped', { job: job.name, skipped: job.overlapsSkipped });
        }
        else
        {
            // Deliberately not awaited: run() handles both outcomes internally (it can
            // never reject) and registers itself in job.inflight for stop({ drain }).
            void runUnit(job);
        }
        arm(job);
    }

    /** Executes one run, isolating failures and tracking the in-flight set for drain. */
    function run(job: Job): Promise<void>
    {
        job.running++;
        job.lastRun = new Date();
        const startedAt = performance.now();
        tell('debug', 'cron run', { job: job.name });
        const promise = Promise.resolve()
            .then(() => job.fn())
            .then(
                () =>
                {
                    job.lastOutcome = 'ok';
                    tell('debug', 'cron ok', { job: job.name, durationMs: Math.round((performance.now() - startedAt) * 100) / 100 });
                },
                (error: unknown) =>
                {
                    job.lastOutcome = 'error';
                    // The observer runs BEFORE the log line: reporting a failure is the
                    // scheduler's contract, describing it is a convenience.
                    report(error, job.name);
                    tell('error', 'cron failed', { job: job.name, durationMs: Math.round((performance.now() - startedAt) * 100) / 100, error });
                }
            )
            .finally(() =>
            {
                job.running--;
                job.inflight.delete(promise);
            });
        job.inflight.add(promise);
        return promise;
    }

    function register(job: Job): void
    {
        if (jobs.has(job.name))
        {
            throw new Error(`Scheduler already has a job named "${ job.name }".`);
        }
        // Validate that the schedule can actually produce an occurrence - a never-matching
        // expression (e.g. "0 0 31 2 *") fails HERE, at the boot, with its name attached.
        computeNext(job);
        jobs.set(job.name, job);
        arm(job);
    }

    return {
        schedule(name, expression, fn, jobOptions = {}): void
        {
            if (jobOptions.timeZone !== undefined)
            {
                assertTimeZone(jobOptions.timeZone);
            }
            register({
                name,
                kind: 'cron',
                fields: parseExpression(expression),
                intervalMs: 0,
                timeZone: jobOptions.timeZone,
                overlap: jobOptions.overlap ?? 'skip',
                fn,
                timer: null,
                nextAt: null,
                lastLocalKey: undefined,
                lastRun: null,
                lastOutcome: null,
                overlapsSkipped: 0,
                running: 0,
                inflight: new Set()
            });
        },

        every(name, intervalMs, fn, jobOptions = {}): void
        {
            if (!Number.isInteger(intervalMs) || intervalMs <= 0)
            {
                throw new Error(`Job "${ name }": every() needs a positive integer interval, got ${ intervalMs }.`);
            }
            register({
                name,
                kind: 'every',
                fields: null,
                intervalMs,
                timeZone: undefined,
                overlap: jobOptions.overlap ?? 'skip',
                fn,
                timer: null,
                nextAt: null,
                lastLocalKey: undefined,
                lastRun: null,
                lastOutcome: null,
                overlapsSkipped: 0,
                running: 0,
                inflight: new Set()
            });
        },

        at(name, timeOfDay, fn, jobOptions = {}): void
        {
            const match = timeOfDay.match(/^(\d{1,2}):(\d{2})$/);
            if (!match || Number(match[1]) > 23 || Number(match[2]) > 59)
            {
                throw new Error(`Job "${ name }": at() needs 'HH:MM' (00:00-23:59), got "${ timeOfDay }".`);
            }
            this.schedule(name, `${ Number(match[2]) } ${ Number(match[1]) } * * *`, fn, jobOptions);
        },

        async runNow(name): Promise<void>
        {
            const job = jobs.get(name);
            if (job === undefined)
            {
                throw new Error(`Scheduler has no job named "${ name }".`);
            }
            if (job.running > 0 && job.overlap === 'skip')
            {
                job.overlapsSkipped++;
                tell('warn', 'cron overlap skipped', { job: job.name, skipped: job.overlapsSkipped });
                return;
            }
            await runUnit(job);
        },

        jobs(): JobInfo[]
        {
            return [...jobs.values()].map((job) => ({
                name: job.name,
                expression: job.kind === 'every' ? `every ${ job.intervalMs }ms` : (job.fields as CronFields).source,
                timeZone: job.timeZone,
                nextRun: job.nextAt !== null && job.timer !== null ? new Date(job.nextAt) : null,
                lastRun: job.lastRun,
                lastOutcome: job.lastOutcome,
                overlapsSkipped: job.overlapsSkipped,
                running: job.running
            }));
        },

        start(): void
        {
            if (!stopped)
            {
                return;
            }
            stopped = false;
            for (const job of jobs.values())
            {
                arm(job);
            }
        },

        async stop({ drain = true, gracePeriodMs = 10_000 } = {}): Promise<void>
        {
            stopped = true;
            const pending: Promise<void>[] = [];
            for (const job of jobs.values())
            {
                if (job.timer !== null)
                {
                    clearTimeout(job.timer);
                    job.timer = null;
                }
                if (drain)
                {
                    pending.push(...job.inflight);
                }
            }
            if (pending.length > 0)
            {
                await Promise.race([
                    Promise.allSettled(pending).then(() => undefined),
                    new Promise<void>((resolve) =>
                    {
                        const cap = setTimeout(resolve, gracePeriodMs);
                        (cap as { unref?: () => void }).unref?.();
                    })
                ]);
            }
        }
    };
}
