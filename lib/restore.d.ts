import type { MemoryRuntime } from './runtime.ts';
import type { MemoryTier, MemoryEntry, StoreFile } from './store.ts';
import type { SnapshotFile } from './snapshot.ts';
/** What one tier's restore would touch. */
export interface TierRestoreDiff {
    readonly tier: MemoryTier;
    /** In the snapshot but not on disk now; restore re-adds them. */
    readonly added: readonly MemoryEntry[];
    /** On disk now but not in the snapshot; restore removes them. */
    readonly removed: readonly MemoryEntry[];
    /** Both sides differ; the current card predates the snapshot's capture. */
    readonly modified: readonly MemoryEntry[];
    /** Both sides differ and the current card moved after the snapshot. */
    readonly conflicts: readonly {
        id: string;
        current: MemoryEntry;
        snapshot: MemoryEntry;
    }[];
    /** Identical on both sides. */
    readonly unchanged: number;
}
/** The full preview for one snapshot. */
export interface RestorePlan {
    readonly snapshotId: string;
    readonly snapshotCreatedAt: number;
    readonly tiers: readonly TierRestoreDiff[];
}
/**
 * Diff one snapshot against the current on-disk state.
 *
 * Only tiers the snapshot actually captured are compared; a tier that appears
 * later (or was disabled at snapshot time) is out of scope for this restore.
 */
export declare function diffRestore(snapshot: SnapshotFile, current: Partial<Record<MemoryTier, StoreFile>>): RestorePlan;
/** One confirmed restore step: `tier:id:direction`, direction add|remove|modify|conflict. */
export interface RestoreSelection {
    readonly tier: MemoryTier;
    readonly id: string;
    readonly direction: 'add' | 'remove' | 'modify' | 'conflict';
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
export declare function applyRestore(runtime: MemoryRuntime, snapshot: SnapshotFile, selections: readonly RestoreSelection[], now?: number, projectDir?: string | null): Promise<{
    preRestoreId: string;
    touched: {
        tier: MemoryTier;
        added: number;
        removed: number;
        modified: number;
    }[];
}>;
