/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * The framework renders in one of three modes, read at the top of h() and every
 * control-flow component to decide how output is materialised:
 *
 *   'dom'     - the default. Build real DOM and wire live effects.
 *   'string'  - SSR. Emit HTML: no document, and no live effects, so a reactive getter is
 *               read exactly once.
 *   'hydrate' - client adoption of server HTML. Walk the existing nodes and attach
 *               listeners and effects in place rather than creating anything.
 *
 * The mode lives here, beneath both the renderer and the component layer, because both
 * must read it and the component layer does not depend on the renderer.
 *
 * It is a stack so it nests and resets correctly: runInMode pushes on entry and pops in a
 * finally, so a render that throws can never leak a non-'dom' mode into the next call -
 * essential in a long-lived server process serving many requests.
 */

import type { StreamSession } from './stream-session.ts';
import { withStreamSeedWindow } from './stream-seeds.ts';

/** The active rendering strategy. See the module header for each mode's semantics. */
export type RenderMode = 'dom' | 'string' | 'hydrate';

/**
 * One entry of the render-context stack: the mode plus the render-scoped flags riding with
 * it. Markers are part of the entry rather than a separate mutable global, so a render that
 * throws cannot leak marker state into the next request, and backing this stack with
 * per-async-context storage later would be a change to one accessor rather than a hunt for
 * scattered globals.
 */
interface ModeFrame
{
    mode: RenderMode;
    markers: boolean;
    session: StreamSession | null;
}

/** Empty means 'dom' with no markers. */
const frames: ModeFrame[] = [];

/**
 * One client adoption of a server-rendered tree.
 *
 * The stack above is exception-safe but SYNCHRONOUS, which is the right lifetime for a
 * serialization window and the wrong one for hydration: adoption can be outstanding after
 * the entry call returns. `<Routes>` is the case that proves it - a route whose chunk has
 * not landed claims nothing on its first effect run, and the re-run that finally adopts is
 * scheduled by the reactive system, long after hydrate()'s frame was popped. The re-run
 * then saw 'dom', built fresh DOM instead of an adoption descriptor, and left the server's
 * markup in place but wired to nothing.
 *
 * So a pass is an object with an explicit lifetime rather than a stack entry. It is OPEN
 * while adoption is still owed and terminal once it is not; a computation created during
 * an open pass re-enters it on re-run through {@link runInPass}, and once the pass closes those
 * same re-runs correctly see 'dom' again - adoption happens once, and later navigations
 * are ordinary DOM swaps.
 *
 * `pending` is what keeps an open pass from closing at the end of the synchronous window:
 * any site that must finish adopting later takes a {@link deferHydration} ticket first. The
 * window holds one itself, so a ticket given back while the page is still being adopted does
 * not close the pass under the rest of the walk.
 *
 * @internal
 */
export interface HydrationPass
{
    /** False once adoption is finished or has failed; a closed pass is never re-entered. */
    open: boolean;

    /** Outstanding tickets, the entry window's included. The pass cannot close above zero. */
    pending: number;

    /** What a part of a page holds of the pass around it, which stays open until the part is done. */
    outer: HydrationTicket | null;

    /**
     * Gets what goes wrong during adoption, at once or in a range that adopts later. When it throws,
     * the ranges that still wait go on waiting.
     */
    onFailure: (error: unknown) => void;
    /** Runs after each walk of the pass. Effects the walk has queued are still to run then. */
    onAdopted?: () => void;
    /** Development diagnostics run after the last deferred range finishes. */
    onComplete?: () => void;
}

/** Says that a range still owes adoption. @internal */
export interface HydrationTicket
{
    pass: HydrationPass;
    /** Idempotent. It settles the pass when the last ticket goes. */
    release: () => void;
}

/** The pass being adopted right now, or null outside one. @internal */
let activePass: HydrationPass | null = null;

/**
 * The active pass, but only while it is still open. A closed pass is deliberately
 * indistinguishable from no pass, so a captured reference cannot resurrect adoption.
 */
function currentHydrationPass(): HydrationPass | null
{
    return activePass !== null && activePass.open ? activePass : null;
}

/**
 * Opens a pass, with one ticket for the entry window. The caller drives it with
 * {@link runInPass} and gives that ticket back with {@link settleHydrationPass}.
 *
 * @internal
 * @param onFailure - Handles what goes wrong during adoption.
 * @param outer - For a part that recovers on its own: a {@link deferHydration} ticket of its page.
 */
export function beginHydrationPass(onFailure: (error: unknown) => void, outer: HydrationTicket | null = null): HydrationPass
{
    return { open: true, pending: 1, outer, onFailure };
}

/** Ends a pass, which adopts nothing from then on. @internal */
export function closeHydrationPass(pass: HydrationPass): void
{
    pass.open = false;
    pass.outer?.release();
}

/**
 * Runs `fn` inside `pass` with 'hydrate' active. This is the re-entry point: the initial
 * window and every later resumption of the same pass go through here, so they are the same
 * code path rather than two that must be kept in step.
 *
 * A throw is routed to the pass's handler.
 *
 * @internal
 * @returns `fn`'s value, or undefined when the handler absorbed a throw.
 */
export function runInPass<T>(pass: HydrationPass, fn: () => T): T | undefined
{
    const previous = activePass;
    activePass = pass;
    try
    {
        return runInMode('hydrate', fn);
    }
    catch (error)
    {
        pass.onFailure(error);
        return undefined;
    }
    finally
    {
        activePass = previous;
        pass.onAdopted?.();
    }
}

