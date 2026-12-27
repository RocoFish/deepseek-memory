import type { MemoryConfig } from './config.ts';
import { MemoryStore, type MemoryEntry, type MemoryTier } from './store.ts';
/** Directory (under `$DSH_HOME`) holding the user tier. */
export declare const USER_MEMORY_DIR = "memory";
/** Directory (under the project root) holding the project tier. */
export declare const PROJECT_MEMORY_DIR = ".dsh-memory";
/** The store file name inside a tier directory. */
export declare const STORE_FILE = "memory.json";
/** Where previous revisions are kept inside a tier directory. */
export declare const HISTORY_DIR = "history";
/**
 * Refuse to read a store file larger than this. A store is a small JSON file;
 * one that has grown past 1 MiB has been corrupted or polluted, and parsing it
 * would spend unbounded memory to produce a store the limits would then reject.
 */
export declare const MAX_STORE_FILE_BYTES = 1048576;
/** How many previous revisions are kept per tier. Oldest backups are pruned first. */
export declare const MAX_HISTORY_FILES = 20;
/** Total disk budget for a tier's `history/` directory, in bytes. */
export declare const MAX_HISTORY_BYTES: number;
/** Name of the per-tier lock file serializing commits across processes. */
export declare const LOCK_FILE = ".memory-store.lock";
/** One card a destructive operation would touch, with its text for user review. */
export interface DestructiveTarget {
    readonly id: string;
    readonly text: string;
}
/** One resolved store location. */
export interface TierLocation {
    readonly tier: MemoryTier;
    readonly dir: string;
    readonly file: string;
    /** Whether the tier directory already exists; creation is not implied by reading. */
    readonly existed: boolean;
    /** The only path this tier's real directory may resolve to. */
    readonly expectedDir: string;
    /** Real path of the validated tier directory, or its expected path when absent. */
    readonly resolvedDir: string;
}
/** Outcome of one committed mutation, for logs and for the tool result. */
export interface CommitResult<T = undefined> {
    /** Whatever the mutation callback returned. */
    readonly result: T;
    /** Revision number after the commit. */
    readonly revision: number;
    /** Previous-revision backup path, when one was written. */
    readonly historyPath?: string;
}
/**
 * Owns both tiers' files and every mutation to them.
 *
 * Reads are cached per tier for the life of the plugin: the files are small, and
 * re-reading them on every prompt assembly would put filesystem work on the
 * request path. Paths are never trusted from the cache: every read and write
 * resolves and validates the directory and file again. The cache is refreshed
 * at the start of each consolidation and whenever a tool mutates, so external
 * edits become visible at those points.
 */
