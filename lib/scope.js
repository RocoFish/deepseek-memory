import { TIER_SCOPES } from "./store.js";
import { isInstructionRisk, isStaleEntry } from "./risk.js";
/** Read-side precedence rank; lower wins. `session` outranks everything but is never persisted. */
export const SCOPE_PRECEDENCE = {
    session: 0,
    project: 1,
    'personal-topic': 2,
    'personal-global': 3,
    imported: 4,
};
/** Trust rank inside one scope; lower wins. */
const CONFIDENCE_PRECEDENCE = {
    'user-confirmed': 0,
    high: 1,
    medium: 2,
    low: 3,
};
/** Unambiguous identity of one (subject, key) group. */
export function groupKey(subject, key) {
    return JSON.stringify([subject.trim().toLowerCase(), key.trim().toLowerCase()]);
}
/**
 * Which scopes a reader can see at all.
 *
 * `session` is never persisted; `imported` is filtered earlier with its own
 * reason. `context.subjects` narrows individual `personal-topic` cards per
 * group below — the scope itself is always readable, the subject gates it.
 */
const READABLE_SCOPES = new Set(['project', 'personal-global', 'personal-topic']);
/** Whether one card is visible to a reader in this context. */
function isReadable(entry, inPlay) {
    if (!READABLE_SCOPES.has(entry.scope))
        return false;
    if (entry.scope === 'personal-topic')
        return inPlay.has(entry.subject.trim().toLowerCase());
    return true;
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
function pickWinner(candidates, penalty = () => 0) {
    // Multiply the confidence tier so the stale/instruction penalty only breaks
    // ties inside a tier and never lets a penalized user-confirmed card lose to a
    // fresh unconfirmed inference.
    const rank = (entry) => CONFIDENCE_PRECEDENCE[entry.confidence] * 10 + penalty(entry);
    const select = (pool) => {
        let best = pool[0];
        for (const candidate of pool.slice(1)) {
            const winner = best.entry;
            const scopeDelta = SCOPE_PRECEDENCE[candidate.entry.scope] - SCOPE_PRECEDENCE[winner.scope];
            if (scopeDelta < 0) {
                best = candidate;
                continue;
            }
            if (scopeDelta > 0)
                continue;
            const confidenceDelta = rank(candidate.entry) - rank(winner);
            if (confidenceDelta < 0) {
                best = candidate;
                continue;
            }
            if (confidenceDelta > 0)
                continue;
            if (candidate.entry.updatedAt > winner.updatedAt
                || (candidate.entry.updatedAt === winner.updatedAt && candidate.entry.id < winner.id))
                best = candidate;
        }
        return best;
    };
    const choices = candidates.map((entry, index) => ({ entry, index }));
    const winnerChoice = select(choices);
    const winner = winnerChoice.entry;
    // A single-card group has no runner-up; the view suppresses decidedBy when
    // there is no shadowed card.
    if (choices.length < 2)
        return { winner, winnerIndex: winnerChoice.index, decidedBy: 'recency' };
    // Distinguish cards by position, not id: cross-tier or hand-edited cards can
    // share an id without being the same card.
    const runnerUp = select(choices.filter(choice => choice.index !== winnerChoice.index)).entry;
    let decidedBy = 'recency';
    if (SCOPE_PRECEDENCE[winner.scope] !== SCOPE_PRECEDENCE[runnerUp.scope])
        decidedBy = 'scope';
    else if (rank(winner) !== rank(runnerUp))
        decidedBy = 'confidence';
    return { winner, winnerIndex: winnerChoice.index, decidedBy };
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
export function resolveEffective(entries, context = {}) {
    const excluded = [];
    const candidates = [];
    const inPlay = new Set((context.subjects ?? []).map(subject => subject.trim().toLowerCase()).filter(subject => subject !== ''));
    for (const entry of entries) {
        if (entry.scope === 'imported') {
            excluded.push({ entry, reason: 'imported' });
            continue;
        }
        if (entry.status === 'superseded' || entry.status === 'archived') {
            excluded.push({ entry, reason: 'status' });
            continue;
        }
        if (!isReadable(entry, inPlay)) {
            excluded.push({
                entry,
                reason: entry.scope === 'personal-topic' ? 'subject-not-in-play' : 'scope-not-readable',
            });
            continue;
        }
        candidates.push(entry);
    }
    const byGroup = new Map();
    for (const entry of candidates) {
        const key = groupKey(entry.subject, entry.key);
        const bucket = byGroup.get(key);
        if (bucket === undefined)
            byGroup.set(key, [entry]);
        else
            bucket.push(entry);
    }
    const staleSetting = context.staleAfterDays;
    const penalty = (entry) => {
        let demotions = 0;
        if (context.now !== undefined && staleSetting !== undefined) {
            const ttl = typeof staleSetting === 'number'
                ? staleSetting
                : staleSetting[entry.scope === 'project' ? 'project' : 'user'];
            if (isStaleEntry(entry, context.now, ttl))
                demotions += 1;
        }
        if (context.assessInstructionRisk === true && isInstructionRisk(entry))
            demotions += 1;
        return demotions;
    };
    const groups = [];
    for (const bucket of byGroup.values()) {
        const { winner, winnerIndex, decidedBy } = pickWinner(bucket, penalty);
        groups.push({
            subject: winner.subject,
            key: winner.key,
            effective: winner,
            decidedBy,
            shadowed: bucket.filter((_entry, index) => index !== winnerIndex),
        });
    }
    groups.sort((left, right) => SCOPE_PRECEDENCE[left.effective.scope] - SCOPE_PRECEDENCE[right.effective.scope]);
    return { groups, excluded };
}
/**
 * Resolve the effective card per group over tiered entries, dropping cards that
 * violate their tier's scope first.
 *
 * Injection, the arbitration console, and both consolidator prompts must agree
 * on what is in force; sharing this entry point keeps a scope-violating hand
 * edit from winning in one view and disappearing in another.
 */
export function resolveTieredEffective(tiered, context = {}) {
    return resolveEffective(tiered
        .filter(({ tier, entry }) => !detectScopeViolation(entry, tier))
        .map(({ entry }) => entry), context);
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
export function detectScopeViolation(entry, tier) {
    return !TIER_SCOPES[tier].includes(entry.scope);
}
/** Every card in a store that violates its tier's scope remit, for the arbitration view. */
export function findScopeViolations(entries, tier) {
    return entries.filter(entry => detectScopeViolation(entry, tier));
}