/**
 * Whether the pass that is adopting right now, or one around it, has been closed under it: something
 * else was mounted in the container, and the nodes ahead are not this pass's to claim.
 *
 * @internal
 */
export function adoptionEnded(): boolean
{
    let pass = isHydrating() ? activePass : null;
    while (pass?.open === true)
    {
        pass = pass.outer?.pass ?? null;
    }
    return pass !== null;
}

/**
 * Takes a ticket saying "this region still owes adoption", keeping the pass open past the
 * end of the synchronous window and handing back the pass to resume under.
 *
 * The ticket holder is the ONLY code allowed to resume. An earlier version of this let
 * every computation born during the pass re-enter it, which is wrong in the other
 * direction: a `<Show>` that had already adopted its range re-ran while an unrelated route
 * was still waiting for its chunk, re-entered 'hydrate', and tried to adopt the same server
 * nodes twice. Authority to adopt belongs to whoever still owes adoption, not to everyone
 * who happened to be created while adoption was in progress.
 *
 * Call `release` once the region is adopted or abandoned; it is idempotent, and settles the
 * pass when the last ticket goes.
 *
 * @internal
 * @returns The pass and its release, or null when called outside an open pass.
 */
export function deferHydration(): HydrationTicket | null
{
    const pass = currentHydrationPass();
    if (pass === null)
    {
        return null;
    }

    pass.pending += 1;
    let released = false;
    return {
        pass,
        release: (): void =>
        {
            if (released)
            {
                return;
            }
            released = true;
            settleHydrationPass(pass);
        }
    };
}

/**
 * Gives a ticket back and closes the pass if nothing is outstanding. Called at the end of the
 * entry window and as each ticket is released, so whichever finishes last is the one that
 * closes it.
 *
 * @internal
 */
export function settleHydrationPass(pass: HydrationPass): void
{
    pass.pending -= 1;
    if (pass.open && pass.pending === 0)
    {
        closeHydrationPass(pass);
        pass.onComplete?.();
    }
}

/**
 * Whether hydration markers are active for this render: true only inside a
 * `runInMode('string', fn, { markers: true })` window. Read by the SSR serializers when
 * emitting hole and control-flow comment anchors.
 *
 * @internal
 */
export function ssrMarkersActive(): boolean
{
    return frames[frames.length - 1]?.markers ?? false;
}

/**
 * The streaming session of the current render window, or null for a buffered or client
 * render. Every serialization window is synchronous, so the session rides the frame stack
 * and needs no per-async-context storage.
 *
 * @internal
 */
export function currentStreamSession(): StreamSession | null
{
    return frames[frames.length - 1]?.session ?? null;
}

/** Options for {@link runInMode}. */
export interface RunInModeOptions
{
    /**
     * Emit hydration markers - hole anchors and control-flow ranges - while serializing.
     * Only meaningful in `'string'` mode. Omitted, it inherits the enclosing frame's
     * setting, so a nested mode switch inside one render keeps that render's choice; false
     * at the top level.
     */
    markers?: boolean;

    /**
     * The streaming session this window serializes under. Like `markers`, an omitted value
     * inherits the enclosing frame's; null at the top level.
     */
    session?: StreamSession | null;
}

/**
 * The active render mode, and 'dom' outside every {@link runInMode} call.
 *
 * Meaningful only during a render. Do not cache it across an async boundary, where the mode
 * that was active has since been popped. Application logic should not branch on it at all.
 *
 * @returns The active {@link RenderMode}.
 * @example
 * getRenderMode();                            // 'dom'
 * runInMode('string', () => getRenderMode()); // 'string'
 *
 * @see {@link runInMode}
 */
export function getRenderMode(): RenderMode
{
    return frames[frames.length - 1]?.mode ?? 'dom';
}

/**
 * Whether the framework is currently emitting an HTML string, which is the SSR path.
 *
 * @returns True when the active mode is `'string'`.
 */
export function isStringMode(): boolean
{
    return getRenderMode() === 'string';
}

/**
 * Whether the framework is currently adopting server-rendered DOM.
 *
 * @returns True when the active mode is `'hydrate'`.
 */
export function isHydrating(): boolean
{
    return getRenderMode() === 'hydrate';
}

/**
 * Runs `fn` with `mode` active, restoring the previous mode afterwards even if `fn` throws.
 * This is the only sanctioned way to enter a non-'dom' mode: the exception safety is what
 * stops a failed render from leaving a server stuck in `'string'` mode for the next request.
 *
 * Nesting is safe - the inner pop restores the outer mode.
 *
 * @typeParam T - `fn`'s return type.
 * @param mode - Active for the duration of `fn`.
 * @param fn - The work to run.
 * @param options - Render-scoped flags for this window.
 * @param options.markers - Emit hydration markers while serializing. Inherits the enclosing
 *                          frame when omitted.
 * @param options.session - The streaming session to serialize under. Inherits the enclosing
 *                          frame when omitted.
 * @returns Whatever `fn` returns.
 * @example
 * const html = runInMode('string', () => (App({}) as unknown as SSRNode).html, { markers: true });
 *
 * @see {@link getRenderMode}
 */
export function runInMode<T>(mode: RenderMode, fn: () => T, options?: RunInModeOptions): T
{
    frames.push({
        mode,
        markers: options?.markers ?? ssrMarkersActive(),
        session: options?.session !== undefined ? options.session : currentStreamSession()
    });

    try
    {
        return mode === 'hydrate'
            ? withStreamSeedWindow(fn, work => runInMode('dom', work))
            : fn();
    }
    finally
    {
        frames.pop();
    }
}
