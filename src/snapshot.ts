/**
 * Snapshots: named, restorable points-in-time of the whole memory library.
 *
 * Three properties are deliberate:
 *
 * 1. **A snapshot captures on-disk truth.** Creation validates and reads the
 *    files from disk directly, without clearing the runtime cache, so it never
 *    immortalizes a stale in-memory state and never disrupts a queued write.
 * 2. **Snapshots live outside the tiers they capture.** The project tier is
 *    designed to be committed to a repository; burying backups in it would
 *    pollute the repo and leak personal-tier data into a shared tree. The
 *    snapshot directory therefore sits in the user tier, with the project
 *    tier as fallback for deployments that have no user tier.
 * 3. **Retention is per-kind.** Pre-operation snapshots are frequent and
 *    short-lived; dailies cover slow drift; weeklies cover late discovery.
 *    Each kind keeps its own bound so one chatty kind cannot evict the rest.
 *
 * @module deepseek-memory/snapshot
 */
import { randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { MAX_STORE_FILE_BYTES, STORE_FILE, type MemoryRuntime } from './runtime.ts'
import {
  assertSafeDirectory,
  assertSafeFile,
  ensureSafeDirectory,
  removeSafeFile,
  resolveExistingPath,
} from './path-guard.ts'
import { detectScopeViolation } from './scope.ts'
import type { MemoryTier, StoreFile } from './store.ts'
import { MemoryError, MemoryStore, isValidTimestamp } from './store.ts'

/** Directory (inside the auxiliary tier) holding snapshots. */
export const SNAPSHOT_DIR = 'snapshots'

/** Current snapshot file format. */
export const SNAPSHOT_FORMAT = 1

/** Refuse to read a snapshot larger than this (two bounded store files + JSON overhead). */
export const MAX_SNAPSHOT_FILE_BYTES = 4 * 1_048_576

/** Why a snapshot exists. */
export type SnapshotKind = 'pre-op' | 'pre-restore' | 'daily' | 'weekly' | 'manual'

/**
 * How many snapshots of each kind are kept; oldest first out. `manual` keeps
 * everything — an explicit human request is not pruned by policy.
 */
export const SNAPSHOT_RETENTION: Readonly<Record<SnapshotKind, number>> = {
  'pre-op': 20,
  'pre-restore': 10,
  daily: 7,
  weekly: 4,
  manual: 50,
}

/** Automatic export directories kept inside the export root. */
export const MAX_EXPORT_DIRS = 20

/** One snapshot's payload: both tiers' store files, whole. */
export interface SnapshotFile {
  readonly snapshotVersion: number
  readonly id: string
  readonly kind: SnapshotKind
  /** What caused it, e.g. `auto-load`, `tool`, `memory_arbitrate:adopt`. */
  readonly trigger: string
  /** Creation time, epoch milliseconds. */
  readonly createdAt: number
  /** Project directory this snapshot's project tier came from, when known. */
  readonly projectDir?: string
  /** Whole store files, keyed by tier; a disabled tier is simply absent. */
  readonly tiers: Partial<Record<MemoryTier, StoreFile>>
}

/** One snapshot's identity, as listed. */
export interface SnapshotMeta {
  readonly id: string
  readonly kind: SnapshotKind
  readonly trigger: string
  readonly createdAt: number
  /** Project directory this snapshot's project tier came from, when known. */
  readonly projectDir?: string
  /** Absolute path of the snapshot file. */
  readonly file: string
}

/**
 * Snapshot ids are file names, so the pattern pins the exact format
 * `createSnapshot` produces — kind, ISO timestamp with `:` and `.` rendered
 * as `-`, then an 8-hex-char uuid suffix — and nothing else. The character
 * classes exclude `/`, `\`, and `.` outright: a traversal segment like
 * `daily-1/../../../../tmp/evil0000dead` can no longer satisfy the check the
 * way the previous loose `.*` allowed.
 */
const SNAPSHOT_ID_PATTERN = /^(?:pre-op|pre-restore|daily|weekly|manual)-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{8}$/

/**
 * The directory snapshots live in: inside the user tier, never the project
 * tier. Both capture targets stay outside this directory, so a snapshot can
 * never recursively contain itself or leak into a shared repository.
 */
export function snapshotBaseDir(runtime: MemoryRuntime, projectDir?: string | null): string {
  if (!runtime.enabledTiers(projectDir).includes('user')) {
    throw new MemoryError(
      'snapshots and exports require the user memory tier so they never land inside a project repository. Enable the user tier (or configure a DSH home) and retry.',
      'MEMORY_NO_USER_TIER',
    )
  }
  return runtime.tierDir('user', projectDir)
}

/** Validate the snapshots directory and return the export root under it. */
export function snapshotExportsRoot(runtime: MemoryRuntime, projectDir?: string | null): string {
  const location = snapshotLocation(runtime, projectDir)
  ensureSafeDirectory(location.dir, location.expectedDir, 'the snapshots directory')
  const verified = snapshotLocation(runtime, projectDir)
  return join(verified.resolvedDir, 'exports')
}

interface SnapshotLocation {
  readonly dir: string
  readonly expectedDir: string
  readonly resolvedDir: string
  readonly existed: boolean
}

/**
 * The snapshots directory for one deployment; creation is not implied.
 *
 * The tier directory itself is validated by the runtime, but `snapshots/` is a
 * child directory: a project that ships it as a symlink would redirect snapshot
 * reads, writes, and pruning outside the tier. Every operation validates this
 * path again instead of trusting an earlier result.
 */
function snapshotLocation(runtime: MemoryRuntime, projectDir?: string | null): SnapshotLocation {
  const base = snapshotBaseDir(runtime, projectDir)
  const dir = join(base, SNAPSHOT_DIR)
  const expectedDir = join(resolveExistingPath(base), SNAPSHOT_DIR)
  const label = 'the snapshots directory'
  const existed = assertSafeDirectory(dir, expectedDir, label)
  return {
    dir,
    expectedDir,
    resolvedDir: existed ? realpathSync(dir) : expectedDir,
    existed,
  }
}

/** Snapshot kinds accepted in metadata and files. */
const SNAPSHOT_KINDS: ReadonlySet<string> = new Set(['pre-op', 'pre-restore', 'daily', 'weekly', 'manual'])

function isSnapshotKind(value: unknown): value is SnapshotKind {
  return typeof value === 'string' && SNAPSHOT_KINDS.has(value)
}

/** Read a validated store file for one tier, when it exists and parses. */
function readStoreFile(file: string, resolvedDir: string): StoreFile | undefined {
  if (!assertSafeFile(file, resolvedDir, 'the memory store')) return undefined
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) return undefined
  if (stat.size > MAX_STORE_FILE_BYTES) {
    throw new MemoryError(
      `memory store at ${file} is larger than ${MAX_STORE_FILE_BYTES} bytes; refusing to snapshot a polluted store.`,
      'MEMORY_STORE_MALFORMED',
    )
  }
  let parsed: StoreFile
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8')) as StoreFile
  } catch (error) {
    throw new MemoryError(
      `memory store at ${file} could not be parsed: ${error instanceof Error ? error.message : String(error)}`,
      'MEMORY_STORE_UNREADABLE',
    )
  }
  if (typeof parsed !== 'object' || parsed === null || !Array.isArray(parsed.entries)) {
    throw new MemoryError(`memory store at ${file} has no entries array`, 'MEMORY_STORE_MALFORMED')
  }
  return parsed
}

