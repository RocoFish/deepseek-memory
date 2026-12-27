/**
 * Freshness and instruction-risk helpers shared by injection, conflict
 * resolution, and diagnostics.
 *
 * Memory written by the consolidator or imported from another machine keeps
 * reaching later sessions until someone removes it. Two cheap, read-side
 * checks bound that persistence window: an entry whose verification anchor is
 * older than the configured TTL is marked stale and ranked one notch lower,
 * and a non-user-confirmed entry whose text reads like a directive is marked
 * instruction-like and ranked lower still. Neither check changes what is on
 * disk; both only change how a card is labelled, ordered, and weighted.
 */
import type { MemoryEntry } from './store.ts';
/** Milliseconds in one day, for the TTL configuration. */
export declare const DAY_MS = 86400000;
/** Options for {@link looksLikeInstruction}. */
export interface InstructionRiskOptions {
    /** Ignore ordinary constraint words and only match behavior overrides. */
    readonly relaxConstraints?: boolean;
}
/**
 * Whether text reads like an instruction rather than a plain fact.
 * With `relaxConstraints`, ordinary constraint words alone do not count.
 */
export declare function looksLikeInstruction(text: string, options?: InstructionRiskOptions): boolean;
/**
 * Whether an entry deserves the instruction-like caution marker. Cards the
 * user explicitly confirmed are exempt: that confirmation is the ruling the
 * marker is meant to ask for. Project-scope conventions relax plain constraint
 * words; strong behavior overrides still flag them.
 */
export declare function isInstructionRisk(entry: MemoryEntry): boolean;
/** The timestamp an entry's freshness is measured from. */
export declare function entryVerifiedAt(entry: MemoryEntry): number;
/**
 * Whether an entry is older than the configured TTL. A non-positive TTL
 * disables the check; a missing or non-positive anchor is treated as stale,
 * because there is no evidence the card was verified recently.
 */
export declare function isStaleEntry(entry: MemoryEntry, now: number, staleAfterDays: number): boolean;
/** UTC date label used in injection lines and diagnostics. */
export declare function formatEntryDate(timestamp: number): string;
