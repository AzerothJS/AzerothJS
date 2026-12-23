// @vitest-environment happy-dom
//
// `muted` on a sound. In a browser the attribute mutes an element only until something sets the property, and in Chromium
// only as the element is created. happy-dom reads the attribute every time, so the property is replaced here by one that
// remembers what it was given: a writer that sets the attribute alone is seen.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRef, createSignal, h, hydrate, renderToString } from 'azerothjs';

const given: unknown[] = [];

beforeEach(() =>
{
    given.length = 0;
    vi.spyOn(HTMLMediaElement.prototype, 'muted', 'set').mockImplementation((value) =>
    {
        given.push(value);
    });
});

/** The attribute, and what the property was given since the last look. */
function said(el: Element): [attribute: string | null, given: unknown[]]
{
    return [el.getAttribute('muted'), given.splice(0)];
}

/** The page `served` makes, hydrated as `app`. */
function adopt(served: () => HTMLElement, app: () => HTMLElement = served): Element
{
    const host = document.createElement('div');
    host.innerHTML = renderToString(served);
    given.length = 0;
    hydrate(app, host);
    return host.firstElementChild as Element;
}

describe('muted on a video or an audio element', () =>
{
    it('is written as the attribute and as the property', () =>
    {
        expect(said(h('video', { muted: true }))).toEqual(['', [true]]);
        expect(said(h('audio', { muted: '' }))).toEqual(['', [true]]);
        // A new one has its sound on.
        expect(said(h('audio', { muted: 0 }))).toEqual([null, []]);
        expect(renderToString(() => h('video', { muted: true }))).toBe('<video muted=""></video>');
    });

    it('follows a bound value both ways', () =>
    {
        const [quiet, setQuiet] = createSignal(true);
        const video = h('video', { muted: () => quiet() });
        expect(said(video)).toEqual(['', [true]]);
        setQuiet(false);
        expect(said(video)).toEqual([null, [false]]);
        setQuiet(true);
        expect(said(video)).toEqual(['', [true]]);
    });

    it('leaves the sound as the person has switched it while the value is the same', () =>
    {
        for (const [make, how] of [[(app: () => HTMLElement): Element => app(), 'built'], [adopt, 'hydrated']] as const)
        {
            const [user, setUser] = createSignal({ muted: true, seen: 0 });
            const video = make(() => h('video', { muted: () => user().muted }));
            given.length = 0;
            setUser({ muted: true, seen: 1 });
            expect(said(video), how).toEqual(['', []]);
            setUser({ muted: false, seen: 1 });
            expect(said(video), how).toEqual([null, [false]]);
            setUser({ muted: false, seen: 2 });
            expect(said(video), how).toEqual([null, []]);
        }
    });

    it('is the attribute alone on an element without that property', () =>
    {
        for (const tag of ['div', 'x-player', 'svg'])
        {
            const el = h(tag, { muted: true });
            expect([el.getAttribute('muted'), 'muted' in el]).toEqual(['', false]);
        }
    });

    it('leaves the sound as it is at hydration where the server wrote the right attribute', () =>
    {
        // The parser has muted the element, and the person may have switched the sound by now.
        for (const muted of [true, false])
        {
            expect(said(adopt(() => h('video', { muted })))).toEqual([muted ? '' : null, []]);
            expect(said(adopt(() => h('video', { muted: () => muted })))).toEqual([muted ? '' : null, []]);
            expect(said(adopt(() => h('video', { muted, ref: createRef<HTMLElement>(), onPlay: () => undefined })))).toEqual([muted ? '' : null, []]);
        }
    });

    it('sets a served sound right that was served otherwise, and follows an update after hydration', () =>
    {
        expect(said(adopt(() => h('video', { muted: true }), () => h('video', { muted: false })))).toEqual([null, [false]]);

        const [quiet, setQuiet] = createSignal(true);
        const video = adopt(() => h('video', { muted: () => quiet() }));
        expect(said(video)).toEqual(['', []]);
        setQuiet(false);
        expect(said(video)).toEqual([null, [false]]);
        setQuiet(true);
        expect(said(video)).toEqual(['', [true]]);
    });
});
