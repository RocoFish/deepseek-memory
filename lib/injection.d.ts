import { type RenderedMemory, type TierView } from './prompt.ts';
import type { MemoryRuntime } from './runtime.ts';
import type { MemoryTier } from './store.ts';
/** Human labels shared by prompt injection and diagnostics. */
export declare const TIER_LABELS: Record<MemoryTier, string>;
/** Options for building the effective tier views. */
export interface EffectiveTierViewOptions {
    /**
     * Treat every stored personal-topic subject as in play. Used by the
     * consolidator, whose prompt must show every live fact or it will duplicate
     * cards it cannot see.
     */
    readonly includeAllPersonalTopics?: boolean;
}
/** Build the same effective views used for prompt injection and consolidation. */
export declare function effectiveTierViews(runtime: MemoryRuntime, projectDir?: string | null, now?: number, options?: EffectiveTierViewOptions): TierView[];
/** Render injection output and expose the views it selected from. */
export declare function renderInjection(runtime: MemoryRuntime, projectDir?: string | null, budgetChars?: number, now?: number): {
    views: TierView[];
    rendered: RenderedMemory;
};
