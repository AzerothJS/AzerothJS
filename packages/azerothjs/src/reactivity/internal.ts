/**
 * Copyright (c) 2026 AzerothJS.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * Framework plumbing, not application API: the machinery the framework's own packages share
 * across package boundaries - SSR child serialization, the hydration adoption protocol, the
 * store-scope adapter seam, and the test-only subscriber probe.
 *
 * These symbols may change in ANY release without a major bump; the semver contract covers
 * the "." entry alone. If application code needs something here, that is a missing public
 * API - open an issue rather than importing this path.
 */

// The thunk-chain unwrap every "call while it is a function" site shares.
export { resolveThunks } from './resolve-thunks.ts';

// SSR serialization shared by every control-flow serializer.
export { serializeChild, wrapContentsAnchored } from './ssr.ts';

// The hydration adoption protocol (descriptor nodes, the cursor, the mismatch error).
export {
    isHydrationNode,
    placed,
    hydrationNode,
    transferCarriedSymbols,
    HydrationCursor,
    HydrationMismatchError,
    assertAdopting,
    isImpliedTbody
} from './hydration.ts';
export type { HydrationNode } from './hydration.ts';

// Adapter seam: async-context-backed store scoping (@azerothjs/http's request root).
export { setStoreScopeResolver, runInExistingStoreScope, getStoreScope } from './store-scope.ts';

// Streaming SSR: the per-render session (rides the mode frame) and its hydrate-side seeds.
export { currentStreamSession, beginHydrationPass, runInPass, settleHydrationPass, closeHydrationPass, deferHydration } from './render-mode.ts';
export type { HydrationPass } from './render-mode.ts';
export { StreamSession } from './stream-session.ts';
export type { PendingBoundary, ServerFetch } from './stream-session.ts';
export { seedBoundary, warnUnclaimedSeeds } from './stream-seeds.ts';
export type { StreamSeed } from './stream-seeds.ts';

// Test probe: live subscriber count for leak assertions (@azerothjs/testing's leakGuard).
export { subscriberCount } from './create-signal.ts';
