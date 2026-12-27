/**
 * The injected memory section.
 *
 * This is a `systemPrompt` section whose `text` is a *provider*, so it is
 * recomputed at every assembly. That matters: a durable injected message would
 * leave a stale snapshot in session history and keep being replayed after the
 * underlying memory changed, while a provider cannot drift.
 *
 * The section is also deliberately honest about what it is. Memory entries are
 * notes written in earlier sessions; the model must not treat them as current
 * instructions, and it must know which tier said what so it can weight a
 * project convention against a personal preference.
 *
 * @module deepseek-memory/prompt
 */
import type { MemoryEntry, MemoryTier } from './store.ts';
/** Section placement. Late enough to follow harness guidance, early enough to precede tool schemas. */
export declare const MEMORY_SECTION_ORDER = 60;
/** The stable section name. A duplicate registration throws, so it must be unique. */
export declare const MEMORY_SECTION = "memory";
/** One tier's contribution to an assembly. */
export interface TierView {
    readonly tier: MemoryTier;
    /** A short human label for the tier, used as the section heading. */
    readonly label: string;
    readonly entries: readonly MemoryEntry[];
}
/** What the injector rendered, for tests and for the stats tool. */
export interface RenderedMemory {
    /** The complete section text, empty when there is nothing worth injecting. */
    readonly text: string;
    /** Entries that made it inside the budget, in injection order. */
    readonly injected: readonly MemoryEntry[];
    /** Entries dropped because the budget ran out. */
    readonly omitted: number;
    /** Whether the budget forced any omission. */
    readonly truncated: boolean;
    /** Injected entries older than the configured TTL. */
    readonly stale: number;
    /** Injected non-user-confirmed entries whose text reads like an instruction. */
    readonly instructionLike: number;
    /** Injected entries whose text was hard-truncated to fit the budget. */
    readonly truncatedEntries: number;
    /** Per-tier count of injected entries whose text was truncated. */
    readonly truncatedByTier: Readonly<Record<MemoryTier, number>>;
    /** Per-tier count of entries that could not fit even as a minimal truncated line. */
    readonly overBudgetByTier: Readonly<Record<MemoryTier, number>>;
}
/** Optional read-side risk assessment for one render. */
export interface RenderMemoryOptions {
    /** Clock used for staleness checks, epoch ms. */
    readonly now?: number;
    /** TTL in days, or per-tier TTLs; `0` or absent disables staleness marking. */
    readonly staleAfterDays?: number | Readonly<Record<MemoryTier, number>>;
    /** Mark and demote non-user-confirmed entries that read like instructions. */
    readonly assessInstructionRisk?: boolean;
}
/**
 * Render the memory section within a total character budget.
 *
 * The budget covers the complete section text — header, wrappers, headings,
 * entries, omission note, and closing tag — in Unicode code points. When both
 * tiers are present, 60% of the entry budget is reserved for the user tier so a
 * large project store cannot crowd out standing personal facts; unused quota is
 * then offered to the other tier.
 *
 * @param tiers - the enabled tiers, in priority order.
 * @param budgetChars - maximum code points of the complete section.
 * @returns the section text and what it contains.
 */
export declare function renderMemory(tiers: readonly TierView[], budgetChars: number, options?: RenderMemoryOptions): RenderedMemory;