/**
 * Every enabled tier's on-disk store file, keyed by tier.
 *
 * This reads the validated files directly instead of refreshing the runtime
 * cache: a snapshot can run while a mutation is queued, and clearing the cache
 * there would make that queued mutation see a state it did not load.
 */
export function readCurrentStores(runtime: MemoryRuntime, projectDir?: string | null): Partial<Record<MemoryTier, StoreFile>> {
  const current: Partial<Record<MemoryTier, StoreFile>> = {}
  for (const tier of runtime.enabledTiers(projectDir)) {
    try {
      const dir = runtime.tierDir(tier, projectDir)
      const stat = lstatSync(dir, { throwIfNoEntry: false })
      if (stat === undefined) continue
      const resolvedDir = realpathSync(dir)
      const file = join(dir, STORE_FILE)
      const store = readStoreFile(file, resolvedDir)
      if (store !== undefined) current[tier] = store
    } catch (error) {
      // Path escapes must never be swallowed; an unreadable store is skipped
      // exactly as `memory_status` reports it as unreadable.
      if (error instanceof MemoryError && error.code === 'MEMORY_STORE_ESCAPE') throw error
    }
  }
  return current
}

/**
 * Create one snapshot of the whole library as it exists on disk right now.
 *
 * The store files are read and validated directly from disk, so the captured
 * state is exactly what a restart would load and a queued mutation is never
 * disturbed. A deployment with nothing stored yet is refused rather than
 * snapshotted empty — restoring an empty snapshot would look like data loss
 * and be hard to distinguish from the real thing.
 */
