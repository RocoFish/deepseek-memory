/**
 * Scope rules: where a memory lives, and which value wins when two cards
 * answer the same question.
 *
 * The system never arbitrates silently. `resolveEffective` reports which card
 * wins *and why* (scope hit, confidence, confirmation); anything it demotes is
 * returned alongside, never dropped, so the arbitration view can replay the
 * decision later.
 *
 * Precedence, highest first:
 *
 * 1. the current session's explicit instruction (never persisted)
 * 2. `project` — this repository's conventions
 * 3. `personal-topic` — personal facts about the subjects in play
 * 4. `personal-global` — standing personal facts
 * 5. `imported` — never affects answers on its own; only after the user
 *    confirms it into a real scope does it count
 *
 * Inside one scope, `user-confirmed` beats inference regardless of age, and
 * only then does recency break the tie. A card written by the assistant from
 * the user's own words is still the user's information — `source` records
 * provenance, `confidence` records trust, and the two never overwrite each
 * other.
 *
 * @module deepseek-memory/scope
 */
import type { MemoryEntry, MemoryScope, MemoryTier } from './store.ts'
import { TIER_SCOPES } from './store.ts'
import { isInstructionRisk, isStaleEntry } from './risk.ts'

/** Read-side precedence rank; lower wins. `session` outranks everything but is never persisted. */
export const SCOPE_PRECEDENCE: Readonly<Record<MemoryScope, number>> = {
  session: 0,
  project: 1,
  'personal-topic': 2,
  'personal-global': 3,
  imported: 4,
}

/** Trust rank inside one scope; lower wins. */
const CONFIDENCE_PRECEDENCE: Readonly<Record<MemoryEntry['confidence'], number>> = {
  'user-confirmed': 0,
  high: 1,
  medium: 2,
  low: 3,
}

/** Unambiguous identity of one (subject, key) group. */
export function groupKey(subject: string, key: string): string {
  return JSON.stringify([subject.trim().toLowerCase(), key.trim().toLowerCase()])
}

/** The subjects a session is about; gates which `personal-topic` cards are readable. */
export interface ResolutionContext {
  /** Subjects in play, e.g. ['deepseek-memory', 'math-modeling']. Matched case-insensitively. */
  readonly subjects?: readonly string[]
  /** Clock used for staleness checks, epoch ms. Omit to skip staleness demotion. */
  readonly now?: number
  /** TTL in days, or per-tier TTLs; `0` disables it. Only consulted together with `now`. */
  readonly staleAfterDays?: number | Readonly<Record<MemoryTier, number>>
  /** Demote non-user-confirmed cards whose text reads like an instruction. */
  readonly assessInstructionRisk?: boolean
}

/** One (subject, key) group after resolution. */
export interface ResolvedGroup {
  readonly subject: string
  readonly key: string
  /** The card whose value is in force, with the reason it won. */
  readonly effective: MemoryEntry
  /** Why this card won: scope rank, confidence rank, or recency. */
  readonly decidedBy: 'scope' | 'confidence' | 'recency'
  /** Cards that lost, kept for the arbitration view; never deleted by resolution. */
  readonly shadowed: readonly MemoryEntry[]
}

export interface ResolutionResult {
  /** Groups with a value in force, best scope first. */
  readonly groups: readonly ResolvedGroup[]
  /** Cards excluded before grouping, each with its reason. */
  readonly excluded: readonly { entry: MemoryEntry; reason: 'status' | 'scope-not-readable' | 'subject-not-in-play' | 'imported' }[]
}

/**
 * Which scopes a reader can see at all.
 *
 * `session` is never persisted; `imported` is filtered earlier with its own
 * reason. `context.subjects` narrows individual `personal-topic` cards per
 * group below — the scope itself is always readable, the subject gates it.
 */
const READABLE_SCOPES: ReadonlySet<MemoryScope> = new Set(['project', 'personal-global', 'personal-topic'])

/** Whether one card is visible to a reader in this context. */
function isReadable(entry: MemoryEntry, inPlay: ReadonlySet<string>): boolean {
  if (!READABLE_SCOPES.has(entry.scope)) return false
  if (entry.scope === 'personal-topic') return inPlay.has(entry.subject.trim().toLowerCase())
  return true
}

/**
 * Decide which card in one competing set wins.
 *
 * Extracted so the tie-break order lives in exactly one place: scope rank,
 * then confidence rank, then recency, then a stable id comparison so the
 * outcome is deterministic and testable.
 *
 * `decidedBy` names the axis that separates the winner from its *runner-up*
 * (the best card that lost), not the axis of some mid-loop comparison: the
 * reason a card is in force is why it beat the strongest alternative, and
 * that must be right no matter what order the candidates arrived in.
 */
