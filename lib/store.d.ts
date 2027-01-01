/** Largest timestamp JavaScript's Date can represent without throwing. */
export declare const MAX_TIMESTAMP_MS = 8640000000000000;
/** Whether a value is a timestamp the Date API can safely format. */
export declare function isValidTimestamp(value: unknown): value is number;
/** A safe timestamp: valid numbers pass through, anything else falls back. */
export declare function normalizeTimestamp(value: unknown, fallback?: number): number;
/** Hard ceiling on entry count per tier. Small on purpose; see the module doc. */
export declare const DEFAULT_MAX_ENTRIES = 50;
/** Hard ceiling on one entry's length, in Unicode code points. */
export declare const DEFAULT_MAX_ENTRY_CHARS = 500;
/** Hard ceiling on how many tags one entry may carry. */
export declare const MAX_TAGS_PER_ENTRY = 32;
/** Hard ceiling on one tag's length, in Unicode code points. */
export declare const MAX_TAG_CHARS = 64;
/** Hard ceiling on one card id's length, in Unicode code points. */
export declare const MAX_ID_CHARS = 64;
/** Hard ceiling on the supersedes chain length. */
export declare const MAX_SUPERSEDES = 32;
/** Hard ceiling on a stored source-session id. */
export declare const MAX_SOURCE_SESSION_CHARS = 128;
/**
 * Current on-disk format. A newer file is refused rather than misread.
 *
 * v2 adds the household-registration fields (`scope`, `subject`, `key`,
 * `status`, `confidence`, `source`, `supersedes`) that conflict detection and
 * the arbitration view are built on. Format 1 files are migrated on load:
 * the v1 fields map deterministically onto v2 defaults, and the migrated
 * state is persisted as v2 on the next commit.
 */
export declare const STORE_FORMAT = 2;
/** The oldest format this build still reads. */
export declare const MIN_READ_FORMAT = 1;
/** Fingerprint marker for a store that had no file on disk when loaded. */
export declare const MISSING_FILE_FINGERPRINT = "missing";
/** Which tier a store belongs to. */
export type MemoryTier = 'user' | 'project';
/**
 * Which layer of the system a memory belongs to.
 *
 * `session` exists in the type system because session-scoped values outrank
 * every persisted card during resolution, but session values are never
 * persisted — writing one would let a transient convention pollute the
 * conflict view forever.
 */
export type MemoryScope = 'session' | 'project' | 'personal-topic' | 'personal-global' | 'imported';
/** Which scopes a tier's store may hold. Anything else is a scope violation. */
export declare const TIER_SCOPES: Readonly<Record<MemoryTier, readonly MemoryScope[]>>;
/** Lifecycle state of one card. */
export type MemoryStatus = 'active' | 'superseded' | 'archived' | 'disputed';
/** How trustworthy the card's value is, independent of where it came from. */
export type MemoryConfidence = 'user-confirmed' | 'high' | 'medium' | 'low';
/** Where the card's information originated. */
export type MemorySource = 'user' | 'assistant' | 'dream' | 'import';
/** One curated memory entry — a card with a household registration, not just text. */
export interface MemoryEntry {
    /** Short stable id, derived from the text so re-adding the same fact is a no-op. */
    readonly id: string;
    /** Which layer this card belongs to; derived from the tier unless set explicitly. */
    readonly scope: MemoryScope;
    /** What the card is about, e.g. 'deepseek-memory', 'math-modeling', 'preference'. */
    readonly subject: string;
    /** The normalized decision point the card answers, e.g. 'assistant-name'. Defaults to the id. */
    readonly key: string;
    /** The remembered fact, one self-contained sentence or two. */
    readonly text: string;
    /** Lifecycle state. Injection reads active/disputed; superseded and archived are kept for replay. */
    readonly status: MemoryStatus;
    /** Trust level, separate from source: a user statement can still be stale, an inference can still be right. */
    readonly confidence: MemoryConfidence;
    /** Where the information came from. */
    readonly source: MemorySource;
    /** Ids of cards this one superseded; kept so every arbitration stays replayable. */
    readonly supersedes: readonly string[];
    /** Free-form labels for the injector's section ordering and manual browsing. */
    readonly tags: readonly string[];
    /** Creation time, epoch milliseconds. */
    readonly createdAt: number;
    /** Last modification time, epoch milliseconds. */
    readonly updatedAt: number;
    /**
     * Last time the card's content was written or explicitly confirmed, epoch
     * milliseconds. Metadata-only edits keep it, so renaming tags cannot make an
     * old unverified fact look fresh again. Falls back to `updatedAt` when absent.
     */
    readonly lastVerifiedAt?: number;
    /** How the entry last changed, for audit and for the UI. */
    readonly origin: 'user' | 'assistant' | 'consolidator' | 'import';
    /** The session that produced the entry, when known. */
    readonly sourceSession?: string;
}
/** The serialized store file. */
export interface StoreFile {
    readonly format: number;
    readonly tier: MemoryTier;
    /** Monotonic revision, bumped by every committed mutation. */
    readonly revision: number;
    readonly updatedAt: number;
    readonly entries: readonly MemoryEntry[];
}
/** A refusal the caller is expected to surface to the model verbatim. */
export declare class MemoryError extends Error {
    /** Stable machine-readable discriminant. */
    readonly code: string;
    /**
     * @param message - teaching text the model can act on.
     * @param code - stable machine-readable discriminant.
     */
    constructor(message: string, code: string);
}
/**
 * Trim, collapse whitespace runs, and drop framing the model already
 * understands — including framing that is *ours*, so a stored entry cannot
 * forge the prompt wrapper and smuggle text out of the untrusted-data block.
 */