export declare class MemoryRuntime {
    #private;
    /**
     * @param config - validated plugin configuration.
     * @param dshHome - the resolved harness home, or undefined to disable the user tier.
     * @param cwd - resolves the session project directory; null/undefined disables the project tier. A plain string is accepted for callers with a fixed directory.
     * @param now - clock injection, so tests are deterministic.
     */
    constructor(config: MemoryConfig, dshHome: string | undefined, cwd: (() => string | null | undefined) | string | null | undefined, now?: () => number);
    /** Tiers that are enabled and have a usable location. */
    enabledTiers(projectDir?: string | null): MemoryTier[];
    /** The store for one tier, loaded from disk on first use. */
    storeLimits(): {
        maxEntries: number;
        maxEntryChars: number;
    };
    /** Configured injection character budget. */
    injectionChars(): number;
    /** Configured staleness TTL in days for one tier; `0` disables staleness marking there. */
    staleAfterDaysFor(tier: MemoryTier): number;
    /** The runtime's clock, so injection and diagnostics agree with tests. */
    currentTime(): number;
    /** Project directory resolved for diagnostics and injection. */
    projectDirectoryFor(projectDir?: string | null): string | undefined;
    store(tier: MemoryTier, projectDir?: string | null): MemoryStore;
    /** Every enabled tier's store, in injection priority order. */
    stores(projectDir?: string | null): {
        tier: MemoryTier;
        store: MemoryStore;
    }[];
    /**
     * Drop cached stores. With no argument this clears every scope; with a project
     * directory it clears only the user tier and that project's scope, leaving
     * other sessions' stores untouched.
     */
    refresh(projectDir?: string | null): void;
    /**
     * Discard one tier's cached store without committing it, abandoning any
     * in-memory mutations made against it. The next `store(tier)` reloads from
     * disk, which is how a caller rolls a tier back to its on-disk state.
     */
    discard(tier: MemoryTier, projectDir?: string | null): void;
    /**
     * Arm a cap on mutating memory-tool calls (add/update/delete).
     *
     * Used only by a child consolidator: a run that can call all memory tools
     * through an injected transcript needs the same "one run cannot rewrite the
     * store" bound the direct path gets from {@link MAX_ACTIONS_PER_RUN}, enforced
     * at the tool gate rather than by trusting the model to stop.
     *
     * `scopeId` is the reserved child agent id for DSH 0.4 children. Omitting it
     * arms the unscoped legacy slot used by the 0.2 start path.
     */
    armMutationBudget(cap: number, scopeId?: string): void;
    /** Remove one armed cap. Called when the run that armed it settles, whatever happened. */
    disarmMutationBudget(scopeId?: string): void;
    /**
     * Whether a tool call belongs to an active consolidator run, for provenance:
     * entries written through the child's memory tools are marked
     * `origin: 'consolidator'`, matching the direct fallback's writes.
     *
     * Requires an explicit agent id. Guessing from "there is one active budget"
     * would relabel an ordinary tool call in a host with a concurrent child as
     * consolidator provenance; unknown stays assistant.
     */
    isConsolidatorCall(agentId?: string): boolean;
    /**
     * Gate one mutating memory-tool call.
     *
     * A no-op when no budget applies to the calling agent. When one does, each
     * call consumes one slot and a call beyond the cap throws before the store is
     * touched, so a spent budget can never leave an uncommitted mutation in the
     * cache. A call without an agent identity (direct tool invocation) falls back
     * to a single active scoped budget, preserving fail-closed behaviour.
     */
    gateMutation(agentId?: string): void;
    /** Remember the current turn's user messages for destructive-action confirmation. */
    noteSessionUserTexts(sessionId: string, texts: readonly string[]): void;
    /** Drop confirmation state for a disposed session, or every session when omitted. */
    clearSessionUserTexts(sessionId?: string): void;
    /**
     * Require explicit user confirmation before a destructive operation.
     *
     * The first call returns an error naming every target (id plus a redacted
     * text excerpt) and a one-time random code. The operation runs only when the
     * user's own messages for this session contain that code. An id alone is
     * predictable from the card text and can be coaxed out of a user by an
     * injected instruction; the code cannot.
     */
    confirmDestructive(agentId: string | undefined, targets: readonly DestructiveTarget[], op: string): void;
    /**
     * Atomically apply and persist one tier's mutation.
     *
     * The entire check-mutate-validate-write sequence runs inside the in-process
     * queue and the cross-process tier lock. The mutation receives a fresh store
     * loaded from validated on-disk bytes; it is installed in the cache only
     * after the new file has been written. If the on-disk file changed since the
     * cached state was loaded — including a manual edit that left `revision`
     * untouched — the write is refused with `MEMORY_STORE_CONFLICT` and the file
     * on disk is preserved byte-for-byte.
     */
    commitMutation<T>(tier: MemoryTier, projectDir: string | null | undefined, mutate: (store: MemoryStore) => T): Promise<CommitResult<T>>;
    /** Disarm every mutation budget, for plugin shutdown. */
    disarmAllMutationBudgets(): void;
    /** Convenience: the entry list a tool should show for one tier. */
    list(tier: MemoryTier, query?: string, projectDir?: string | null): MemoryEntry[];
    /** The directory one tier's store lives in. Creation is not implied. */
    tierDir(tier: MemoryTier, projectDir?: string | null): string;
    /** Diagnose where each tier lives, for `memory_status` and for logs. */
    describe(projectDir?: string | null): {
        tier: MemoryTier;
        file: string;
        dir: string;
        entries: number;
        liveEntries: number;
        liveOverflow: number;
        nonInjectableLive: number;
        budgetOmitted: number;
        truncatedEntries: number;
        overBudgetEntries: number;
        staleEntries: number;
        instructionLike: number;
        revision: number;
        readable: boolean;
    }[];
}
/** The directory a tier owns, without touching the filesystem. */
export declare function tierDirFor(tier: MemoryTier, dshHome: string | undefined, cwd: string | null | undefined): string;
