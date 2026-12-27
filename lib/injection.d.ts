import { type RenderedMemory, type TierView } from './prompt.ts';
import type { MemoryRuntime } from './runtime.ts';
import type { MemoryTier } from './store.ts';
/** Human labels shared by prompt injection and diagnostics. */
export declare const TIER_LABELS: Record<MemoryTier, string>;
/** Build the same effective views used for prompt injection. */
export declare function effectiveTierViews(runtime: MemoryRuntime, projectDir?: string | null, now?: number): TierView[];
/** Render injection output and expose the views it selected from. */
export declare function renderInjection(runtime: MemoryRuntime, projectDir?: string | null, budgetChars?: number, now?: number): {
    views: TierView[];
    rendered: RenderedMemory;
};
