/**
 * Shared effective-view and injection-budget helpers used by both prompt
 * assembly and `memory_status`, so status can report real budget omissions.
 */
import { basename } from 'node:path'
import { renderMemory, type RenderedMemory, type TierView } from './prompt.ts'
import type { MemoryRuntime } from './runtime.ts'
import { detectScopeViolation, resolveEffective } from './scope.ts'
import type { MemoryTier } from './store.ts'

/** Human labels shared by prompt injection and diagnostics. */
export const TIER_LABELS: Record<MemoryTier, string> = {
  project: 'Project memory (this repository)',
  user: 'User memory (standing personal facts)',
}

/** Build the same effective views used for prompt injection. */
export function effectiveTierViews(
  runtime: MemoryRuntime,
  projectDir?: string | null,
  now: number = runtime.currentTime(),
): TierView[] {
  const stores = runtime.stores(projectDir)
  const subjectKey = runtime.projectDirectoryFor(projectDir)
  const subjects = subjectKey === undefined ? undefined : [basename(subjectKey)]
  const eligible = stores.flatMap(({ tier, store }) =>
    store.entries().filter(entry => !detectScopeViolation(entry, tier)))
  const effective = new Set(
    resolveEffective(eligible, {
      ...(subjects === undefined ? {} : { subjects }),
      now,
      staleAfterDays: {
        user: runtime.staleAfterDaysFor('user'),
        project: runtime.staleAfterDaysFor('project'),
      },
      assessInstructionRisk: true,
    }).groups.map(group => group.effective),
  )
  return stores.map(({ tier, store }) => ({
    tier,
    label: TIER_LABELS[tier],
    entries: store.entries().filter(entry =>
      !detectScopeViolation(entry, tier) && effective.has(entry)),
  }))
}

/** Render injection output and expose the views it selected from. */
export function renderInjection(
  runtime: MemoryRuntime,
  projectDir?: string | null,
  budgetChars: number = runtime.injectionChars(),
  now: number = runtime.currentTime(),
): { views: TierView[]; rendered: RenderedMemory } {
  const views = effectiveTierViews(runtime, projectDir, now)
  return {
    views,
    rendered: renderMemory(views, budgetChars, {
      now,
      staleAfterDays: {
        user: runtime.staleAfterDaysFor('user'),
        project: runtime.staleAfterDaysFor('project'),
      },
      assessInstructionRisk: true,
    }),
  }
}