export function createSnapshot(
  runtime: MemoryRuntime,
  kind: SnapshotKind,
  trigger: string,
  now: number = Date.now(),
  projectDir?: string | null,
  options: { allowEmpty?: boolean } = {},
): SnapshotMeta {
  if (!isSnapshotKind(kind)) {
    throw new MemoryError(`"${String(kind)}" is not a snapshot kind.`, 'MEMORY_SNAPSHOT_MALFORMED')
  }
  const tiers = readCurrentStores(runtime, projectDir)
  if (Object.keys(tiers).length === 0 && options.allowEmpty !== true) {
    throw new MemoryError('there is no memory store on disk yet, so there is nothing to snapshot.', 'MEMORY_NOTHING_TO_SNAPSHOT')
  }
  const id = `${kind}-${new Date(now).toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`
  const projectDirForSnapshot = runtime.projectDirectoryFor(projectDir)
  const payload: SnapshotFile = {
    snapshotVersion: SNAPSHOT_FORMAT,
    id,
    kind,
    trigger,
    createdAt: now,
    ...(projectDirForSnapshot === undefined ? {} : { projectDir: projectDirForSnapshot }),
    tiers,
  }
  const initialLocation = snapshotLocation(runtime, projectDir)
  ensureSafeDirectory(initialLocation.dir, initialLocation.expectedDir, 'the snapshots directory')
  // Re-validate after creation, then keep the validated real directory for
  // every write and cleanup below.
  const location = snapshotLocation(runtime, projectDir)
  if (!location.existed) {
    throw new MemoryError(
      `the snapshots directory at ${location.dir} is missing after creation; refusing to write snapshots.`,
      'MEMORY_STORE_ESCAPE',
    )
  }
  const file = join(location.dir, `${id}.json`)
  // Same write-then-rename discipline as the store itself.
  const temp = `${file}.tmp-${process.pid}-${randomUUID()}`
  try {
    writeFileSync(temp, `${JSON.stringify(payload, undefined, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    const finalLocation = snapshotLocation(runtime, projectDir)
    if (!finalLocation.existed || finalLocation.resolvedDir !== location.resolvedDir) {
      throw new MemoryError(
        `the snapshots directory at ${location.dir} changed while a snapshot was being written.`,
        'MEMORY_STORE_ESCAPE',
      )
    }
    renameSync(temp, file)
  } catch (error) {
    try { rmSync(temp, { force: true }) } catch { /* nothing left to clean */ }
    throw error
  }
  // Clean temp files left by crashed snapshot writers. Only regular files are
  // considered; a planted symlink is skipped and never followed or removed.
  try {
    const currentLocation = snapshotLocation(runtime, projectDir)
    for (const name of readdirSync(currentLocation.dir)) {
      if (!name.includes('.tmp-')) continue
      const path = join(currentLocation.dir, name)
      try {
        const stat = lstatSync(path, { throwIfNoEntry: false })
        if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) continue
        if (Date.now() - stat.mtimeMs > 3_600_000) {
          removeSafeFile(path, currentLocation.resolvedDir, 'a snapshot temp file')
        }
      } catch { /* already gone */ }
    }
  } catch { /* best effort */ }
  pruneSnapshots(runtime, projectDir)
  return {
    id,
    kind,
    trigger,
    createdAt: now,
    ...(projectDirForSnapshot === undefined ? {} : { projectDir: projectDirForSnapshot }),
    file,
  }
}

/** Every snapshot, newest first. A missing directory is an empty list, not an error. */
export function listSnapshots(runtime: MemoryRuntime, projectDir?: string | null): SnapshotMeta[] {
  const location = snapshotLocation(runtime, projectDir)
  const dir = location.dir
  if (!location.existed) return []
  const metas: SnapshotMeta[] = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    const file = join(dir, name)
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) continue
    if (stat.size > MAX_SNAPSHOT_FILE_BYTES) continue
    try {
      const resolvedFile = realpathSync(file)
      if (resolvedFile !== join(location.resolvedDir, name)) continue
      const parsed = JSON.parse(readFileSync(resolvedFile, 'utf8')) as Partial<SnapshotFile>
      const expectedId = name.slice(0, -5)
      if (typeof parsed.id !== 'string' || parsed.id !== expectedId
        || !SNAPSHOT_ID_PATTERN.test(parsed.id)
        || !isSnapshotKind(parsed.kind)
        || typeof parsed.trigger !== 'string'
        || !isValidTimestamp(parsed.createdAt)
        || (parsed.projectDir !== undefined && typeof parsed.projectDir !== 'string')) continue
      metas.push({
        id: parsed.id,
        kind: parsed.kind,
        trigger: parsed.trigger,
        createdAt: parsed.createdAt,
        ...(parsed.projectDir === undefined ? {} : { projectDir: parsed.projectDir }),
        file,
      })
    } catch { /* a half-written snapshot is skipped, not fatal */ }
  }
  metas.sort((left, right) => right.createdAt - left.createdAt)
  return metas
}

/** Load and validate one snapshot by id. */
export function loadSnapshot(runtime: MemoryRuntime, id: string, projectDir?: string | null): SnapshotFile {
  if (!SNAPSHOT_ID_PATTERN.test(id)) {
    throw new MemoryError(`"${id}" is not a snapshot id. Call memory_snapshot with action "list" to see the ids.`, 'MEMORY_SNAPSHOT_NOT_FOUND')
  }
  const location = snapshotLocation(runtime, projectDir)
  const dir = location.dir
  const file = join(dir, `${id}.json`)
  const fileStat = lstatSync(file, { throwIfNoEntry: false })
  if (fileStat === undefined) {
    throw new MemoryError(`there is no snapshot with id ${id}. Call memory_snapshot with action "list" to see the ids.`, 'MEMORY_SNAPSHOT_NOT_FOUND')
  }
  // Belt to the regex's suspenders: the id pattern excludes separators, but a
  // symlink swapped into the snapshots directory after the tier location was
  // validated could still redirect the read. Refuse the link itself before any
  // read, then re-check the resolved path sits inside the snapshots directory.
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw new MemoryError(`snapshot at ${file} is a symlink or not a regular file and was not read.`, 'MEMORY_SNAPSHOT_MALFORMED')
  }
  if (fileStat.size > MAX_SNAPSHOT_FILE_BYTES) {
    throw new MemoryError(`snapshot at ${file} is larger than ${MAX_SNAPSHOT_FILE_BYTES} bytes and was not read.`, 'MEMORY_SNAPSHOT_MALFORMED')
  }
  const resolvedFile = realpathSync(file)
  if (resolvedFile !== join(location.resolvedDir, `${id}.json`)) {
    throw new MemoryError(`snapshot at ${file} resolves outside the snapshots directory and was not read.`, 'MEMORY_SNAPSHOT_MALFORMED')
  }
  let parsed: Partial<SnapshotFile>
  try {
    parsed = JSON.parse(readFileSync(resolvedFile, 'utf8')) as Partial<SnapshotFile>
  } catch (error) {
    throw new MemoryError(
      `snapshot at ${file} could not be parsed: ${error instanceof Error ? error.message : String(error)}`,
      'MEMORY_SNAPSHOT_MALFORMED',
    )
  }
  if (parsed.snapshotVersion !== SNAPSHOT_FORMAT || typeof parsed.id !== 'string' || parsed.id !== id
    || !isSnapshotKind(parsed.kind) || typeof parsed.trigger !== 'string'
    || !isValidTimestamp(parsed.createdAt)
    || (parsed.projectDir !== undefined && typeof parsed.projectDir !== 'string')
    || parsed.tiers === null || typeof parsed.tiers !== 'object' || Array.isArray(parsed.tiers)) {
    throw new MemoryError(`snapshot at ${file} is malformed or uses an unsupported format.`, 'MEMORY_SNAPSHOT_MALFORMED')
  }
  // Shell validation is not entry validation. A snapshot file can arrive
  // hand-edited, corrupted, or from a shared project tier, and restore feeds
  // its entries straight into the store through the byte-preserving restore
  // path — so every tier file must pass the same per-entry normalization and
  // bounds the live store enforces on load, before any selection is applied.
  // Entries that survive come back normalized; a file the store would refuse
  // is refused here, with the store's own diagnostic.
  const tiers = parsed.tiers as Record<string, unknown>
  for (const [tierName, tierFile] of Object.entries(tiers)) {
    if (tierName !== 'user' && tierName !== 'project') {
      throw new MemoryError(`snapshot at ${file} carries an unknown tier "${tierName}".`, 'MEMORY_SNAPSHOT_MALFORMED')
    }
    if (tierFile === null || typeof tierFile !== 'object' || Array.isArray(tierFile) || !Array.isArray((tierFile as StoreFile).entries)) {
      throw new MemoryError(`snapshot at ${file} holds no entries array for its ${tierName} tier.`, 'MEMORY_SNAPSHOT_MALFORMED')
    }
    const store = new MemoryStore(tierName, runtime.storeLimits())
    // allowLiveOverflow: a snapshot taken before maxEntries was lowered must
    // remain loadable so the user can restore back down to the new cap.
    store.load(tierFile, `snapshot ${id} (${tierName} tier)`, { allowLiveOverflow: true })
    const violations = store.entries().filter(entry => detectScopeViolation(entry, tierName))
    if (violations.length > 0) {
      throw new MemoryError(
        `snapshot at ${file} holds ${violations.length} card(s) whose scope does not belong in the ${tierName} tier (${violations.map(entry => entry.id).join(', ')}). Refusing to restore an invalid tier snapshot.`,
        'MEMORY_SCOPE_VIOLATION',
      )
    }
    tiers[tierName] = { ...(tierFile as StoreFile), entries: store.entries() }
  }
  return parsed as SnapshotFile
}

/**
 * Enforce per-kind retention. `listSnapshots` returns newest first, so keep the
 * leading `keep` entries and delete the oldest tail. Failures are swallowed:
 * pruning is hygiene, and losing hygiene must never lose the snapshots themselves.
 */
export function pruneSnapshots(runtime: MemoryRuntime, projectDir?: string | null): void {
  const metas = listSnapshots(runtime, projectDir)
  const byKind = new Map<SnapshotKind, SnapshotMeta[]>()
  for (const meta of metas) {
    const bucket = byKind.get(meta.kind)
    if (bucket === undefined) byKind.set(meta.kind, [meta])
    else bucket.push(meta)
  }
  for (const [kind, bucket] of byKind) {
    const keep = SNAPSHOT_RETENTION[kind]
    if (!Number.isFinite(keep) || bucket.length <= keep) continue
    for (const meta of bucket.slice(keep)) {
      try {
        const location = snapshotLocation(runtime, projectDir)
        if (!location.existed) continue
        removeSafeFile(meta.file, location.resolvedDir, 'a snapshot file')
      } catch { /* already gone or no longer safe */ }
    }
  }
}

/** Prune old auto-named export directories, never explicit user destinations. */
export function pruneExports(runtime: MemoryRuntime, projectDir?: string | null): void {
  let root: string
  try {
    root = snapshotExportsRoot(runtime, projectDir)
  } catch {
    return
  }
  const rootStat = lstatSync(root, { throwIfNoEntry: false })
  if (rootStat === undefined || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return
  const resolvedRoot = realpathSync(root)
  const autoPattern = /^export-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{8}$/
  const dirs: string[] = []
  for (const name of readdirSync(root)) {
    if (!autoPattern.test(name)) continue
    const path = join(root, name)
    try {
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) continue
      if (realpathSync(path) !== join(resolvedRoot, name)) continue
      dirs.push(name)
    } catch { /* ignore races */ }
  }
  dirs.sort().reverse()
  for (const name of dirs.slice(MAX_EXPORT_DIRS)) {
    try { rmSync(join(root, name), { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

/**
 * The slow-drift safety net: a daily snapshot when none exists today, a
 * weekly when none exists this ISO week.
 *
 * Runs at plugin load, so "daily" means "the first session of the day" — the
 * store changes so little that finer timing buys nothing. Failures are the
 * caller's to log; a snapshot hiccup must never stop the plugin from loading.
 */
export function maybeAutoSnapshot(runtime: MemoryRuntime, now: number = Date.now(), projectDir?: string | null): SnapshotMeta[] {
  const created: SnapshotMeta[] = []
  const metas = listSnapshots(runtime, projectDir)
  const dayStart = new Date(now)
  dayStart.setHours(0, 0, 0, 0)
  const weekStart = new Date(dayStart)
  // ISO weeks start on Monday.
  weekStart.setDate(weekStart.getDate() - ((weekStart.getDay() + 6) % 7))
  const latestDaily = metas.filter(meta => meta.kind === 'daily')[0]
  const latestWeekly = metas.filter(meta => meta.kind === 'weekly')[0]
  if (latestDaily === undefined || latestDaily.createdAt < dayStart.getTime()) {
    created.push(createSnapshot(runtime, 'daily', 'auto-load', now, projectDir))
  }
  if (latestWeekly === undefined || latestWeekly.createdAt < weekStart.getTime()) {
    created.push(createSnapshot(runtime, 'weekly', 'auto-load', now, projectDir))
  }
  return created
}