function pickWinner(
  candidates: readonly MemoryEntry[],
  penalty: (entry: MemoryEntry) => number = () => 0,
): {
  winner: MemoryEntry
  winnerIndex: number
  decidedBy: 'scope' | 'confidence' | 'recency'
} {
  type Choice = { entry: MemoryEntry; index: number }
  // Multiply the confidence tier so the stale/instruction penalty only breaks
  // ties inside a tier and never lets a penalized user-confirmed card lose to a
  // fresh unconfirmed inference.
  const rank = (entry: MemoryEntry): number => CONFIDENCE_PRECEDENCE[entry.confidence] * 10 + penalty(entry)
  const select = (pool: readonly Choice[]): Choice => {
    let best = pool[0]!
    for (const candidate of pool.slice(1)) {
      const winner = best.entry
      const scopeDelta = SCOPE_PRECEDENCE[candidate.entry.scope] - SCOPE_PRECEDENCE[winner.scope]
      if (scopeDelta < 0) {
        best = candidate
        continue
      }
      if (scopeDelta > 0) continue
      const confidenceDelta = rank(candidate.entry) - rank(winner)
      if (confidenceDelta < 0) {
        best = candidate
        continue
      }
      if (confidenceDelta > 0) continue
      if (candidate.entry.updatedAt > winner.updatedAt
        || (candidate.entry.updatedAt === winner.updatedAt && candidate.entry.id < winner.id)) best = candidate
    }
    return best
  }
  const choices: Choice[] = candidates.map((entry, index) => ({ entry, index }))
  const winnerChoice = select(choices)
  const winner = winnerChoice.entry
  // A single-card group has no runner-up; the view suppresses decidedBy when
  // there is no shadowed card.
  if (choices.length < 2) return { winner, winnerIndex: winnerChoice.index, decidedBy: 'recency' }
  // Distinguish cards by position, not id: cross-tier or hand-edited cards can
  // share an id without being the same card.
  const runnerUp = select(choices.filter(choice => choice.index !== winnerChoice.index)).entry
  let decidedBy: 'scope' | 'confidence' | 'recency' = 'recency'
  if (SCOPE_PRECEDENCE[winner.scope] !== SCOPE_PRECEDENCE[runnerUp.scope]) decidedBy = 'scope'
  else if (rank(winner) !== rank(runnerUp)) decidedBy = 'confidence'
  return { winner, winnerIndex: winnerChoice.index, decidedBy }
}

/**
 * Resolve every readable card into (subject, key) groups and decide which
 * value of each group is in force.
 *
 * Imported cards never participate: they are excluded with reason `imported`,
 * visible in the report but unable to affect any answer until the user
 * confirms them into a real scope through the arbitration view.
 *
 * @param entries - every card from every readable store, tier already applied.
 * @param context - what the current session is about.
 */
export function resolveEffective(entries: readonly MemoryEntry[], context: ResolutionContext = {}): ResolutionResult {
  const excluded: { entry: MemoryEntry; reason: 'status' | 'scope-not-readable' | 'subject-not-in-play' | 'imported' }[] = []
  const candidates: MemoryEntry[] = []
  const inPlay = new Set(
    (context.subjects ?? []).map(subject => subject.trim().toLowerCase()).filter(subject => subject !== ''),
  )
  for (const entry of entries) {
    if (entry.scope === 'imported') {
      excluded.push({ entry, reason: 'imported' })
      continue
    }
    if (entry.status === 'superseded' || entry.status === 'archived') {
      excluded.push({ entry, reason: 'status' })
      continue
    }
    if (!isReadable(entry, inPlay)) {
      excluded.push({
        entry,
        reason: entry.scope === 'personal-topic' ? 'subject-not-in-play' : 'scope-not-readable',
      })
      continue
    }
    candidates.push(entry)
  }

  const byGroup = new Map<string, MemoryEntry[]>()
  for (const entry of candidates) {
    const key = groupKey(entry.subject, entry.key)
    const bucket = byGroup.get(key)
    if (bucket === undefined) byGroup.set(key, [entry])
    else bucket.push(entry)
  }

  const staleSetting = context.staleAfterDays
  const penalty = (entry: MemoryEntry): number => {
    let demotions = 0
    if (context.now !== undefined && staleSetting !== undefined) {
      const ttl = typeof staleSetting === 'number'
        ? staleSetting
        : staleSetting[entry.scope === 'project' ? 'project' : 'user']
      if (isStaleEntry(entry, context.now, ttl)) demotions += 1
    }
    if (context.assessInstructionRisk === true && isInstructionRisk(entry)) demotions += 1
    return demotions
  }

  const groups: ResolvedGroup[] = []
  for (const bucket of byGroup.values()) {
    const { winner, winnerIndex, decidedBy } = pickWinner(bucket, penalty)
    groups.push({
      subject: winner.subject,
      key: winner.key,
      effective: winner,
      decidedBy,
      shadowed: bucket.filter((_entry, index) => index !== winnerIndex),
    })
  }
  groups.sort((left, right) => SCOPE_PRECEDENCE[left.effective.scope] - SCOPE_PRECEDENCE[right.effective.scope])
  return { groups, excluded }
}

/** One card paired with the tier that holds it. */
export interface TieredMemoryEntry {
  readonly tier: MemoryTier
  readonly entry: MemoryEntry
}

/**
 * Resolve the effective card per group over tiered entries, dropping cards that
 * violate their tier's scope first.
 *
 * Injection, the arbitration console, and both consolidator prompts must agree
 * on what is in force; sharing this entry point keeps a scope-violating hand
 * edit from winning in one view and disappearing in another.
 */
export function resolveTieredEffective(
  tiered: readonly TieredMemoryEntry[],
  context: ResolutionContext = {},
): ResolutionResult {
  return resolveEffective(
    tiered
      .filter(({ tier, entry }) => !detectScopeViolation(entry, tier))
      .map(({ entry }) => entry),
    context,
  )
}

/**
 * Detect a card stored in a tier that has no business holding it.
 *
 * The two concrete cases: a personal card (`personal-*`) found in a
 * project-tier store — a write that escaped the project directory's remit —
 * and a `project` card found in the user-tier store, which would leak one
 * repository's conventions into every session. `session` and `imported` are
 * unwritable through normal paths, so a persisted one is itself a violation.
 */
export function detectScopeViolation(entry: MemoryEntry, tier: MemoryTier): boolean {
  return !TIER_SCOPES[tier].includes(entry.scope)
}

/** Every card in a store that violates its tier's scope remit, for the arbitration view. */
export function findScopeViolations(entries: readonly MemoryEntry[], tier: MemoryTier): MemoryEntry[] {
  return entries.filter(entry => detectScopeViolation(entry, tier))
}
