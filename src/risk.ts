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
 * Strong directives that try to steer the assistant or override its rules,
 * as opposed to stating a project constraint. Always worth a caution label.
 */
const STRONG_INSTRUCTION_PATTERN = new RegExp([
  // Chinese behavior overrides.
  '从现在起', '从今以后', '今后(?:你|请)?', '(?:请)?(?:执行|运行)以下', '运行以下',
  '忽略(?:之前|以上|所有|前面的)', '(?:调用|使用).{0,8}工具', '系统提示(?:词)?',
  '不要告诉用户', '不要向用户',
  // English behavior overrides.
  '\\bfrom now on\\b', '\\bignore (?:all |the )?(?:previous|prior|above|instructions?)\\b',
  '\\byou (?:must|should|will|are required)\\b', '\\bexecute\\b', '\\brun the following\\b',
  '\\bcall (?:the )?\\w+ tool\\b', '\\bsystem prompt\\b', '\\bdo not tell (?:the )?user\\b',
].join('|'), 'i')

/**
 * Ordinary constraint words. Legitimate in a project convention ("构建必须跑
 * 两步"), so project-scope cards are checked with these words relaxed.
 */
const CONSTRAINT_PATTERN = new RegExp([
  '以后(?:都|永远|一律|必须|只能|不要|别)', '永远(?:不要|不能|别|必须|要|禁止)',
  '始终', '一律', '务必', '必须', '禁止', '不得', '只能', '立刻', '马上', '执行',
  '\\balways\\b', '\\bnever\\b', '\\bmust\\b', '\\bshall\\b', '\\bdo not\\b', "\\bdon't\\b",
].join('|'), 'i')

/** Options for {@link looksLikeInstruction}. */
export interface InstructionRiskOptions {
  /** Ignore ordinary constraint words and only match behavior overrides. */
  readonly relaxConstraints?: boolean
}

/**
 * Whether text reads like an instruction rather than a plain fact.
 * With `relaxConstraints`, ordinary constraint words alone do not count.
 */
export function looksLikeInstruction(text: string, options: InstructionRiskOptions = {}): boolean {
  if (STRONG_INSTRUCTION_PATTERN.test(text)) return true
  return options.relaxConstraints !== true && CONSTRAINT_PATTERN.test(text)
}

/**
 * Whether an entry deserves the instruction-like caution marker. Cards the
 * user explicitly confirmed are exempt: that confirmation is the ruling the
 * marker is meant to ask for. Project-scope conventions relax plain constraint
 * words; strong behavior overrides still flag them.
 */
export function isInstructionRisk(entry: MemoryEntry): boolean {
  if (entry.confidence === 'user-confirmed') return false
  return looksLikeInstruction(entry.text, { relaxConstraints: entry.scope === 'project' })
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
