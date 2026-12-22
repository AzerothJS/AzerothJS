// @vitest-environment node
//
// The DRIFT GUARD for the `with { ... }` option allowlist. The azeroth/unknown-option
// diagnostic reads ONE hand-maintained table - KEYWORD_OPTIONS in keyword-options.ts - but
// each keyword's REAL options are the fields of the runtime option type it lowers to. When a
// runtime option is added or renamed without updating the table, the build and azeroth-tsc report a
// FALSE "unknown option" error (this is exactly how `schema` on `form`, and the defer->skipInitial /
// timeout->delay renames, slipped out of sync).
//
// This spec pins the two sides together. For each keyword whose `with { }` clause maps 1:1 onto
// an options interface, `expectTypeOf` asserts the EXPECTED key set equals that interface's keys
// (so adding a runtime option fails the type check here), and a runtime assertion checks the
// allowlist names equal that same expected set (so the table drifting fails too). A resource's
// `source` is a call argument rather than an option, so its set is the interface's keys and that.
import { describe, it, expect, expectTypeOf } from 'vitest';
import { KEYWORD_OPTIONS } from '../../../src/keyword-options.ts';
import type { SignalOptions, EffectOptions, SelectorOptions, DeferredOptions, OnOptions, StoreOptions, FormConfig, FieldArrayConfig, ResourceOptions, StreamOptions } from 'azerothjs';

/** The option names the allowlist offers for a keyword. */
function allowed(keyword: string): Set<string>
{
    return new Set(KEYWORD_OPTIONS[keyword] ?? []);
}

describe('KEYWORD_OPTIONS matches the runtime option surface', () =>
{
    it('state / derived == keyof SignalOptions', () =>
    {
        expectTypeOf<'equals' | 'name'>().toEqualTypeOf<keyof SignalOptions<unknown>>();
        expect(allowed('state')).toEqual(new Set(['equals', 'name']));
        expect(allowed('derived')).toEqual(new Set(['equals', 'name']));
    });

    it('effect == keyof EffectOptions', () =>
    {
        expectTypeOf<'name'>().toEqualTypeOf<keyof EffectOptions>();
        expect(allowed('effect')).toEqual(new Set(['name']));
    });

    it('deferred == keyof DeferredOptions (delay, not timeout)', () =>
    {
        expectTypeOf<'delay' | 'name'>().toEqualTypeOf<keyof DeferredOptions>();
        expect(allowed('deferred')).toEqual(new Set(['delay', 'name']));
    });

    it('watch (effect deps) == keyof OnOptions (skipInitial, not defer)', () =>
    {
        expectTypeOf<'skipInitial' | 'name'>().toEqualTypeOf<keyof OnOptions>();
        expect(allowed('watch')).toEqual(new Set(['skipInitial', 'name']));
    });

    it('store == keyof StoreOptions', () =>
    {
        expectTypeOf<'name'>().toEqualTypeOf<keyof StoreOptions>();
        expect(allowed('store')).toEqual(new Set(['name']));
    });

    it('selector == keyof SelectorOptions', () =>
    {
        expectTypeOf<'equals' | 'name'>().toEqualTypeOf<keyof SelectorOptions<unknown>>();
        expect(allowed('selector')).toEqual(new Set(['equals', 'name']));
    });

    it('form == keyof FormConfig, INCLUDING schema', () =>
    {
        expectTypeOf<'initial' | 'validate' | 'schema' | 'validateForm' | 'validateAsync' | 'asyncDebounceMs' | 'onSubmit' | 'name'>()
            .toEqualTypeOf<keyof FormConfig<Record<string, unknown>>>();
        expect(allowed('form')).toEqual(new Set(['initial', 'validate', 'schema', 'validateForm', 'validateAsync', 'asyncDebounceMs', 'onSubmit', 'name']));
        // The regression that started this: `schema` must be allowed on `form`.
        expect(allowed('form').has('schema')).toBe(true);
    });

    it('form[] == keyof FieldArrayConfig but its blank row, the declared value', () =>
    {
        expectTypeOf<'initial' | 'validate' | 'validateForm' | 'validateAsync' | 'asyncDebounceMs' | 'validateArray' | 'name'>()
            .toEqualTypeOf<Exclude<keyof FieldArrayConfig<Record<string, unknown>>, 'blank'>>();
        expect(allowed('form[]')).toEqual(new Set(['initial', 'validate', 'validateForm', 'validateAsync', 'asyncDebounceMs', 'validateArray', 'name']));
    });

    it('resource == source and keyof ResourceOptions, its seeds included', () =>
    {
        expectTypeOf<'equals' | 'initialValue' | 'initialError' | 'name'>().toEqualTypeOf<keyof ResourceOptions<unknown>>();
        expect(allowed('resource')).toEqual(new Set(['source', 'equals', 'initialValue', 'initialError', 'name']));
    });

    it('stream == keyof StreamOptions but its fetcher, the declared value', () =>
    {
        expectTypeOf<'source' | 'equals' | 'parse' | 'initial' | 'name'>().toEqualTypeOf<Exclude<keyof StreamOptions, 'fetcher'>>();
        expect(allowed('stream')).toEqual(new Set(['source', 'equals', 'parse', 'initial', 'name']));
    });
});
