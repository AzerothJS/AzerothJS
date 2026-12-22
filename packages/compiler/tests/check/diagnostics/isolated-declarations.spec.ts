// @vitest-environment node
//
// Regression: a real tsconfig with `isolatedDeclarations: true` must not leak into the `.azeroth`
// projection. The projection lowers each `export`ed component to an inference-typed function with no
// written return type (the compiler owns the render return), so under isolatedDeclarations TypeScript
// asks for one - a diagnostic the author can neither act on nor should. The check runs with `noEmit`, so the
// declaration-emit constraint is moot there; it is overridden off for the whole program. This pins
// that the override holds AND that ordinary diagnostics still flow under the same config.

import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import { OnDisk } from '../on-disk.ts';

const project = new OnDisk(fileURLToPath(new URL('./fixtures/tsconfig.isolated.json', import.meta.url)).replace(/\\/g, '/'));

describe('isolatedDeclarations does not leak into the .azeroth projection', () =>
{
    it('an exported component produces no error under isolatedDeclarations: true', { timeout: 30000 }, () =>
    {
        // The export is what shows it: TypeScript 7 places the component's own error on the projection's text.
        const src = 'export const started = Date.now();\nexport default component SignIn(props: { onGo: () => void })\n'
            + '{\n    state email = \'\';\n    <button onClick={ props.onGo }>{ email }</button>\n}\n';
        // Every code of TypeScript's: which of the 9xxx family it reports differs by version.
        expect(project.check('IsoOk.azeroth', src).filter(d => typeof d.code === 'number')).toEqual([]);
    });

    it('still reports genuine authoring diagnostics under the same config (not globally silenced)', { timeout: 30000 }, () =>
    {
        const src = 'export default component A\n{\n    state c = 0 with { notAnOption: 1 };\n    <p>{ c }</p>\n}\n';
        const unknown = project.check('IsoLive.azeroth', src).find(d => d.code === 'azeroth/unknown-option');
        expect(unknown?.message).toContain('notAnOption');
    });

    it('still reports genuine TypeScript type errors under the same config (only the 9xxx family is off)', { timeout: 30000 }, () =>
    {
        // A non-function event handler is TS 1360, surfaced as a handler error. Disabling
        // isolatedDeclarations must not touch it: isolatedDeclarations only ADDS the 9006-9037
        // family, never removes a type-safety diagnostic.
        const src = 'export default component A\n{\n    <button onClick={ 5 }>x</button>\n}\n';
        const handler = project.check('IsoType.azeroth', src).find(d => d.code === 1360);
        expect(handler?.message).toContain('Event handler must be a function');
    });
});
