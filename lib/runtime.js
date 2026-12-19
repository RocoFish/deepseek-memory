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
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { MemoryError, MemoryStore } from "./store.js";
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
 * Resolve every symlink in `path` that can be resolved right now.
 *
 * `realpathSync` fails when the path (or a component of it) does not exist
 * yet, but the tier directories are only created on the first commit. Walking
 * up to the nearest existing ancestor and re-appending the missing tail gives
 * the same answer for the components that already exist, which is what a
 * symlink check needs: a not-yet-created directory cannot be a symlink.
 */
function resolveExistingPath(path) {
    try {
        return realpathSync(path);
    }
    catch {
        const parent = dirname(path);
        if (parent === path)
            return path;
        return join(resolveExistingPath(parent), basename(path));
    }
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
 * Reads are cached per tier for the life of the plugin: the files are small, and
 * re-reading them on every prompt assembly would put filesystem work on the
 * request path. The cache is refreshed at the start of each consolidation and
 * whenever a tool mutates, so external edits become visible at those points.
 */
export class MemoryRuntime {
    #stores = new Map();
    #locations = new Map();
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
     * Resolve (and memoize) one tier's location.
     *
     * Before the location is trusted, every symlink in the path is resolved and
     * the result must land back inside the base the tier belongs to (the session
     * project directory, or `$DSH_HOME`). A `.dsh-memory` that is a symlink
     * pointing elsewhere would otherwise let reads and writes escape into a tree
     * the plugin does not own. The check runs once per location and guards the
     * persistent case; it cannot close the race window between validation and a
     * later read (a link swapped in mid-flight), which is why `commit` re-checks
     * under the tier lock before touching the file.
     */
    #location(tier, projectDir) {
        const key = this.#cacheKey(tier, projectDir);
        const cached = this.#locations.get(key);
        if (cached !== undefined)
            return cached;
        const base = tier === 'project' ? this.#projectDirFor(projectDir) ?? '' : this.#dshHome ?? '';
        const leaf = tier === 'project' ? PROJECT_MEMORY_DIR : USER_MEMORY_DIR;
        const dir = join(base, leaf);
        const resolvedBase = resolveExistingPath(base);
        const resolvedDir = resolveExistingPath(dir);
        if (resolvedDir !== join(resolvedBase, leaf)) {
            throw new MemoryError(`the ${tier} memory directory at ${dir} resolves through a symlink to ${resolvedDir}, which is outside ${resolvedBase}. Refusing to read or write memory outside its own tier directory; remove the symlink or point it back inside.`, 'MEMORY_STORE_ESCAPE');
        }
        const file = join(dir, STORE_FILE);
        if (existsSync(file) && !resolveExistingPath(file).startsWith(`${resolvedDir}${sep}`)) {
            throw new MemoryError(`the ${tier} memory store at ${file} resolves through a symlink to ${resolveExistingPath(file)}, which is outside ${resolvedDir}. Refusing to read or write memory outside its own tier directory; remove the symlink.`, 'MEMORY_STORE_ESCAPE');
        }
        const location = { tier, dir, file, existed: existsSync(dir) };
        this.#locations.set(key, location);
        return location;
    }
    /**
     * Resolve one tier's `history/` directory without allowing it to escape.
     *
     * The store location is checked when first resolved, but history is a child
     * directory: a project that ships `.dsh-memory/history` as a symlink would
     * otherwise turn backup and pruning into write/delete operations in an
     * unrelated tree. Reject any pre-existing history path that is a symlink or
     * does not resolve to exactly the child of the already-validated tier dir.
     */
    #historyDir(location) {
        const historyDir = join(location.dir, HISTORY_DIR);
        if (existsSync(historyDir)) {
            const link = lstatSync(historyDir);
            const resolvedTierDir = resolveExistingPath(location.dir);
            const resolvedHistoryDir = resolveExistingPath(historyDir);
            if (link.isSymbolicLink() || !link.isDirectory() || resolvedHistoryDir !== join(resolvedTierDir, HISTORY_DIR)) {
                throw new MemoryError(`the ${location.tier} memory history directory at ${historyDir} is a symlink or resolves to ${resolvedHistoryDir}, which is outside ${resolvedTierDir}. Refusing to keep history backups outside the tier directory; remove the symlink or point it back inside.`, 'MEMORY_STORE_ESCAPE');
            }
        }
        return historyDir;
    }
    /** The store for one tier, loaded from disk on first use. */
    storeLimits() {
        return { maxEntries: this.#config.maxEntries, maxEntryChars: this.#config.maxEntryChars };
    }
    store(tier, projectDir) {
        const key = this.#cacheKey(tier, projectDir);
        const cached = this.#stores.get(key);
        if (cached !== undefined)
            return cached;
        const location = this.#location(tier, projectDir);
        const store = new MemoryStore(tier, {
            maxEntries: this.#config.maxEntries,
            maxEntryChars: this.#config.maxEntryChars,
        });
        if (existsSync(location.file)) {
            try {
                if (statSync(location.file).size > MAX_STORE_FILE_BYTES) {
                    throw new MemoryError(`memory store at ${location.file} is larger than ${MAX_STORE_FILE_BYTES} bytes, which a curated memory store should never reach. Inspect the file by hand; it may have been polluted.`, 'MEMORY_STORE_MALFORMED');
                }
                const parsed = JSON.parse(readFileSync(location.file, 'utf8'));
                try {
                    store.load(parsed, location.file);
                }
                catch (error) {
                    if (error instanceof MemoryError && error.code === 'MEMORY_STORE_OVER_CAPACITY') {
                        // A valid file can exceed the live cap after maxEntries is lowered.
                        // Load it in recovery mode: reads and deletions work, while commit's
                        // strict self-check refuses to persist an over-limit state.
                        store.load(parsed, location.file, { allowLiveOverflow: true });
                    }
                    else {
                        throw error;
                    }
                }
            }
            catch (error) {
                // A malformed store must not take the plugin down with it: the user can
                // still see the file and fix it, and everything else keeps working.
                throw error instanceof MemoryError
                    ? new MemoryError(`${error.message}`, error.code)
                    : new MemoryError(`memory store at ${location.file} could not be parsed: ${error instanceof Error ? error.message : String(error)}`, 'MEMORY_STORE_UNREADABLE');
            }
        }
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
            this.#locations.clear();
            return;
        }
        const projectKey = this.#cacheKey('project', projectDir);
        this.#stores.delete('user');
        this.#stores.delete(projectKey);
        this.#locations.delete('user');
        this.#locations.delete(projectKey);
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
     * `scopeId` is the reserved child agent id for DSH 0.3 children. Omitting it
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
     */
    isConsolidatorCall(agentId) {
        if (agentId !== undefined) {
            return this.#scopedMutationBudgets.has(agentId) || this.#unscopedMutationBudget !== undefined;
        }
        return this.#unscopedMutationBudget !== undefined || this.#scopedMutationBudgets.size > 0;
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
        if (agentId !== undefined && this.#scopedMutationBudgets.has(agentId)) {
            remaining = this.#scopedMutationBudgets.get(agentId);
            consume = (next) => { this.#scopedMutationBudgets.set(agentId, next); };
        }
        else if (this.#unscopedMutationBudget !== undefined) {
            remaining = this.#unscopedMutationBudget;
            consume = (next) => { this.#unscopedMutationBudget = next; };
        }
        else if (agentId === undefined && this.#scopedMutationBudgets.size === 1) {
            const [scope, value] = this.#scopedMutationBudgets.entries().next().value;
            remaining = value;
            consume = (next) => { this.#scopedMutationBudgets.set(scope, next); };
        }
        if (remaining === undefined || consume === undefined)
            return;
        if (remaining <= 0) {
            throw new MemoryError('this memory run has already applied its maximum number of changes. Make no further memory changes and report what you changed.', 'MEMORY_RUN_BUDGET_EXHAUSTED');
        }
        consume(remaining - 1);
    }
    /**
     * Atomically commit one tier's current state, keeping the previous revision.
     *
     * Two refusal guards, both cheaper than the failures they prevent:
     *
     * - `expected` — the exact store object the caller mutated. If the runtime's
     *   cache was dropped (a `refresh()`) between the caller's mutation and this
     *   commit, the mutations were made to a store the runtime no longer owns, and
     *   persisting here would silently resurrect stale state. Refuse instead.
     * - disk revision — if the file on disk was committed by another process since
     *   this store was loaded, persisting would overwrite entries this process
     *   never saw (a lost update). Refuse instead.
     *
     * Both refusals drop the tier's cached copy so the next read sees the
     * on-disk truth, and throw a {@link MemoryError} whose message the model (or a
     * retry loop) can act on.
     * @param tier - which store to persist.
     * @param expected - the store object the caller mutated, when the caller holds one.
     */
    async commit(tier, expected, projectDir) {
        const store = this.store(tier, projectDir);
        const location = this.#location(tier, projectDir);
        if (expected !== undefined && expected !== store) {
            this.discard(tier, projectDir);
            throw new MemoryError(`the ${tier} memory store was refreshed mid-write, so the pending change was made against a state this session no longer holds. The write was refused rather than risk overwriting newer state; re-read the store and retry.`, 'MEMORY_STORE_STALE');
        }
        mkdirSync(location.dir, { recursive: true, mode: 0o700 });
        // The whole check-and-write sequence runs under the per-tier lock, so two
        // processes cannot pass the revision check against the same base revision
        // and then both write (a lost update either way).
        return await this.#withLock(location, () => {
            // The symlink check at location-resolve time cannot catch a link swapped
            // in afterwards; re-check under the lock, where the read below (and the
            // history backup's read of the same path) cannot race a concurrent
            // symlink replacement. `renameSync` itself never follows a link, so the
            // final write needs no such guard.
            if (existsSync(location.file) && lstatSync(location.file).isSymbolicLink()) {
                throw new MemoryError(`the ${tier} memory store at ${location.file} is a symbolic link; refusing to follow it. Remove the link and retry.`, 'MEMORY_STORE_ESCAPE');
            }
            if (existsSync(location.file)) {
                let diskRevision;
                try {
                    const parsed = JSON.parse(readFileSync(location.file, 'utf8'));
                    if (typeof parsed?.revision === 'number')
                        diskRevision = parsed.revision;
                }
                catch {
                    // An unparseable file is left to the write path below: atomic rename
                    // replaces it whole, which is the same recovery `memory_status` reports.
                    diskRevision = undefined;
                }
                if (diskRevision === undefined && store.diskRevision !== 0) {
                    // Deliberate overwrite of a file this session never parsed — but if the
                    // session loaded a healthy store earlier, the disk file was replaced
                    // from the outside and whatever it held is about to be lost silently.
                    // The overwrite stays (it is the recovery path for a corrupted store);
                    // the warning makes the loss diagnosable.
                    console.warn(`[memory] the ${tier} memory store on disk has no readable revision, but this session loaded revision ${store.diskRevision}. `
                        + 'The file was replaced outside the plugin and will be overwritten; entries it held are lost. '
                        + 'A history backup of the replaced file is kept when history is enabled.');
                }
                if (diskRevision !== undefined && diskRevision !== store.diskRevision) {
                    // Another process committed this tier after we loaded it. Their entries
                    // are real; dropping them silently is the failure a memory store must
                    // not have. Drop the stale cache so the next read sees the truth.
                    this.discard(tier, projectDir);
                    throw new MemoryError(`the ${tier} memory store was changed by another process since this session loaded it (disk revision ${diskRevision}, loaded revision ${store.diskRevision}). The write was refused instead of overwriting the other writer's entries; re-read the store, merge, and retry.`, 'MEMORY_STORE_CONFLICT');
                }
            }
            // Self-check before anything is written: no write path may produce a file
            // the strict loader would refuse. This catches over-limit live counts,
            // entry/tag bounds, and serialized-size overflow before they brick a tier.
            const filePayload = store.toFile(this.#now());
            const payload = `${JSON.stringify(filePayload, undefined, 2)}\n`;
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
                validation.load(JSON.parse(payload), location.file);
            }
            catch (error) {
                this.discard(tier, projectDir);
                throw error;
            }
            let historyPath;
            if (this.#config.keepHistory && existsSync(location.file)) {
                try {
                    const historyDir = this.#historyDir(location);
                    mkdirSync(historyDir, { recursive: true, mode: 0o700 });
                    const resolvedTierDir = resolveExistingPath(location.dir);
                    const resolvedHistoryDir = resolveExistingPath(historyDir);
                    if (lstatSync(historyDir).isSymbolicLink() || resolvedHistoryDir !== join(resolvedTierDir, HISTORY_DIR)) {
                        throw new MemoryError(`the ${tier} memory history directory at ${historyDir} resolves through a symlink to ${resolvedHistoryDir}, which is outside ${resolvedTierDir}. Refusing to keep history backups outside the tier directory; remove the symlink.`, 'MEMORY_STORE_ESCAPE');
                    }
                    // The random suffix keeps two backups made in the same millisecond
                    // from colliding on the timestamp name and silently overwriting each
                    // other. It comes after the timestamp, so lexical order stays
                    // chronological for the pruner. `wx` refuses to follow a pre-created
                    // symlink at the exact backup path.
                    historyPath = join(historyDir, `${new Date(this.#now()).toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}.json`);
                    writeFileSync(historyPath, readFileSync(location.file), { flag: 'wx', mode: 0o600 });
                    this.#pruneHistory(historyDir);
                }
                catch (error) {
                    // History is a convenience; losing it must never fail the write itself.
                    // The failure is logged so a recurring backup problem is diagnosable.
                    console.warn(`[memory] could not keep a history backup for the ${tier} tier: ${error instanceof Error ? error.message : String(error)}`);
                    historyPath = undefined;
                }
            }
            // Temp file with a unique name, then rename: an interrupted write leaves
            // the old file intact, concurrent commits in one process cannot collide on
            // the temp name, and a failed write cleans up after itself.
            const temp = `${location.file}.tmp-${process.pid}-${randomUUID()}`;
            try {
                writeFileSync(temp, payload, { encoding: 'utf8', mode: 0o600 });
                renameSync(temp, location.file);
            }
            catch (error) {
                try {
                    rmSync(temp, { force: true });
                }
                catch { /* nothing left to clean */ }
                throw error;
            }
            store.markPersisted();
            return historyPath === undefined ? { revision: store.revision } : { revision: store.revision, historyPath };
        });
    }
    /**
     * Run one action holding the tier's lock file.
     *
     * The lock is an exclusive-create file: every process taking this path agrees
     * to create it first and remove it when done, which turns check-then-write
     * into an atomic step across processes. A lock whose mtime is older than
     * {@link LOCK_STALE_MS} is reclaimed, so a crashed writer cannot lock a tier
     * forever; contention past {@link LOCK_WAIT_MS} is refused rather than
     * queued, because a commit that cannot land in two seconds is better retried
     * by the caller with fresh state.
     */
    async #withLock(location, action) {
        const lockPath = join(location.dir, LOCK_FILE);
        const token = randomUUID();
        const deadline = Date.now() + LOCK_WAIT_MS;
        for (;;) {
            try {
                const handle = openSync(lockPath, 'wx', 0o600);
                try {
                    writeFileSync(handle, JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }));
                }
                finally {
                    closeSync(handle);
                }
                break;
            }
            catch (error) {
                if (error.code !== 'EEXIST')
                    throw error;
                if (this.#isStaleLock(lockPath)) {
                    try {
                        rmSync(lockPath, { force: true });
                    }
                    catch { /* raced with another reclaimer */ }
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
    /** Remove the lock only if it still holds this process's token. */
    #releaseLock(lockPath, token) {
        try {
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
    /** Whether the lock belongs to a dead process (or is a stale legacy entry). */
    #isStaleLock(lockPath) {
        let raw;
        try {
            raw = readFileSync(lockPath, 'utf8');
        }
        catch {
            return false;
        }
        let pid;
        try {
            const parsed = JSON.parse(raw);
            if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid))
                pid = parsed.pid;
        }
        catch {
            const legacy = Number(raw.trim());
            if (Number.isInteger(legacy) && legacy > 0)
                pid = legacy;
        }
        if (pid !== undefined && pid > 0)
            return !isProcessAlive(pid);
        try {
            return Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS;
        }
        catch {
            return false;
        }
    }
    /**
     * Bound a tier's `history/` directory.
     *
     * Keeps at most {@link MAX_HISTORY_FILES} backups and {@link MAX_HISTORY_BYTES}
     * of backup bytes, deleting the oldest first — backup names are timestamps, so
     * lexical order is chronological. Called after a successful backup; its
     * failures are contained by the caller.
     */
    #pruneHistory(historyDir) {
        const names = readdirSync(historyDir).filter(name => name.endsWith('.json')).sort();
        let total = 0;
        const sizes = new Map();
        for (const name of names) {
            const size = statSync(join(historyDir, name)).size;
            sizes.set(name, size);
            total += size;
        }
        const remove = (name) => {
            try {
                rmSync(join(historyDir, name), { force: true });
            }
            catch { /* already gone */ }
            total -= sizes.get(name) ?? 0;
        };
        // Oldest first.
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
        return this.enabledTiers(projectDir).map((tier) => {
            const location = this.#location(tier, projectDir);
            try {
                const store = this.store(tier, projectDir);
                return {
                    tier,
                    file: location.file,
                    dir: location.dir,
                    entries: store.size,
                    liveEntries: store.liveCount,
                    liveOverflow: store.liveOverflow,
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
