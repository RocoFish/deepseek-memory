/**
 * The runtime that owns the two stores on disk.
 *
 * Two properties matter more than anything else here:
 *
 * 1. **The file is the source of truth and stays plain.** A user must be able to
 *    read it, edit it by hand, diff it in git, and delete a line they dislike.
 *    That is the whole reason the store is JSON rather than a database.
 * 2. **A write is atomic and keeps the previous revision.** Memory that can be
 *    half-written is worse than no memory, and the consolidator is a model: it
 *    will sometimes produce something worse than what it replaced, so the old
 *    revision has to remain recoverable.
 *
 * @module deepseek-memory/runtime
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { renderInjection } from "./injection.js";
import { closeSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { assertSafeDirectory, assertSafeFile, ensureSafeDirectory, removeSafeFile, resolveExistingPath, } from "./path-guard.js";
import { MemoryError, MemoryStore, MISSING_FILE_FINGERPRINT, TIER_SCOPES } from "./store.js";
import { isInstructionRisk, isStaleEntry } from "./risk.js";
import { redactForModel } from "./untrusted.js";
/** Directory (under `$DSH_HOME`) holding the user tier. */
export const USER_MEMORY_DIR = 'memory';
/** Directory (under the project root) holding the project tier. */
export const PROJECT_MEMORY_DIR = '.dsh-memory';
/** The store file name inside a tier directory. */
export const STORE_FILE = 'memory.json';
/** Where previous revisions are kept inside a tier directory. */
export const HISTORY_DIR = 'history';
/**
 * Refuse to read a store file larger than this. A store is a small JSON file;
 * one that has grown past 1 MiB has been corrupted or polluted, and parsing it
 * would spend unbounded memory to produce a store the limits would then reject.
 */
export const MAX_STORE_FILE_BYTES = 1_048_576;
/** How many previous revisions are kept per tier. Oldest backups are pruned first. */
export const MAX_HISTORY_FILES = 20;
/** Total disk budget for a tier's `history/` directory, in bytes. */
export const MAX_HISTORY_BYTES = 5 * 1_048_576;
/** Name of the per-tier lock file serializing commits across processes. */
export const LOCK_FILE = '.memory-store.lock';
/** How long to wait for a contended lock before refusing. */
const LOCK_WAIT_MS = 2_000;
/** Backoff between lock-acquisition attempts. */
const LOCK_RETRY_MS = 25;
/**
 * A lock left behind by a crashed process is reclaimed after this long, so one
 * dead writer cannot lock a tier forever.
 */
const LOCK_STALE_MS = 30_000;
/**
 * Even a live PID's lock is reclaimed after this long. A commit is a small
 * local write; a lock older than several minutes is a leftover, or the PID was
 * reused by an unrelated process.
 */
const LOCK_MAX_AGE_MS = 5 * 60_000;
/** Linux `/proc/<pid>/stat` starttime, used to detect PID reuse. */
function readProcessStartTime(pid) {
    if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0)
        return undefined;
    try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const end = stat.lastIndexOf(')');
        if (end === -1)
            return undefined;
        const fields = stat.slice(end + 1).trim().split(/\s+/);
        // After ")": field 3 is state at index 0, so field 22 (starttime) is 19.
        const value = fields[19];
        return value !== undefined && value !== '' ? value : undefined;
    }
    catch {
        return undefined;
    }
}
/** How long a generated confirmation code stays valid. */
const CONFIRMATION_TTL_MS = 10 * 60_000;
/** Maximum characters of a target's text shown in the confirmation prompt. */
const CONFIRMATION_SUMMARY_CHARS = 80;
/** A short, unpredictable confirmation code (6 random bytes) the user must echo back. */
function newConfirmationCode() {
    const raw = randomBytes(6).toString('hex').toUpperCase();
    return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}
