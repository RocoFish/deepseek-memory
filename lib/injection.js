/**
 * Shared effective-view and injection-budget helpers used by both prompt
 * assembly and `memory_status`, so status can report real budget omissions.
 */
import { basename } from 'node:path';
import { renderMemory } from "./prompt.js";
import { detectScopeViolation, resolveTieredEffective } from "./scope.js";
/** Human labels shared by prompt injection and diagnostics. */
export const TIER_LABELS = {
    project: 'Project memory (this repository)',
    user: 'User memory (standing personal facts)',
};
/** Build the same effective views used for prompt injection and consolidation. */
export function effectiveTierViews(runtime, projectDir, now = runtime.currentTime(), options = {}) {
    const stores = [];
    for (const tier of runtime.enabledTiers(projectDir)) {
        try {
            stores.push({ tier, store: runtime.store(tier, projectDir) });
        }
        catch {
            // One unreadable tier must not take the whole injection down; the other
            // tier still renders and memory_status reports the unreadable one.
        }
    }
    const subjects = new Set();
    const subjectKey = runtime.projectDirectoryFor(projectDir);
    if (subjectKey !== undefined)
        subjects.add(basename(subjectKey).trim().toLowerCase());
    if (options.includeAllPersonalTopics === true) {
        for (const { store } of stores) {
            for (const entry of store.entries()) {
                if (entry.scope === 'personal-topic' && entry.subject.trim() !== '') {
                    subjects.add(entry.subject.trim().toLowerCase());
                }
            }
        }
    }
    const subjectsList = subjects.size === 0 ? undefined : [...subjects];
    const tiered = stores.flatMap(({ tier, store }) => store.entries().map(entry => ({ tier, entry })));
    const effective = new Set(resolveTieredEffective(tiered, {
        ...(subjectsList === undefined ? {} : { subjects: subjectsList }),
        now,
        staleAfterDays: {
            user: runtime.staleAfterDaysFor('user'),
            project: runtime.staleAfterDaysFor('project'),
        },
        assessInstructionRisk: true,
    }).groups.map(group => group.effective));
    return stores.map(({ tier, store }) => ({
        tier,
        label: TIER_LABELS[tier],
        entries: store.entries().filter(entry => !detectScopeViolation(entry, tier) && effective.has(entry)),
    }));
}
/** Render injection output and expose the views it selected from. */
export function renderInjection(runtime, projectDir, budgetChars = runtime.injectionChars(), now = runtime.currentTime()) {
    const views = effectiveTierViews(runtime, projectDir, now);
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
    };
}