export declare function normalizeEntryText(value: string): string;
/** Unicode code-point length, so the cap means the same thing for CJK and Latin. */
export declare function codePointLength(value: string): number;
/**
 * Map a format-1 entry onto format-2 defaults.
 *
 * v1 carried no household registration, so the tier supplies it: a project-tier
 * entry becomes a `project`-scoped card about 'project', a user-tier entry a
 * `personal-global` card about 'preference'. Historical entries default to
 * `high` confidence rather than `user-confirmed`: they have been acted on in
 * real sessions, which is weaker evidence than an explicit confirmation and
 * stronger than a fresh inference — and it leaves room for the user to promote
 * them later through the arbitration view.
 */
export declare function migrateV1Entry(entry: {
    id?: unknown;
    text: string;
    tags: string[];
    createdAt: number;
    updatedAt: number;
    origin: MemoryEntry['origin'];
    sourceSession?: string;
}, tier: MemoryTier): MemoryEntry;
/** Registration fields that distinguish two cards carrying the same text. */
export interface EntryIdRegistration {
    readonly scope?: MemoryScope;
    readonly subject?: string;
    readonly key?: string;
}
/**
 * Derive an entry id from its text, optionally scoped to its registration.
 *
 * With no registration this keeps the historical text-only hash so old stores
 * stay readable. New cards pass their `(scope, subject, key)` so the same
 * wording can legitimately exist under two subjects, scopes, or keys without
 * sharing an id.
 * @param text - normalized entry text.
 * @param registration - optional household-registration fields.
 */