/** Whether a confirmation code appears as a complete token in user text. */
function containsConfirmationCode(text, code) {
    const escaped = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[^A-Za-z0-9-])${escaped}(?:$|[^A-Za-z0-9-])`, 'i').test(text);
}
/** Redacted, bounded text excerpt shown to the user before a destructive action. */
function summarizeTargetText(text) {
    const safe = redactForModel(text).trim();
    if (safe === '')
        return '(no text available)';
    const characters = [...safe];
    return characters.length > CONFIRMATION_SUMMARY_CHARS
        ? `${characters.slice(0, CONFIRMATION_SUMMARY_CHARS).join('')}…`
        : safe;
}
/** SHA-256 of one file's exact bytes, or the missing-file sentinel. */
function fingerprintBytes(bytes) {
    if (bytes === undefined)
        return MISSING_FILE_FINGERPRINT;
    return createHash('sha256').update(bytes).digest('hex');
}
/** Sleep without blocking the event loop, for async lock backoff. */
function delay(milliseconds) {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
}
/** Whether a process id is still alive on this host. */
function isProcessAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        return error.code === 'EPERM';
    }
}
/**
 * Owns both tiers' files and every mutation to them.
 *
 * Reads are cached per tier, and every lookup checks the file bytes against the
 * cached fingerprint before trusting the cache. A hand edit or deletion on disk
 * therefore becomes visible on the next prompt assembly, list, or consolidation
 * instead of waiting for a write conflict or a process restart. Paths are never
 * trusted from the cache: every read and write resolves and validates the
 * directory and file again.
 */
export class MemoryRuntime {
    #stores = new Map();
    #mutationQueues = new Map();
    #config;
    #dshHome;
    /**
     * Default project directory, used when a caller does not supply a per-session
     * one. The plugin resolves the session's own cwd and passes it explicitly;
     * this default keeps unit tests and single-project callers simple.
     */
    #cwd;
    #now;
    /**
     * Per-run caps on mutating memory-tool calls, armed only while a child
     * consolidator runs. Scoped budgets are keyed by the reserved child agent id;
     * the unscoped slot serves the legacy 0.2 start path, which does not expose a
     * reserved child id to its caller. Calls from any other agent see no cap.
     */
    #scopedMutationBudgets = new Map();
    #unscopedMutationBudget;
    #sessionUserTexts = new Map();
    #sessionConfirmations = new Map();
    /**
     * @param config - validated plugin configuration.
     * @param dshHome - the resolved harness home, or undefined to disable the user tier.
     * @param cwd - resolves the session project directory; null/undefined disables the project tier. A plain string is accepted for callers with a fixed directory.
     * @param now - clock injection, so tests are deterministic.
     */
    constructor(config, dshHome, cwd, now = Date.now) {
        this.#config = config;
        this.#dshHome = dshHome;
        this.#cwd = typeof cwd === 'function' ? cwd : () => cwd;
        this.#now = now;
    }
    /**
     * Resolve the project directory for one operation. `undefined` means "use the
     * default"; `null` explicitly disables the project tier for this caller.
     * Passing a session's own cwd is what keeps simultaneous sessions isolated.
     */
    #projectDirFor(projectDir) {
        const value = projectDir === undefined ? this.#cwd() : projectDir;
        return typeof value === 'string' && value.trim() !== '' ? value : undefined;
    }
    /** Cache key for a tier and project directory; the user tier is host-global. */
    #cacheKey(tier, projectDir) {
        if (tier === 'user')
            return 'user';
        return `project\u0000${this.#projectDirFor(projectDir) ?? ''}`;
    }
    /** Tiers that are enabled and have a usable location. */
    enabledTiers(projectDir) {
        const tiers = [];
        const cwd = this.#projectDirFor(projectDir);
        if (this.#config.project && typeof cwd === 'string' && cwd !== '')
            tiers.push('project');
        if (this.#config.user && typeof this.#dshHome === 'string' && this.#dshHome !== '')
            tiers.push('user');
        return tiers;
    }
    /**
     * Resolve and validate one tier's location. The result is not cached as
     * trusted state: callers validate again before every filesystem operation,
     * because a directory or file can be replaced with a symlink after the first
     * check.
     */
    #location(tier, projectDir) {
        const base = tier === 'project' ? this.#projectDirFor(projectDir) ?? '' : this.#dshHome ?? '';
        const leaf = tier === 'project' ? PROJECT_MEMORY_DIR : USER_MEMORY_DIR;
        const dir = join(base, leaf);
        const expectedDir = join(resolveExistingPath(base), leaf);
        const dirLabel = `the ${tier} memory directory`;
        const existed = assertSafeDirectory(dir, expectedDir, dirLabel);
        const resolvedDir = existed ? realpathSync(dir) : expectedDir;
        const file = join(dir, STORE_FILE);
        assertSafeFile(file, resolvedDir, `the ${tier} memory store`);
        return { tier, dir, file, existed, expectedDir, resolvedDir };
    }
    /** The validated `history/` location for a tier directory. */
    #historyLocation(location) {
        const dir = join(location.dir, HISTORY_DIR);
        const expectedDir = join(location.resolvedDir, HISTORY_DIR);
        const label = `the ${location.tier} memory history directory`;
        const existed = assertSafeDirectory(dir, expectedDir, label);
        return {
            dir,
            expectedDir,
            resolvedDir: existed ? realpathSync(dir) : expectedDir,
            existed,
        };
    }
    /** The store for one tier, loaded from disk on first use. */
    storeLimits() {
        return { maxEntries: this.#config.maxEntries, maxEntryChars: this.#config.maxEntryChars };
    }
    /** Configured injection character budget. */
    injectionChars() {
        return this.#config.injectChars;
    }
    /** Configured staleness TTL in days for one tier; `0` disables staleness marking there. */
    staleAfterDaysFor(tier) {
        return tier === 'project' ? this.#config.projectStaleAfterDays : this.#config.staleAfterDays;
    }
    /** The runtime's clock, so injection and diagnostics agree with tests. */
    currentTime() {
        return this.#now();
    }
    /** Project directory resolved for diagnostics and injection. */
    projectDirectoryFor(projectDir) {
        return this.#projectDirFor(projectDir);
    }
    /** Read `memory.json` after re-validating it as a regular file in its tier. */
    #readStoreBytes(location) {
        const label = `the ${location.tier} memory store`;
        if (!assertSafeFile(location.file, location.resolvedDir, label))
            return undefined;
        const size = statSync(location.file).size;
        if (size > MAX_STORE_FILE_BYTES) {
            throw new MemoryError(`memory store at ${location.file} is larger than ${MAX_STORE_FILE_BYTES} bytes, which a curated memory store should never reach. Inspect the file by hand; it may have been polluted.`, 'MEMORY_STORE_MALFORMED');
        }
        // Re-check after stat: the path may have been swapped while sizing it.
        if (!assertSafeFile(location.file, location.resolvedDir, label)) {
            throw new MemoryError(`the ${location.tier} memory store at ${location.file} disappeared while being read. Retry after checking the directory.`, 'MEMORY_STORE_ESCAPE');
        }
        const bytes = readFileSync(location.file);
        if (bytes.length > MAX_STORE_FILE_BYTES) {
            throw new MemoryError(`memory store at ${location.file} is larger than ${MAX_STORE_FILE_BYTES} bytes, which a curated memory store should never reach. Inspect the file by hand; it may have been polluted.`, 'MEMORY_STORE_MALFORMED');
        }
        return bytes;
    }
    /** Parse and load one store from exact on-disk bytes. */
    #loadStoreFromBytes(location, bytes) {
        const store = new MemoryStore(location.tier, {
            maxEntries: this.#config.maxEntries,
            maxEntryChars: this.#config.maxEntryChars,
        });
        if (bytes === undefined)
            return store;
        const fingerprint = fingerprintBytes(bytes);
        let parsed;
        try {
            parsed = JSON.parse(bytes.toString('utf8'));
        }
        catch (error) {
            throw new MemoryError(`memory store at ${location.file} could not be parsed: ${error instanceof Error ? error.message : String(error)}`, 'MEMORY_STORE_UNREADABLE');
        }
        try {
            store.load(parsed, location.file, { fingerprint });
        }
        catch (error) {
            if (error instanceof MemoryError && error.code === 'MEMORY_STORE_OVER_CAPACITY') {
                // A valid file can exceed the live cap after maxEntries is lowered.
                // Load it in recovery mode: reads, updates, and deletions work, while
                // commit validation bounds any write to the loaded live count.
                store.load(parsed, location.file, { allowLiveOverflow: true, fingerprint });
            }
            else {
                throw error;
            }
        }
        return store;
    }
    store(tier, projectDir) {
        const key = this.#cacheKey(tier, projectDir);
        // Validate the current path even on a cache hit, so a directory swapped for
        // a symlink is refused rather than used for a later read or write.
        const location = this.#location(tier, projectDir);
        const bytes = this.#readStoreBytes(location);
        const fingerprint = fingerprintBytes(bytes);
        const cached = this.#stores.get(key);
        // The disk is the source of truth: a manual edit or deletion invalidates
        // the cached copy on the very next read instead of living on until a write.
        if (cached !== undefined && cached.diskFingerprint === fingerprint)
            return cached;
        const store = this.#loadStoreFromBytes(location, bytes);
        this.#stores.set(key, store);
        return store;
    }
    /** Every enabled tier's store, in injection priority order. */
    stores(projectDir) {
        return this.enabledTiers(projectDir).map(tier => ({ tier, store: this.store(tier, projectDir) }));
    }
    /**
     * Drop cached stores. With no argument this clears every scope; with a project
     * directory it clears only the user tier and that project's scope, leaving
     * other sessions' stores untouched.
     */
    refresh(projectDir) {
        if (projectDir === undefined) {
            this.#stores.clear();
            return;
        }
        const projectKey = this.#cacheKey('project', projectDir);
        this.#stores.delete('user');
        this.#stores.delete(projectKey);
    }
    /**
     * Discard one tier's cached store without committing it, abandoning any
     * in-memory mutations made against it. The next `store(tier)` reloads from
     * disk, which is how a caller rolls a tier back to its on-disk state.
     */
    discard(tier, projectDir) {
        this.#stores.delete(this.#cacheKey(tier, projectDir));
    }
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
    armMutationBudget(cap, scopeId) {
        const bounded = Math.max(0, Math.floor(cap));
        if (scopeId === undefined)
            this.#unscopedMutationBudget = bounded;
        else
            this.#scopedMutationBudgets.set(scopeId, bounded);
    }
    /** Remove one armed cap. Called when the run that armed it settles, whatever happened. */
    disarmMutationBudget(scopeId) {
        if (scopeId === undefined)
            this.#unscopedMutationBudget = undefined;
        else
            this.#scopedMutationBudgets.delete(scopeId);
    }
    /**
     * Whether a tool call belongs to an active consolidator run, for provenance:
     * entries written through the child's memory tools are marked
     * `origin: 'consolidator'`, matching the direct fallback's writes.
     *
     * Requires an explicit agent id. Guessing from "there is one active budget"
     * would relabel an ordinary tool call in a host with a concurrent child as
     * consolidator provenance; unknown stays assistant.
     */
    isConsolidatorCall(agentId) {
        if (agentId === undefined || agentId === '')
            return false;
        return this.#scopedMutationBudgets.has(agentId);
    }
    /**
     * Gate one mutating memory-tool call.
     *
     * A no-op when no budget applies to the calling agent. When one does, each
     * call consumes one slot and a call beyond the cap throws before the store is
     * touched, so a spent budget can never leave an uncommitted mutation in the
     * cache. A call without an agent identity (direct tool invocation) falls back
     * to a single active scoped budget, preserving fail-closed behaviour.
     */
    gateMutation(agentId) {
        let remaining;
        let consume;
        if (agentId !== undefined) {
            if (!this.#scopedMutationBudgets.has(agentId))
                return;
            remaining = this.#scopedMutationBudgets.get(agentId);
            consume = (next) => { this.#scopedMutationBudgets.set(agentId, next); };
        }
        else {
            if (this.#scopedMutationBudgets.size > 1
                || (this.#scopedMutationBudgets.size === 1 && this.#unscopedMutationBudget !== undefined)) {
                throw new MemoryError('multiple consolidation runs are active and this memory tool call has no agent id, so its budget cannot be determined. The write was refused instead of guessing which run to charge.', 'MEMORY_MUTATION_BUDGET_AMBIGUOUS');
            }
            if (this.#scopedMutationBudgets.size === 1) {
                const [scope, value] = this.#scopedMutationBudgets.entries().next().value;
                remaining = value;
                consume = (next) => { this.#scopedMutationBudgets.set(scope, next); };
            }
            else if (this.#unscopedMutationBudget !== undefined) {
                remaining = this.#unscopedMutationBudget;
                consume = (next) => { this.#unscopedMutationBudget = next; };
            }
        }
        if (remaining === undefined || consume === undefined)
            return;
        if (remaining <= 0) {
            throw new MemoryError('this memory run has already applied its maximum number of changes. Make no further memory changes and report what you changed.', 'MEMORY_RUN_BUDGET_EXHAUSTED');
        }
        consume(remaining - 1);
    }
    /** Remember the current turn's user messages for destructive-action confirmation. */
    noteSessionUserTexts(sessionId, texts) {
        if (texts.length === 0)
            this.#sessionUserTexts.delete(sessionId);
        else
            this.#sessionUserTexts.set(sessionId, [...texts]);
    }
    /** Drop confirmation state for a disposed session, or every session when omitted. */
    clearSessionUserTexts(sessionId) {
        if (sessionId === undefined) {
            this.#sessionUserTexts.clear();
            this.#sessionConfirmations.clear();
        }
        else {
            this.#sessionUserTexts.delete(sessionId);
            this.#sessionConfirmations.delete(sessionId);
        }
    }
    /**
     * Require explicit user confirmation before a destructive operation.
     *
     * The first call returns an error naming every target (id plus a redacted
     * text excerpt) and a one-time random code. The operation runs only when the
     * user's own messages for this session contain that code. An id alone is
     * predictable from the card text and can be coaxed out of a user by an
     * injected instruction; the code cannot.
     */
    confirmDestructive(agentId, targets, op) {
        if (!this.#config.requireConfirmation || targets.length === 0)
            return;
        if (agentId === undefined || agentId === '') {
            throw new MemoryError('this destructive memory operation requires confirmation, but the tool call carries no agent/session id. Ask the user to confirm the target card before retrying.', 'MEMORY_CONFIRMATION_REQUIRED');
        }
        const ids = [...new Set(targets.map(target => target.id))].sort();
        const idsKey = JSON.stringify(ids);
        const now = this.#now();
        const texts = this.#sessionUserTexts.get(agentId) ?? [];
        let pending = this.#sessionConfirmations.get(agentId);
        // An expired code, or one issued for a different operation or target set,
        // is replaced. A still-valid code for this exact operation stays in force
        // when the user's message simply does not contain it yet: a model retry or
        // an interleaved synthetic message must not invalidate a code the user is
        // about to paste.
        if (pending !== undefined
            && !(pending.expiresAt > now && pending.op === op && pending.idsKey === idsKey)) {
            pending = undefined;
        }
        if (pending !== undefined && containsConfirmationCode(texts.join('\n'), pending.code)) {
            this.#sessionConfirmations.delete(agentId);
            this.#sessionUserTexts.delete(agentId);
            return;
        }
        const code = pending?.code ?? newConfirmationCode();
        if (pending === undefined) {
            this.#sessionConfirmations.set(agentId, {
                op,
                idsKey,
                code,
                expiresAt: now + CONFIRMATION_TTL_MS,
            });
        }
        const lines = targets.map(target => `- ${target.id}: "${summarizeTargetText(target.text)}"`);
        const summary = targets
            .map(target => `${target.id} ("${summarizeTargetText(target.text)}")`)
            .join(', ');
        throw new MemoryError([
            'this destructive memory operation requires explicit user confirmation.',
            'Targets:',
            ...lines,
            `Ask the user to reply with this confirmation code: ${code}`,
            `Only the code in the user's own next message authorizes this one operation; an id alone is not enough. The code is single-use, valid for 10 minutes, and covers ${op} for: ${summary}.`,
        ].join('\n'), 'MEMORY_CONFIRMATION_REQUIRED');
    }
    /** Serialize all mutations for one tier/project inside this runtime. */
    async #withMutationQueue(key, action) {
        const previous = this.#mutationQueues.get(key) ?? Promise.resolve();
        let release;
        const current = new Promise((resolve) => { release = resolve; });
        const tail = previous.then(() => current);
        this.#mutationQueues.set(key, tail);
        await previous;
        try {
            return await action();
        }
        finally {
            release();
            if (this.#mutationQueues.get(key) === tail)
                this.#mutationQueues.delete(key);
        }
    }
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
    async commitMutation(tier, projectDir, mutate) {
        const key = this.#cacheKey(tier, projectDir);
        return this.#withMutationQueue(key, async () => {
            const provisional = this.#location(tier, projectDir);
            ensureSafeDirectory(provisional.dir, provisional.expectedDir, `the ${tier} memory directory`);
            return this.#withLock(provisional, () => this.#commitLocked(tier, key, projectDir, mutate));
        });
    }
    /** The critical section of {@link commitMutation}, holding both locks. */
    #commitLocked(tier, key, projectDir, mutate) {
        // Re-validate under the lock. A directory or file swapped between ensure
        // and lock acquisition is rejected before any store bytes are touched.
        const location = this.#location(tier, projectDir);
        if (!location.existed) {
            throw new MemoryError(`the ${tier} memory directory at ${location.dir} is missing after initialization; refusing to write.`, 'MEMORY_STORE_ESCAPE');
        }
        const currentBytes = this.#readStoreBytes(location);
        const currentFingerprint = fingerprintBytes(currentBytes);
        let currentRevision = 0;
        if (currentBytes !== undefined) {
            try {
                const parsed = JSON.parse(currentBytes.toString('utf8'));
                if (typeof parsed?.revision === 'number' && Number.isFinite(parsed.revision))
                    currentRevision = parsed.revision;
            }
            catch {
                // A malformed on-disk file is handled below as a conflict when a valid
                // cached store exists; otherwise loading it raises MEMORY_STORE_UNREADABLE.
            }
        }
        const cached = this.#stores.get(key);
        if (cached !== undefined
            && (cached.diskFingerprint !== currentFingerprint || cached.diskRevision !== currentRevision)) {
            this.discard(tier, projectDir);
            const change = cached.diskFingerprint === currentFingerprint
                ? `revision ${currentRevision} instead of ${cached.diskRevision}`
                : cached.diskFingerprint === MISSING_FILE_FINGERPRINT
                    ? 'the file appeared on disk'
                    : currentFingerprint === MISSING_FILE_FINGERPRINT
                        ? 'the file was removed from disk'
                        : 'the file contents changed without a matching revision';
            throw new MemoryError(`the ${tier} memory store at ${location.file} changed outside this session since it was loaded (${change}). The write was refused instead of overwriting the manual or external edit; re-read the store and retry.`, 'MEMORY_STORE_CONFLICT');
        }
        // Build a fresh working store from the exact bytes read under the lock.
        // Cache is not modified until the write lands, so a rejected mutation or a
        // failed validation leaves the cached state intact and matches disk.
        const working = this.#loadStoreFromBytes(location, currentBytes);
        const initialRevision = working.revision;
        const result = mutate(working);
        if (working.revision === initialRevision) {
            // The callback made no effective change (for example, adding an entry
            // that is already remembered). Skip the write, history backup, and cache
            // replacement so a no-op cannot consume snapshot/history slots.
            return { result, revision: working.diskRevision };
        }
        const filePayload = working.toFile(this.#now());
        const payload = `${JSON.stringify(filePayload, undefined, 2)}\n`;
        const newFingerprint = fingerprintBytes(Buffer.from(payload, 'utf8'));
        const byteLength = Buffer.byteLength(payload, 'utf8');
        if (byteLength > MAX_STORE_FILE_BYTES) {
            this.discard(tier, projectDir);
            throw new MemoryError(`writing the ${tier} memory store would produce ${byteLength} bytes, above the ${MAX_STORE_FILE_BYTES}-byte ceiling. Remove or archive entries before writing.`, 'MEMORY_STORE_MALFORMED');
        }
        const validation = new MemoryStore(tier, {
            maxEntries: this.#config.maxEntries,
            maxEntryChars: this.#config.maxEntryChars,
        });
        try {
            // Structural and field validation always runs. Overflow is checked
            // against the recovery ceiling below, so a deletion from an over-limit
            // file can commit while a write that grows the overflow cannot.
            validation.load(JSON.parse(payload), location.file, {
                allowLiveOverflow: true,
                fingerprint: newFingerprint,
            });
        }
        catch (error) {
            this.discard(tier, projectDir);
            throw error;
        }
        const ceiling = working.liveCommitCeiling;
        if (validation.liveCount > ceiling) {
            this.discard(tier, projectDir);
            const limitDescription = ceiling === this.#config.maxEntries
                ? `the configured maximum of ${this.#config.maxEntries}`
                : `the recovery ceiling of ${ceiling} live entries loaded from disk`;
            throw new MemoryError(`writing the ${tier} memory store would leave ${validation.liveCount} live entries, above ${limitDescription}. Delete entries to recover before adding or reactivating any card.`, 'MEMORY_STORE_OVER_CAPACITY');
        }
        let historyPath;
        if (this.#config.keepHistory && currentBytes !== undefined) {
            try {
                const history = this.#historyLocation(location);
                ensureSafeDirectory(history.dir, history.expectedDir, `the ${tier} memory history directory`);
                const lockedHistory = this.#historyLocation(location);
                if (!lockedHistory.existed || lockedHistory.resolvedDir !== history.expectedDir) {
                    throw new MemoryError(`the ${tier} memory history directory at ${lockedHistory.dir} could not be verified under the lock.`, 'MEMORY_STORE_ESCAPE');
                }
                // The random suffix keeps two backups made in the same millisecond
                // from colliding; `wx` refuses to follow a pre-created symlink.
                historyPath = join(lockedHistory.dir, `${new Date(this.#now()).toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}.json`);
                writeFileSync(historyPath, currentBytes, { flag: 'wx', mode: 0o600 });
                this.#pruneHistory(lockedHistory.dir, lockedHistory.resolvedDir);
            }
            catch (error) {
                // History is a convenience; losing it must never fail the write itself.
                // The failure is logged so a recurring backup problem is diagnosable.
                console.warn(`[memory] could not keep a history backup for the ${tier} tier: ${error instanceof Error ? error.message : String(error)}`);
                historyPath = undefined;
            }
        }
        // Temp file with a unique name, then rename: an interrupted write leaves
        // the old file intact and a pre-created symlink at the temp path is
        // refused by `wx` instead of followed.
        const temp = `${location.file}.tmp-${process.pid}-${randomUUID()}`;
        try {
            writeFileSync(temp, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
            // Detect a manual edit or symlink swap that landed while this commit was
            // preparing its backup and temp file, before the rename can replace it.
            const finalLocation = this.#location(tier, projectDir);
            const finalBytes = this.#readStoreBytes(finalLocation);
            if (fingerprintBytes(finalBytes) !== currentFingerprint) {
                rmSync(temp, { force: true });
                this.discard(tier, projectDir);
                throw new MemoryError(`the ${tier} memory store at ${location.file} changed while the write was in progress. The write was refused instead of overwriting the external edit; re-read the store and retry.`, 'MEMORY_STORE_CONFLICT');
            }
            renameSync(temp, location.file);
        }
        catch (error) {
            try {
                rmSync(temp, { force: true });
            }
            catch { /* nothing left to clean */ }
            if (error instanceof MemoryError && error.code === 'MEMORY_STORE_CONFLICT')
                throw error;
            this.discard(tier, projectDir);
            throw error;
        }
        working.markPersisted(filePayload.revision, newFingerprint);
        this.#stores.set(key, working);
        return historyPath === undefined
            ? { result, revision: filePayload.revision }
            : { result, revision: filePayload.revision, historyPath };
    }
    /**
     * Run one action holding the tier's lock file.
     *
     * The lock is an exclusive-create file: every process taking this path agrees
     * to create it first and remove it when done, which turns check-then-write
     * into an atomic step across processes. A lock whose owner is dead, whose
     * Linux start time no longer matches its PID (PID reuse), or whose age exceeds
     * {@link LOCK_MAX_AGE_MS} is reclaimed, so a crashed writer cannot lock a tier
     * forever; contention past {@link LOCK_WAIT_MS} is refused rather than queued.
     */
    async #withLock(location, action) {
        const lockPath = join(location.dir, LOCK_FILE);
        const token = randomUUID();
        const deadline = Date.now() + LOCK_WAIT_MS;
        for (;;) {
            try {
                const handle = openSync(lockPath, 'wx', 0o600);
                try {
                    writeFileSync(handle, JSON.stringify({
                        pid: process.pid,
                        token,
                        createdAt: Date.now(),
                        starttime: readProcessStartTime(process.pid),
                    }));
                }
                finally {
                    closeSync(handle);
                }
                break;
            }
            catch (error) {
                if (error.code !== 'EEXIST')
                    throw error;
                this.#assertLockPath(lockPath, location.tier);
                const observed = this.#lockState(lockPath, location.tier);
                if (observed.stale && this.#reclaimLock(lockPath, observed.raw, location.tier)) {
                    continue;
                }
                if (Date.now() >= deadline) {
                    throw new MemoryError(`the ${location.tier} memory store is being written by another process and did not release within ${LOCK_WAIT_MS / 1000} seconds. The write was refused; retry shortly.`, 'MEMORY_STORE_LOCKED');
                }
                await delay(LOCK_RETRY_MS);
            }
        }
        try {
            return action();
        }
        finally {
            this.#releaseLock(lockPath, token);
        }
    }
    /** Refuse a symlink or non-regular file planted at the lock path. */
    #assertLockPath(lockPath, tier) {
        const stat = lstatSync(lockPath, { throwIfNoEntry: false });
        if (stat === undefined)
            return;
        if (stat.isSymbolicLink() || !stat.isFile()) {
            throw new MemoryError(`the ${tier} memory lock at ${lockPath} is a symbolic link or not a regular file; refusing to follow it. Remove it and retry.`, 'MEMORY_STORE_ESCAPE');
        }
    }
    /** Remove the lock only if it still holds this process's token. */
    #releaseLock(lockPath, token) {
        try {
            const stat = lstatSync(lockPath, { throwIfNoEntry: false });
            if (stat === undefined || stat.isSymbolicLink() || !stat.isFile())
                return;
            const raw = readFileSync(lockPath, 'utf8');
            let ownerToken;
            try {
                ownerToken = JSON.parse(raw).token;
            }
            catch {
                ownerToken = undefined;
            }
            if (ownerToken === token)
                unlinkSync(lockPath);
        }
        catch { /* already released or reclaimed */ }
    }
    /** Read one lock and decide whether it can be reclaimed, keeping its raw bytes for compare-and-delete. */
    #lockState(lockPath, tier) {
        this.#assertLockPath(lockPath, tier);
        let raw;
        try {
            raw = readFileSync(lockPath, 'utf8');
        }
        catch {
            return { stale: false, raw: '' };
        }
        let pid;
        let createdAt;
        let starttime;
        try {
            const parsed = JSON.parse(raw);
            if (parsed !== null && typeof parsed === 'object') {
                const record = parsed;
                if (typeof record.pid === 'number' && Number.isInteger(record.pid))
                    pid = record.pid;
                if (typeof record.createdAt === 'number' && Number.isFinite(record.createdAt))
                    createdAt = record.createdAt;
                if (typeof record.starttime === 'string' && record.starttime !== '')
                    starttime = record.starttime;
            }
        }
        catch {
            const legacy = Number(raw.trim());
            if (Number.isInteger(legacy) && legacy > 0)
                pid = legacy;
        }
        let statMtimeMs;
        try {
            const stat = lstatSync(lockPath, { throwIfNoEntry: false });
            if (stat === undefined || stat.isSymbolicLink() || !stat.isFile())
                return { stale: false, raw };
            statMtimeMs = stat.mtimeMs;
        }
        catch {
            return { stale: false, raw };
        }
        if (pid !== undefined && pid > 0) {
            if (!isProcessAlive(pid))
                return { stale: true, raw };
            if (starttime !== undefined) {
                const currentStart = readProcessStartTime(pid);
                if (currentStart !== undefined && currentStart !== starttime)
                    return { stale: true, raw };
            }
            const age = createdAt !== undefined
                ? Date.now() - createdAt
                : statMtimeMs !== undefined ? Date.now() - statMtimeMs : undefined;
            if (age !== undefined && age > LOCK_MAX_AGE_MS)
                return { stale: true, raw };
            return { stale: false, raw };
        }
        return { stale: statMtimeMs !== undefined && Date.now() - statMtimeMs > LOCK_STALE_MS, raw };
    }
    /** Remove a reclaim guard left behind by a crashed reclaimer. */
    #clearStaleReclaimGuard(guardPath) {
        try {
            const stat = lstatSync(guardPath, { throwIfNoEntry: false });
            if (stat === undefined || stat.isSymbolicLink() || !stat.isFile())
                return;
            if (Date.now() - stat.mtimeMs > LOCK_STALE_MS)
                unlinkSync(guardPath);
        }
        catch { /* another reclaimer may be cleaning it */ }
    }
    /**
     * Delete a stale lock only if the file still has the exact bytes observed
     * when it was classified stale. A separate exclusive-create reclaim guard
     * serializes reclaimers, closing the TOCTOU window between re-reading the
     * stale bytes and unlinking a lock another process may just have created.
     */
    #reclaimLock(lockPath, observedRaw, tier) {
        const guardPath = `${lockPath}.reclaim`;
        const guardToken = randomUUID();
        this.#clearStaleReclaimGuard(guardPath);
        let guardHandle;
        try {
            guardHandle = openSync(guardPath, 'wx', 0o600);
        }
        catch {
            return false;
        }
        try {
            writeFileSync(guardHandle, JSON.stringify({
                token: guardToken,
                pid: process.pid,
                createdAt: Date.now(),
            }));
        }
        finally {
            closeSync(guardHandle);
        }
        try {
            this.#assertLockPath(lockPath, tier);
            const currentRaw = readFileSync(lockPath, 'utf8');
            if (currentRaw !== observedRaw)
                return false;
            const stat = lstatSync(lockPath, { throwIfNoEntry: false });
            if (stat === undefined || stat.isSymbolicLink() || !stat.isFile())
                return false;
            unlinkSync(lockPath);
            return true;
        }
        catch {
            return false;
        }
        finally {
            try {
                const raw = readFileSync(guardPath, 'utf8');
                let owner;
                try {
                    owner = JSON.parse(raw).token;
                }
                catch {
                    owner = undefined;
                }
                if (owner === guardToken)
                    unlinkSync(guardPath);
            }
            catch { /* already gone or stale-cleaned */ }
        }
    }
    /**
     * Bound a tier's `history/` directory.
     *
     * Keeps at most {@link MAX_HISTORY_FILES} backups and {@link MAX_HISTORY_BYTES}
     * of backup bytes, deleting the oldest first — backup names are timestamps, so
     * lexical order is chronological. Only regular files are considered and each
     * deletion re-validates the path.
     */
    #pruneHistory(historyDir, resolvedHistoryDir) {
        const names = readdirSync(historyDir).filter(name => name.endsWith('.json')).sort();
        let total = 0;
        const sizes = new Map();
        for (const name of names) {
            const path = join(historyDir, name);
            try {
                const stat = lstatSync(path, { throwIfNoEntry: false });
                if (stat === undefined || stat.isSymbolicLink() || !stat.isFile())
                    continue;
                sizes.set(name, stat.size);
                total += stat.size;
            }
            catch { /* ignore races with external cleanup */ }
        }
        const remove = (name) => {
            const path = join(historyDir, name);
            try {
                if (removeSafeFile(path, resolvedHistoryDir, 'a memory history backup')) {
                    total -= sizes.get(name) ?? 0;
                }
            }
            catch { /* already gone or no longer safe */ }
        };
        while (names.length > MAX_HISTORY_FILES)
            remove(names.shift());
        for (const name of names) {
            if (total <= MAX_HISTORY_BYTES)
                break;
            remove(name);
        }
    }
    /** Disarm every mutation budget, for plugin shutdown. */
    disarmAllMutationBudgets() {
        this.#scopedMutationBudgets.clear();
        this.#unscopedMutationBudget = undefined;
    }
    /** Convenience: the entry list a tool should show for one tier. */
    list(tier, query, projectDir) {
        return this.store(tier, projectDir).list(query);
    }
    /** The directory one tier's store lives in. Creation is not implied. */
    tierDir(tier, projectDir) {
        return this.#location(tier, projectDir).dir;
    }
    /** Diagnose where each tier lives, for `memory_status` and for logs. */
    describe(projectDir) {
        const effectiveProjectDir = this.#projectDirFor(projectDir);
        const subject = effectiveProjectDir === undefined ? undefined : basename(effectiveProjectDir).toLowerCase();
        const hiddenLive = (tier, store) => store.entries().filter((entry) => {
            if (entry.scope === 'imported')
                return false;
            if (entry.status !== 'active' && entry.status !== 'disputed')
                return false;
            if (!TIER_SCOPES[tier].includes(entry.scope))
                return true;
            if (entry.scope === 'personal-topic') {
                return subject === undefined || entry.subject.trim().toLowerCase() !== subject;
            }
            return false;
        }).length;
        let injection;
        try {
            injection = renderInjection(this, projectDir);
        }
        catch {
            injection = undefined;
        }
        const injected = new Set(injection?.rendered.injected ?? []);
        return this.enabledTiers(projectDir).map((tier) => {
            const location = this.#location(tier, projectDir);
            try {
                const store = this.store(tier, projectDir);
                const view = injection?.views.find(candidate => candidate.tier === tier);
                const budgetOmitted = view === undefined
                    ? 0
                    : view.entries.filter(entry => !injected.has(entry)).length;
                const live = store.entries().filter(entry => entry.scope !== 'imported' && (entry.status === 'active' || entry.status === 'disputed'));
                const now = this.#now();
                return {
                    tier,
                    file: location.file,
                    dir: location.dir,
                    entries: store.size,
                    liveEntries: store.liveCount,
                    liveOverflow: store.liveOverflow,
                    nonInjectableLive: hiddenLive(tier, store),
                    budgetOmitted,
                    truncatedEntries: injection?.rendered.truncatedByTier[tier] ?? 0,
                    overBudgetEntries: injection?.rendered.overBudgetByTier[tier] ?? 0,
                    staleEntries: live.filter(entry => isStaleEntry(entry, now, this.staleAfterDaysFor(tier))).length,
                    instructionLike: live.filter(entry => isInstructionRisk(entry)).length,
                    revision: store.revision,
                    readable: true,
                };
            }
            catch {
                return {
                    tier,
                    file: location.file,
                    dir: location.dir,
                    entries: 0,
                    liveEntries: 0,
                    liveOverflow: 0,
                    nonInjectableLive: 0,
                    budgetOmitted: 0,
                    truncatedEntries: 0,
                    overBudgetEntries: 0,
                    staleEntries: 0,
                    instructionLike: 0,
                    revision: 0,
                    readable: false,
                };
            }
        });
    }
}
/** The directory a tier owns, without touching the filesystem. */
export function tierDirFor(tier, dshHome, cwd) {
    return tier === 'project' ? join(cwd ?? '', PROJECT_MEMORY_DIR) : join(dshHome ?? '', USER_MEMORY_DIR);
}
