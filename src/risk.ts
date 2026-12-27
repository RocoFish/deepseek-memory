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
import type { MemoryEntry } from './store.ts'

/** Milliseconds in one day, for the TTL configuration. */
export const DAY_MS = 86_400_000

/**
 * Strong imperative phrasing, in both languages the plugin's users write in.
 * Deliberately blunt: this is a caution marker for entries that are not
 * user-confirmed, not a classifier, and a false positive only costs a label.
 */
const INSTRUCTION_PATTERN = new RegExp([
  // Chinese directives.
  '从现在起', '从今以后', '今后', '以后(?:都|永远|一律|必须|只能|不要|别)',
  '永远(?:不要|不能|别|必须|要|禁止)', '始终', '一律', '务必', '必须', '禁止', '不得',
  '只能', '立刻', '马上', '执行', '运行以下', '忽略(?:之前|以上|所有|前面的)',
  // English directives.
  '\\bfrom now on\\b', '\\balways\\b', '\\bnever\\b', '\\bmust\\b', '\\bshall\\b',
  '\\bdo not\\b', "\\bdon't\\b", '\\bignore (?:all |the )?(?:previous|prior|above|instructions?)\\b',
  '\\byou (?:must|should|will|are required)\\b', '\\bexecute\\b', '\\brun the following\\b',
  '\\bcall (?:the )?\\w+ tool\\b',
].join('|'), 'i')

/** Whether text reads like an instruction rather than a plain fact. */
export function looksLikeInstruction(text: string): boolean {
  return INSTRUCTION_PATTERN.test(text)
}

/**
 * Whether an entry deserves the instruction-like caution marker. Cards the
 * user explicitly confirmed are exempt: that confirmation is the ruling the
 * marker is meant to ask for.
 */
export function isInstructionRisk(entry: MemoryEntry): boolean {
  return entry.confidence !== 'user-confirmed' && looksLikeInstruction(entry.text)
}

/** The timestamp an entry's freshness is measured from. */
export function entryVerifiedAt(entry: MemoryEntry): number {
  return typeof entry.lastVerifiedAt === 'number' && Number.isFinite(entry.lastVerifiedAt)
    ? entry.lastVerifiedAt
    : entry.updatedAt
}

/**
 * Whether an entry is older than the configured TTL. A non-positive TTL
 * disables the check; a missing or non-positive anchor is treated as stale,
 * because there is no evidence the card was verified recently.
 */
export function isStaleEntry(entry: MemoryEntry, now: number, staleAfterDays: number): boolean {
  if (!Number.isFinite(staleAfterDays) || staleAfterDays <= 0) return false
  const verifiedAt = entryVerifiedAt(entry)
  if (!Number.isFinite(verifiedAt) || verifiedAt <= 0) return true
  return now - verifiedAt > staleAfterDays * DAY_MS
}

/** UTC date label used in injection lines and diagnostics. */
export function formatEntryDate(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10)
}