export declare function entryId(text: string, registration?: EntryIdRegistration): string;
/** One in-memory view of a store file, with the invariants enforced in code. */
export declare class MemoryStore {
    #private;
    /** Which tier this store represents. */
    readonly tier: MemoryTier;
    /**
     * @param tier - which tier this store represents.
     * @param limits - the configured ceilings.
     */
    constructor(tier: MemoryTier, limits: {
        maxEntries: number;
        maxEntryChars: number;
    });
    /** Where this state came from, for diagnostics: a path, or `empty`. */
    get source(): string;
    /** Current committed revision. */
    get revision(): number;
    /**
     * The revision this state was loaded from (or last persisted at).
     *
     * Compare against the on-disk file before writing: a mismatch means another
     * writer committed in between, and the write must be refused rather than
     * overwrite entries this process never saw.
     */
    get diskRevision(): number;
    /** SHA-256 of the file bytes this state was loaded from, or `missing`. */
    get diskFingerprint(): string;
    /**
     * Highest live-entry count this state may commit. Normally the configured
     * maximum; in recovery mode it is the count loaded from the over-limit file,
     * so deletions remain possible without allowing the overflow to grow.
     */
    get liveCommitCeiling(): number;
    /** Record the exact revision and file fingerprint that were just persisted. */
    markPersisted(persistedRevision: number, fingerprint: string): void;
    /** When this store was last mutated, epoch milliseconds, or 0 for a fresh store. */
    get updatedAt(): number;
    /** Number of stored entries, including superseded and archived cards. */
    get size(): number;
    /** Number of live (active or disputed, non-staged) entries, the count the entry cap binds. */
    get liveCount(): number;
    /** Live cards above the configured ceiling; non-zero only in recovery mode. */
    get liveOverflow(): number;
    /** A detached copy of every entry, newest update first. */
    entries(): MemoryEntry[];
    /**
     * Load a parsed store file.
     *
     * Formats from {@link MIN_READ_FORMAT} through {@link STORE_FORMAT} are read;
     * older files are migrated in memory (v1 entries gain their household
     * registration from defaults, see {@link migrateV1Entry}) and are persisted
     * as the current format on the next commit. A file written by a *newer*
     * format is refused instead of guessed at, because silently dropping fields
     * the running build does not know about is how a memory store loses data
     * without anyone noticing.
     * @param raw - parsed JSON, however malformed.
     * @param source - where it came from, for diagnostics.
     */
    load(raw: unknown, source: string, options?: {
        allowLiveOverflow?: boolean;
        fingerprint?: string;
    }): void;
    /** The value to serialize. */
    toFile(now: number): StoreFile;
    /**
     * Add one entry.
     *
     * The scope is validated against the tier: a project-tier store holds only
     * `project` cards, a user-tier store only `personal-*` cards. `session` and
     * `imported` are never writable here — session values are never persisted,
     * and imported cards enter through the import flow, not through the model's
     * add tool.
     * @returns the stored entry, plus whether it was newly created.
     * @throws {MemoryError} when the text is invalid, duplicates an existing entry, the scope does not belong in this tier, or the store is full.
     */
    add(input: {
        text: string;
        tags?: readonly string[];
        origin: MemoryEntry['origin'];
        sourceSession?: string;
        now: number;
        scope?: Exclude<MemoryScope, 'session' | 'imported'>;
        subject?: string;
        key?: string;
        confidence?: MemoryConfidence;
        source?: MemorySource;
        supersedes?: readonly string[];
    }): {
        entry: MemoryEntry;
        created: boolean;
        restored: boolean;
        updated: boolean;
    };
    /**
     * Replace one entry's text and tags, keeping its identity and creation time.
     * @throws {MemoryError} when the id is unknown or the replacement is invalid.
     */
    update(input: {
        id: string;
        text?: string;
        tags?: readonly string[];
        subject?: string;
        key?: string;
        origin: MemoryEntry['origin'];
        confidence?: MemoryConfidence;
        source?: MemorySource;
        now: number;
    }): MemoryEntry;
    /**
     * Remove one entry.
     * @throws {MemoryError} when the id is unknown.
     */
    remove(id: string, now: number): MemoryEntry;
    /**
     * Change one card's household-registration fields — status, confidence, and
     * the supersedes chain — as a single replayable arbitration step.
     *
     * This is the write path behind the arbitration console: adopting a value,
     * demoting a loser, or confirming an import never rewrites the card's text
     * or identity, so the audit trail (`who decided what, when`) survives. Only
     * the fields an arbitration can legitimately touch are accepted; text edits
     * go through {@link MemoryStore.update}, which re-validates content.
     * @throws {MemoryError} when the id is unknown.
     */
    adjudicate(input: {
        id: string;
        scope?: MemoryScope;
        status?: MemoryStatus;
        confidence?: MemoryConfidence;
        source?: MemorySource;
        supersedes?: readonly string[];
        origin: MemoryEntry['origin'];
        now: number;
    }): MemoryEntry;
    /**
     * Insert one entry by id, replacing any entry with the same id, without
     * re-validating scope or content.
     *
     * This exists for exactly one caller: snapshot restore. A snapshot's entries
     * were valid when written, and restore must reproduce them byte-for-byte —
     * running them through {@link MemoryStore.add} would re-derive ids from text
     * and reject scopes the write path normally forbids, which turns recovery
     * into a second loss. Every other caller must use the validated paths.
     */
    upsertRestored(entry: MemoryEntry): void;
    /** List entries, optionally narrowed by a literal case-insensitive substring. */
    list(query?: string): MemoryEntry[];
}
