import { MemoryError } from "./store.js";
import { containsSecret } from "./secrets.js";
import { createSnapshot } from "./snapshot.js";
/** Which parts of a card matter for "did it change". */
function cardDiffers(left, right) {
    return left.text !== right.text
        || left.status !== right.status
        || left.confidence !== right.confidence
        || left.scope !== right.scope
        || left.subject !== right.subject
        || left.key !== right.key
        || left.tags.length !== right.tags.length
        || left.tags.some((tag, index) => tag !== right.tags[index])
        || left.supersedes.length !== right.supersedes.length
        || left.supersedes.some((id, index) => id !== right.supersedes[index]);
}
/**
 * Diff one snapshot against the current on-disk state.
 *
 * Only tiers the snapshot actually captured are compared; a tier that appears
 * later (or was disabled at snapshot time) is out of scope for this restore.
 */
export function diffRestore(snapshot, current) {
    const tiers = [];
    for (const [tierName, snapshotStore] of Object.entries(snapshot.tiers)) {
        const tier = tierName;
        const currentStore = current[tier];
        const snapshotById = new Map(snapshotStore.entries.map(entry => [entry.id, entry]));
        const currentById = new Map((currentStore?.entries ?? []).map(entry => [entry.id, entry]));
        const added = [];
        const removed = [];
        const modified = [];
        const conflicts = [];
        let unchanged = 0;
        for (const entry of snapshotStore.entries) {
            const live = currentById.get(entry.id);
            if (live === undefined) {
                added.push(entry);
                continue;
            }
            if (!cardDiffers(entry, live)) {
                unchanged += 1;
                continue;
            }
            // The current card moved after the snapshot was taken: its edits are
            // work the snapshot never saw, so overwriting it is a conflict, not a
            // modification.
            if (live.updatedAt > snapshot.createdAt) {
                conflicts.push({ id: entry.id, current: live, snapshot: entry });
            }
            else {
                modified.push(entry);
            }
        }
        for (const entry of currentStore?.entries ?? []) {
            if (!snapshotById.has(entry.id))
                removed.push(entry);
        }
        tiers.push({ tier, added, removed, modified, conflicts, unchanged });
    }
    return { snapshotId: snapshot.id, snapshotCreatedAt: snapshot.createdAt, tiers };
}
/**
 * Apply confirmed selections from one snapshot.
 *
 * Order is the contract: the current library is backed up as `pre-restore`
 * **before** any mutation lands, every mutation goes through the store's
 * revisioned write paths, and only tiers that received a confirmed selection
 * are committed. Unconfirmed entries — conflicts above all — are untouched.
 *
 * @returns what changed, and the pre-restore backup id.
 */
export async function applyRestore(runtime, snapshot, selections, now = Date.now(), projectDir) {
    if (selections.length === 0) {
        throw new MemoryError('restore needs at least one confirmed selection; run memory_restore with action "preview" first and pick the entries to apply.', 'MEMORY_RESTORE_NO_SELECTION');
    }
    const enabled = new Set(runtime.enabledTiers(projectDir));
    for (const selection of selections) {
        if (!enabled.has(selection.tier)) {
            throw new MemoryError(`the ${selection.tier} memory tier is disabled in this deployment. Enabled tiers: ${[...enabled].join(', ') || 'none'}.`, 'MEMORY_TIER_DISABLED');
        }
    }
    const byTier = new Map();
    for (const selection of selections) {
        const bucket = byTier.get(selection.tier);
        if (bucket === undefined)
            byTier.set(selection.tier, [selection]);
        else
            bucket.push(selection);
    }
    // Validate every selection before backing up or mutating any store, so a bad
    // token, secret-shaped card, or over-limit result cannot leave earlier
    // selections half-applied.
    const snapshotEntriesByTier = new Map();
    for (const tier of byTier.keys()) {
        snapshotEntriesByTier.set(tier, new Map((snapshot.tiers[tier]?.entries ?? []).map(entry => [entry.id, entry])));
    }
    const maxEntries = runtime.storeLimits().maxEntries;
    for (const [tier, tierSelections] of byTier) {
        const store = runtime.store(tier, projectDir);
        let liveCount = store.liveCount;
        for (const selection of tierSelections) {
            const current = store.entries().find(entry => entry.id === selection.id);
            if (selection.direction === 'remove') {
                if (current === undefined) {
                    throw new MemoryError(`there is no memory entry with id ${selection.id}. Call memory_list to see the current ids.`, 'MEMORY_ENTRY_NOT_FOUND');
                }
                if (current.scope !== 'imported' && (current.status === 'active' || current.status === 'disputed'))
                    liveCount -= 1;
                continue;
            }
            const entry = snapshotEntriesByTier.get(tier)?.get(selection.id);
            if (entry === undefined) {
                throw new MemoryError(`snapshot ${snapshot.id} holds no ${selection.id} in the ${selection.tier} tier; refusing to restore an entry it never captured.`, 'MEMORY_RESTORE_NOT_IN_SNAPSHOT');
            }
            if (containsSecret(entry.text)) {
                throw new MemoryError('restoring this card would write credential-shaped text into memory; refusing to restore it.', 'MEMORY_SECRET_DETECTED');
            }
            if (current !== undefined && current.scope !== 'imported' && (current.status === 'active' || current.status === 'disputed'))
                liveCount -= 1;
            if (entry.scope !== 'imported' && (entry.status === 'active' || entry.status === 'disputed'))
                liveCount += 1;
        }
        if (liveCount > maxEntries) {
            throw new MemoryError(`applying these selections would leave ${liveCount} live entries in the ${tier} tier, above the configured maximum of ${maxEntries}. Select more removals or fewer restorations first.`, 'MEMORY_STORE_FULL');
        }
    }
    // Backup after validation, then reload the runtime so commits work from the
    // on-disk truth the pre-restore snapshot captured. An empty library is a valid
    // recovery target, so the backup records an empty snapshot rather than failing.
    const backup = createSnapshot(runtime, 'pre-restore', `restore:${snapshot.id}`, now, projectDir, { allowEmpty: true });
    runtime.refresh(projectDir);
    const touched = [];
    for (const [tier, tierSelections] of byTier) {
        const snapshotEntries = snapshotEntriesByTier.get(tier);
        const counts = await runtime.commitMutation(tier, projectDir, (store) => {
            let added = 0;
            let removed = 0;
            let modified = 0;
            for (const selection of tierSelections) {
                if (selection.direction === 'remove') {
                    store.remove(selection.id, now);
                    removed += 1;
                    continue;
                }
                const entry = snapshotEntries.get(selection.id);
                // Restore is recovery, not an implicit trust upgrade: never recreate a
                // forged user-confirmed card from a snapshot file, and drop any
                // verification timestamp so restored content is judged on its age.
                const { lastVerifiedAt: _discarded, ...restoredEntry } = entry;
                store.upsertRestored({
                    ...restoredEntry,
                    confidence: entry.confidence === 'user-confirmed' ? 'high' : entry.confidence,
                    source: 'import',
                    origin: 'import',
                });
                if (selection.direction === 'add')
                    added += 1;
                else
                    modified += 1;
            }
            return { added, removed, modified };
        });
        touched.push({ tier, ...counts.result });
    }
    return { preRestoreId: backup.id, touched };
}
