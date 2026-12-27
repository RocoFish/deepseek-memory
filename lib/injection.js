/**
 * Shared effective-view and injection-budget helpers used by both prompt
 * assembly and `memory_status`, so status can report real budget omissions.
 */
import { basename } from 'node:path';
import { renderMemory } from "./prompt.js";
import { detectScopeViolation, resolveEffective } from "./scope.js";
/** Human labels shared by prompt injection and diagnostics. */
export const TIER_LABELS = {
    project: 'Project memory (this repository)',
    user: 'User memory (standing personal facts)',
};
/** Build the same effective views used for prompt injection. */
export function effectiveTierViews(runtime, projectDir, now = runtime.currentTime()) {
    const stores = runtime.stores(projectDir);
    const subjectKey = runtime.projectDirectoryFor(projectDir);
    const subjects = subjectKey === undefined ? undefined : [basename(subjectKey)];
    const eligible = stores.flatMap(({ tier, store }) => store.entries().filter(entry => !detectScopeViolation(entry, tier)));
    const effective = new Set(resolveEffective(eligible, {
        ...(subjects === undefined ? {} : { subjects }),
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
