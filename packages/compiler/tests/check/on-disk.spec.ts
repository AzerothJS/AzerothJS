// @vitest-environment node
//
// The harness the component specs share reads what they rely on: the DOM's types and the live azerothjs types, under the
// specs' own config and under the workspace's. A row that expects no error would pass without them.
import { describe, expect, it } from 'vitest';

import { OnDisk, STRICT, WORKSPACE } from './on-disk.ts';

const LIST = 'export default component List()\n{\n    const items = [1, 2];\n    <For each={ items } let={ item }><p>{ item }</p></For>\n}\n';
const BOX = 'export default component Box()\n{\n    const text: string = <p>x</p>;\n    <p>{ text }</p>\n}\n';

describe.each([['the specs\' config', STRICT], ['the workspace\'s config', WORKSPACE]])('a component on disk under %s', (_label, config) =>
{
    const project = new OnDisk(config);

    it('is checked against the azerothjs types', () =>
    {
        // Only the real props of <For> require a key.
        expect(project.check('List.azeroth', LIST).filter(({ code }) => code === 2741).map(({ message }) => message)).toEqual([expect.stringContaining("Property 'key' is missing in type")]);
    });

    it('is checked against the DOM\'s types', () =>
    {
        expect(project.check('Box.azeroth', BOX).filter(({ code }) => typeof code === 'number').map(({ message }) => message)).toEqual(["Type 'HTMLElement' is not assignable to type 'string'."]);
    });

    it('replaces the component of the row before it', () =>
    {
        project.check('Box.azeroth', BOX);
        expect(project.check('List.azeroth', LIST).length).toBeGreaterThan(0);
        expect(() => project.check('Card.d.azeroth', BOX)).toThrow('the pass checked nothing, not Card.d.azeroth');
    });
});
