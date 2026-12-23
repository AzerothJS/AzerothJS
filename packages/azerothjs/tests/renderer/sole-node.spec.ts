// @vitest-environment node
//
// What a place for exactly one element takes out of what it is handed.
import { describe, expect, it } from 'vitest';
import { createEffect, createRoot, createSignal } from 'azerothjs';
import { soleNode } from '../../src/renderer/sole-node.ts';

const node = { a: 1 }, other = { b: 2 };

describe('soleNode', () =>
{
    it.each<[string, unknown, unknown]>([
        ['a node', node, node],
        ['a getter', () => node, node],
        ['a list of one', [node], node],
        ['a list with the hole of a provider', [() => node], node],
        ['the same in another', () => [() => [() => node]], node],
        ['a list of two', [node, other], [node, other]],
        ['a hole that shows two', [() => [node, other]], [node, other]],
        ['an empty list', [], []],
        ['nothing', null, null]
    ])('of %s', (_what, given, taken) =>
    {
        expect(soleNode(given)).toEqual(taken);
    });

    it('subscribes nobody to what it reads', () =>
    {
        const [n, setN] = createSignal(1);
        const read: unknown[] = [];
        createRoot(() => createEffect(() => void read.push(soleNode([() => n()]))));
        setN(2);
        expect(read).toEqual([1]);
    });
});
