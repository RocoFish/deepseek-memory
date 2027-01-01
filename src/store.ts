/**
 * The memory store: two tiers of small, explicit, plain-text facts.
 *
 * Design stance, taken from how frontier assistants actually do this (Kimi's
 * Memory Space is the reference): memory is deliberately **small and curated**,
 * not a transcript index. The bound is what makes retrieval unnecessary — if the
 * whole store fits in a system-prompt section, there is no ranking problem, no
 * embedding service, and no stale-snapshot problem.
 *
 * Two tiers:
 * - `user` — who the person is: stable preferences, working style, standing
 *   instructions. Lives in `$DSH_HOME/memory/`.
 * - `project` — conventions and decisions that belong to one directory tree.
 *   Lives in `<cwd>/.dsh-memory/`, so it can be committed and shared.
 *
 * The stored file is the source of truth and stays human-readable and
 * hand-editable. Every mutation is atomic (write-then-rename) and keeps the
 * previous revision in `history/`, because a memory store that can be corrupted
 * by an interrupted write is worse than no memory at all.
 *
 * @module deepseek-memory/store
 */
import { createHash } from 'node:crypto'
import { containsSecret, firstSecretField, firstSecretKind } from './secrets.ts'

/** Largest timestamp JavaScript's Date can represent without throwing. */
export const MAX_TIMESTAMP_MS = 8_640_000_000_000_000

/** Whether a value is a timestamp the Date API can safely format. */
export function isValidTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_TIMESTAMP_MS
}

/** A safe timestamp: valid numbers pass through, anything else falls back. */
export function normalizeTimestamp(value: unknown, fallback = 0): number {
  return isValidTimestamp(value) ? value : fallback
}

/** Throw when any string field of a card carries credential-shaped text. */
function assertNoSecretFields(
  fields: import('./secrets.ts').SecretScanFields,
  context: string,
): void {
  const hit = firstSecretField(fields)
  if (hit !== undefined) {
    throw new MemoryError(
      `${context} cannot store credential-shaped text (${hit.label}) in ${hit.field}. Store where the credential lives, not the credential itself.`,
      'MEMORY_SECRET_DETECTED',
    )
  }
}

/** Hard ceiling on entry count per tier. Small on purpose; see the module doc. */
export const DEFAULT_MAX_ENTRIES = 50

/** Hard ceiling on one entry's length, in Unicode code points. */
export const DEFAULT_MAX_ENTRY_CHARS = 500

/** Hard ceiling on how many tags one entry may carry. */
export const MAX_TAGS_PER_ENTRY = 32

/** Hard ceiling on one tag's length, in Unicode code points. */
export const MAX_TAG_CHARS = 64

/** Hard ceiling on one card id's length, in Unicode code points. */
export const MAX_ID_CHARS = 64

/** Hard ceiling on the supersedes chain length. */
export const MAX_SUPERSEDES = 32

/** Hard ceiling on a stored source-session id. */
export const MAX_SOURCE_SESSION_CHARS = 128

/**
 * Current on-disk format. A newer file is refused rather than misread.
 *
 * v2 adds the household-registration fields (`scope`, `subject`, `key`,
 * `status`, `confidence`, `source`, `supersedes`) that conflict detection and
 * the arbitration view are built on. Format 1 files are migrated on load:
 * the v1 fields map deterministically onto v2 defaults, and the migrated
 * state is persisted as v2 on the next commit.
 */
export const STORE_FORMAT = 2

/** The oldest format this build still reads. */
export const MIN_READ_FORMAT = 1

/** Fingerprint marker for a store that had no file on disk when loaded. */
export const MISSING_FILE_FINGERPRINT = 'missing'

/** Which tier a store belongs to. */
export type MemoryTier = 'user' | 'project'

/**
 * Which layer of the system a memory belongs to.
 *
 * `session` exists in the type system because session-scoped values outrank
 * every persisted card during resolution, but session values are never
 * persisted — writing one would let a transient convention pollute the
 * conflict view forever.
 */
export type MemoryScope = 'session' | 'project' | 'personal-topic' | 'personal-global' | 'imported'

/** Which scopes a tier's store may hold. Anything else is a scope violation. */
export const TIER_SCOPES: Readonly<Record<MemoryTier, readonly MemoryScope[]>> = {
  project: ['project'],
  user: ['personal-global', 'personal-topic', 'imported'],
}

/** Lifecycle state of one card. */
export type MemoryStatus = 'active' | 'superseded' | 'archived' | 'disputed'

/** How trustworthy the card's value is, independent of where it came from. */
export type MemoryConfidence = 'user-confirmed' | 'high' | 'medium' | 'low'

/** Where the card's information originated. */
export type MemorySource = 'user' | 'assistant' | 'dream' | 'import'

/** One curated memory entry — a card with a household registration, not just text. */
export interface MemoryEntry {
  /** Short stable id, derived from the text so re-adding the same fact is a no-op. */
  readonly id: string
  /** Which layer this card belongs to; derived from the tier unless set explicitly. */
  readonly scope: MemoryScope
  /** What the card is about, e.g. 'deepseek-memory', 'math-modeling', 'preference'. */
  readonly subject: string
  /** The normalized decision point the card answers, e.g. 'assistant-name'. Defaults to the id. */
  readonly key: string
  /** The remembered fact, one self-contained sentence or two. */
  readonly text: string
  /** Lifecycle state. Injection reads active/disputed; superseded and archived are kept for replay. */
  readonly status: MemoryStatus
  /** Trust level, separate from source: a user statement can still be stale, an inference can still be right. */
  readonly confidence: MemoryConfidence
  /** Where the information came from. */
  readonly source: MemorySource
  /** Ids of cards this one superseded; kept so every arbitration stays replayable. */
  readonly supersedes: readonly string[]
  /** Free-form labels for the injector's section ordering and manual browsing. */
  readonly tags: readonly string[]
  /** Creation time, epoch milliseconds. */
  readonly createdAt: number
  /** Last modification time, epoch milliseconds. */
  readonly updatedAt: number
  /**
   * Last time the card's content was written or explicitly confirmed, epoch
   * milliseconds. Metadata-only edits keep it, so renaming tags cannot make an
   * old unverified fact look fresh again. Falls back to `updatedAt` when absent.
   */
  readonly lastVerifiedAt?: number
  /** How the entry last changed, for audit and for the UI. */
  readonly origin: 'user' | 'assistant' | 'consolidator' | 'import'
  /** The session that produced the entry, when known. */
  readonly sourceSession?: string
}

/** The serialized store file. */
export interface StoreFile {
  readonly format: number
  readonly tier: MemoryTier
  /** Monotonic revision, bumped by every committed mutation. */
  readonly revision: number
  readonly updatedAt: number
  readonly entries: readonly MemoryEntry[]
}

/** A refusal the caller is expected to surface to the model verbatim. */
export class MemoryError extends Error {
  /** Stable machine-readable discriminant. */
  readonly code: string

  /**
   * @param message - teaching text the model can act on.
   * @param code - stable machine-readable discriminant.
   */
  constructor(message: string, code: string) {
    super(message)
    this.name = 'MemoryError'
    this.code = code
  }
}

/**
 * Trim, collapse whitespace runs, and drop framing the model already
 * understands — including framing that is *ours*, so a stored entry cannot
 * forge the prompt wrapper and smuggle text out of the untrusted-data block.
 */
export function normalizeEntryText(value: string): string {
  return value
    // Strip the wrapper tags including attribute/whitespace variants, so a
    // stored entry cannot forge a closing boundary with `</untrusted-data >`,
    // an attribute, or a newline before the bracket.
    .replace(/<\/?\s*system-reminder\b[^>]*>/gi, ' ')
    .replace(/<\/?\s*untrusted-data\b[^>]*>/gi, ' ')
    // Control characters (including bare CR, NUL, and Unicode line/paragraph
    // separators) become spaces before whitespace is collapsed.
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/[ \t\u00a0]+/g, ' ')
    .trim()
}

/** Unicode code-point length, so the cap means the same thing for CJK and Latin. */
export function codePointLength(value: string): number {
  return [...value].length
}

/** Normalize one scope value, refusing anything outside the closed union. */
function normalizeScope(value: unknown, fallback: MemoryScope): MemoryScope {
  return value === 'session' || value === 'project' || value === 'personal-topic'
    || value === 'personal-global' || value === 'imported'
    ? value
    : fallback
}

/** Normalize a subject/key string: strip control characters, trim, and bound by code point. */
function normalizeLabel(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback
  const trimmed = value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim()
  if (trimmed === '') return fallback
  const characters = [...trimmed]
  return characters.length > MAX_TAG_CHARS ? characters.slice(0, MAX_TAG_CHARS).join('') : trimmed
}

/** Normalize one status value. */
function normalizeStatus(value: unknown): MemoryStatus {
  return value === 'superseded' || value === 'archived' || value === 'disputed' ? value : 'active'
}

/** Normalize one origin value; unknown values degrade to consolidator. */
function normalizeOrigin(value: unknown): MemoryEntry['origin'] {
  return value === 'user' || value === 'assistant' || value === 'import' ? value : 'consolidator'
}

/** Default confidence/source for a write from one origin. */
function defaultProvenance(origin: MemoryEntry['origin']): { confidence: MemoryConfidence; source: MemorySource } {
  if (origin === 'user') return { confidence: 'user-confirmed', source: 'user' }
  if (origin === 'assistant') return { confidence: 'high', source: 'assistant' }
  if (origin === 'import') return { confidence: 'medium', source: 'import' }
  return { confidence: 'medium', source: 'assistant' }
}

/** Live cards compete for the configured budget; imported staging cards do not. */
function isLiveEntry(entry: MemoryEntry): boolean {
  return entry.scope !== 'imported' && (entry.status === 'active' || entry.status === 'disputed')
}

/** Validate a bounded readonly list of ids, such as supersedes. */
function validateIdList(value: unknown, source: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    throw new MemoryError(
      `memory store at ${source} has a supersedes value that is not an array.`,
      'MEMORY_STORE_MALFORMED',
    )
  }
  if (value.length > MAX_SUPERSEDES) {
    throw new MemoryError(
      `memory store at ${source} has a supersedes list longer than ${MAX_SUPERSEDES} ids.`,
      'MEMORY_STORE_MALFORMED',
    )
  }
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new MemoryError(
        `memory store at ${source} has a non-string supersedes id.`,
        'MEMORY_STORE_MALFORMED',
      )
    }
    result.push(validateId(item, source))
  }
  return result
}

/** Validate an explicitly supplied id against path and token syntax. */
function validateId(value: string, source: string): string {
  const trimmed = value.trim()
  if (trimmed === ''
    || codePointLength(trimmed) > MAX_ID_CHARS
    || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(trimmed)
    || trimmed.includes('..')
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(trimmed)) {
    throw new MemoryError(
      `memory store at ${source} has an invalid entry id "${value}"; ids must start with an alphanumeric character, contain only ASCII letters, digits, dot, underscore, or hyphen, and not be a reserved device name`,
      'MEMORY_STORE_MALFORMED',
    )
  }
  return trimmed
}

/** Normalize one confidence value. */
function normalizeConfidence(value: unknown): MemoryConfidence {
  return value === 'user-confirmed' || value === 'medium' || value === 'low' ? value : 'high'
}

/** Normalize one source value. */
function normalizeSource(value: unknown, origin: MemoryEntry['origin']): MemorySource {
  if (value === 'user' || value === 'assistant' || value === 'dream' || value === 'import') return value
  if (origin === 'user') return 'user'
  if (origin === 'import') return 'import'
  return 'assistant'
}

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
export function migrateV1Entry(entry: {
  id?: unknown
  text: string
  tags: string[]
  createdAt: number
  updatedAt: number
  origin: MemoryEntry['origin']
  sourceSession?: string
}, tier: MemoryTier): MemoryEntry {
  const scope: MemoryScope = tier === 'project' ? 'project' : 'personal-global'
  const id = typeof entry.id === 'string' && entry.id !== '' ? entry.id : entryId(entry.text)
  return {
    id,
    scope,
    subject: scope === 'project' ? 'project' : 'preference',
    key: id,
    text: entry.text,
    status: 'active',
    confidence: 'high',
    source: normalizeSource(undefined, entry.origin),
    supersedes: [],
    tags: entry.tags,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    origin: entry.origin,
    ...(entry.sourceSession === undefined ? {} : { sourceSession: entry.sourceSession }),
  }
}

/**
 * Normalize and bound one entry's tags.
 *
 * The same rule runs on the write path and on load, so a hand-edited file faces
 * exactly the invariants the store itself enforces.
 * @param tags - raw tag strings.
 * @param source - what is being validated, for the error message.
 * @throws {MemoryError} when there are too many tags or one tag is too long.
 */
function validateTags(tags: readonly string[], source: string): string[] {
  const cleaned: string[] = []
  for (const tag of tags) {
    const trimmed = tag.trim()
    if (trimmed === '') continue
    if (codePointLength(trimmed) > MAX_TAG_CHARS) {
      throw new MemoryError(
        `${source} carries a tag of ${codePointLength(trimmed)} characters, above the maximum of ${MAX_TAG_CHARS}. Shorten the tag and try again.`,
        'MEMORY_TAGS_INVALID',
      )
    }
    cleaned.push(trimmed)
  }
  if (cleaned.length > MAX_TAGS_PER_ENTRY) {
    throw new MemoryError(
      `${source} carries ${cleaned.length} tags on one entry, above the maximum of ${MAX_TAGS_PER_ENTRY}. Remove some tags and try again.`,
      'MEMORY_TAGS_INVALID',
    )
  }
  return cleaned
}

/** Stable 64-bit id hash; old 8-hex ids remain readable and are deduplicated by text. */
function hashText(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16)
}

/** Registration fields that distinguish two cards carrying the same text. */
export interface EntryIdRegistration {
  readonly scope?: MemoryScope
  readonly subject?: string
  readonly key?: string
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
export function entryId(text: string, registration?: EntryIdRegistration): string {
  const normalized = normalizeEntryText(text).toLowerCase()
  if (registration === undefined) return `m${hashText(normalized)}`
  const discriminator = JSON.stringify([
    registration.scope ?? '',
    registration.subject ?? '',
    registration.key ?? '',
  ])
  return `m${hashText(`${discriminator}\u0000${normalized}`)}`
}

/** Default subject for one scope, matching the historical add defaults. */
function defaultSubjectFor(scope: MemoryScope): string {
  return scope === 'project' ? 'project' : scope === 'personal-topic' ? 'general' : 'preference'
}

/** Whether two stored texts are the same normalized fact. */
function sameText(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase()
}

/** One in-memory view of a store file, with the invariants enforced in code. */
export class MemoryStore {
  #entries: MemoryEntry[] = []
  #revision = 0
  #updatedAt = 0
  #source = 'empty'
  /**
   * The revision this in-memory state was loaded from (or last persisted at).
   *
   * `commit` compares this against the revision actually on disk, so a write
   * that would overwrite another process's committed entries is refused instead
   * of silently dropping them. Mutations bump {@link MemoryStore.revision} but
   * never this — the disk has not moved until a commit lands.
   */
  #diskRevision = 0
  /** SHA-256 of the exact on-disk bytes this state was loaded from. */
  #diskFingerprint: string = MISSING_FILE_FINGERPRINT
  /**
   * Live-entry count observed when the state was loaded. Used only to bound
   * recovery writes: an already-over-capacity file may shrink, but may not grow.
   */
  #loadedLiveCount = 0

  /** Which tier this store represents. */
  readonly tier: MemoryTier
  readonly #limits: { maxEntries: number; maxEntryChars: number }

  /**
   * @param tier - which tier this store represents.
   * @param limits - the configured ceilings.
   */
  constructor(tier: MemoryTier, limits: { maxEntries: number; maxEntryChars: number }) {
    this.tier = tier
    this.#limits = limits
  }

  /** Where this state came from, for diagnostics: a path, or `empty`. */
  get source(): string {
    return this.#source
  }

  /** Current committed revision. */
  get revision(): number {
    return this.#revision
  }

  /**
   * The revision this state was loaded from (or last persisted at).
   *
   * Compare against the on-disk file before writing: a mismatch means another
   * writer committed in between, and the write must be refused rather than
   * overwrite entries this process never saw.
   */
  get diskRevision(): number {
    return this.#diskRevision
  }

  /** SHA-256 of the file bytes this state was loaded from, or `missing`. */
  get diskFingerprint(): string {
    return this.#diskFingerprint
  }

  /**
   * Highest live-entry count this state may commit. Normally the configured
   * maximum; in recovery mode it is the count loaded from the over-limit file,
   * so deletions remain possible without allowing the overflow to grow.
   */
  get liveCommitCeiling(): number {
    return Math.max(this.#limits.maxEntries, this.#loadedLiveCount)
  }

  /** Record the exact revision and file fingerprint that were just persisted. */
  markPersisted(persistedRevision: number, fingerprint: string): void {
    this.#diskRevision = persistedRevision
    this.#diskFingerprint = fingerprint
  }

  /** When this store was last mutated, epoch milliseconds, or 0 for a fresh store. */
  get updatedAt(): number {
    return this.#updatedAt
  }

  /** Number of stored entries, including superseded and archived cards. */
  get size(): number {
    return this.#entries.length
  }

  /** Number of live (active or disputed, non-staged) entries, the count the entry cap binds. */
  get liveCount(): number {
    return this.#entries.filter(isLiveEntry).length
  }

  /** Live cards above the configured ceiling; non-zero only in recovery mode. */
  get liveOverflow(): number {
    return Math.max(0, this.liveCount - this.#limits.maxEntries)
  }

  /** A detached copy of every entry, newest update first. */
  entries(): MemoryEntry[] {
    return [...this.#entries].sort((left, right) => right.updatedAt - left.updatedAt)
  }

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
  load(raw: unknown, source: string, options: { allowLiveOverflow?: boolean; fingerprint?: string } = {}): void {
    if (raw === null || typeof raw !== 'object') {
      throw new MemoryError(`memory store at ${source} is not an object`, 'MEMORY_STORE_MALFORMED')
    }
    const file = raw as Partial<StoreFile>
    if (typeof file.format !== 'number' || file.format < MIN_READ_FORMAT || file.format > STORE_FORMAT) {
      throw new MemoryError(
        `memory store at ${source} uses format ${String(file.format)} but this build reads formats ${MIN_READ_FORMAT} through ${STORE_FORMAT}`,
        'MEMORY_STORE_FORMAT',
      )
    }
    if (!Array.isArray(file.entries)) {
      throw new MemoryError(`memory store at ${source} has no entries array`, 'MEMORY_STORE_MALFORMED')
    }
    // Whole-file bounds are enforced on load, not just on write: a hand-edited
    // or externally corrupted file must not bloat memory or blow the injection
    // budget the moment it is read. Malformed entries are refused instead of
    // silently dropped, because the next write would otherwise erase them from
    // disk without anyone seeing what was lost.
    const loaded: MemoryEntry[] = []
    const seenIds = new Set<string>()
    for (const [index, candidate] of file.entries.entries()) {
      if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
        throw new MemoryError(
          `memory store at ${source} has a non-object entry at index ${index}.`,
          'MEMORY_STORE_MALFORMED',
        )
      }
      const entry = candidate as Partial<MemoryEntry>
      if (typeof entry.text !== 'string') {
        throw new MemoryError(
          `memory store at ${source} has an entry without text at index ${index}.`,
          'MEMORY_STORE_MALFORMED',
        )
      }
      const text = normalizeEntryText(entry.text)
      if (text === '') {
        throw new MemoryError(
          `memory store at ${source} has an empty entry at index ${index}.`,
          'MEMORY_STORE_MALFORMED',
        )
      }
      const length = codePointLength(text)
      if (length > this.#limits.maxEntryChars) {
        throw new MemoryError(
          `memory store at ${source} holds an entry of ${length} characters, above the configured maximum of ${this.#limits.maxEntryChars}. Shorten it in the file and try again.`,
          'MEMORY_STORE_MALFORMED',
        )
      }
      if (entry.id !== undefined && (typeof entry.id !== 'string' || entry.id.trim() === '')) {
        throw new MemoryError(
          `memory store at ${source} has an entry with an invalid id at index ${index}.`,
          'MEMORY_STORE_MALFORMED',
        )
      }
      const id = typeof entry.id === 'string' ? validateId(entry.id, source) : entryId(text)
      if (seenIds.has(id)) {
        throw new MemoryError(
          `memory store at ${source} has duplicate entry id ${id} at index ${index}.`,
          'MEMORY_STORE_MALFORMED',
        )
      }
      seenIds.add(id)
      if (entry.sourceSession !== undefined) {
        if (typeof entry.sourceSession !== 'string'
          || codePointLength(entry.sourceSession) > MAX_SOURCE_SESSION_CHARS) {
          throw new MemoryError(
            `memory store at ${source} has a sourceSession longer than ${MAX_SOURCE_SESSION_CHARS} characters or not a string.`,
            'MEMORY_STORE_MALFORMED',
          )
        }
      }
      if (entry.tags !== undefined && !Array.isArray(entry.tags)) {
        throw new MemoryError(
          `memory store at ${source} has tags that are not an array.`,
          'MEMORY_STORE_MALFORMED',
        )
      }
      if (Array.isArray(entry.tags) && entry.tags.some(tag => typeof tag !== 'string')) {
        throw new MemoryError(
          `memory store at ${source} has a non-string tag.`,
          'MEMORY_STORE_MALFORMED',
        )
      }
      const tags = validateTags(Array.isArray(entry.tags) ? entry.tags as string[] : [], source)
      const origin = normalizeOrigin(entry.origin)
      if (file.format === 1) {
        loaded.push(migrateV1Entry({
          id,
          text,
          tags,
          createdAt: normalizeTimestamp(entry.createdAt, 0),
          updatedAt: normalizeTimestamp(entry.updatedAt, 0),
          origin,
          ...(entry.sourceSession === undefined ? {} : { sourceSession: entry.sourceSession }),
        }, this.tier))
        continue
      }
      const scope = normalizeScope(entry.scope, this.tier === 'project' ? 'project' : 'personal-global')
      const lastVerifiedAt = isValidTimestamp(entry.lastVerifiedAt) ? entry.lastVerifiedAt : undefined
      loaded.push({
        id,
        scope,
        subject: normalizeLabel(entry.subject, scope === 'project' ? 'project' : scope === 'personal-global' ? 'preference' : 'general'),
        key: normalizeLabel(entry.key, id),
        text,
        status: normalizeStatus(entry.status),
        confidence: normalizeConfidence(entry.confidence),
        source: normalizeSource(entry.source, origin),
        supersedes: validateIdList(entry.supersedes, source),
        tags,
        createdAt: normalizeTimestamp(entry.createdAt, 0),
        updatedAt: normalizeTimestamp(entry.updatedAt, 0),
        ...(lastVerifiedAt === undefined ? {} : { lastVerifiedAt }),
        origin,
        ...(entry.sourceSession === undefined ? {} : { sourceSession: entry.sourceSession }),
      })
    }
    // The entry cap binds live cards only: superseded and archived cards are
    // kept for replay and must not crowd out facts that are actually in force.
    const liveCount = loaded.filter(isLiveEntry).length
    if (liveCount > this.#limits.maxEntries && options.allowLiveOverflow !== true) {
      throw new MemoryError(
        `memory store at ${source} holds ${liveCount} live entries, above the configured maximum of ${this.#limits.maxEntries}. Remove some entries in the file and try again.`,
        'MEMORY_STORE_OVER_CAPACITY',
      )
    }
    this.#entries = loaded
    this.#revision = normalizeTimestamp(file.revision, 0)
    this.#diskRevision = this.#revision
    this.#diskFingerprint = options.fingerprint ?? MISSING_FILE_FINGERPRINT
    this.#loadedLiveCount = liveCount
    this.#updatedAt = normalizeTimestamp(file.updatedAt, 0)
    this.#source = source
  }

  /** The value to serialize. */
  toFile(now: number): StoreFile {
    return {
      format: STORE_FORMAT,
      tier: this.tier,
      revision: this.#revision,
      updatedAt: now,
      entries: this.entries(),
    }
  }

  /** Validate one candidate text against the configured ceilings. */
  #validateText(text: string): string {
    const normalized = normalizeEntryText(text)
    if (normalized === '') {
      throw new MemoryError('a memory entry cannot be empty', 'MEMORY_EMPTY_ENTRY')
    }
    const length = codePointLength(normalized)
    if (length > this.#limits.maxEntryChars) {
      throw new MemoryError(
        `a memory entry is limited to ${this.#limits.maxEntryChars} characters but this one is ${length}. `
        + 'Shorten it to one self-contained fact; split unrelated facts into separate entries.',
        'MEMORY_ENTRY_TOO_LONG',
      )
    }
    if (containsSecret(normalized)) {
      throw new MemoryError(
        `a memory entry cannot store credential-shaped text (${firstSecretKind(normalized) ?? 'secret'}). `
        + 'Store where the credential lives, not the credential itself.',
        'MEMORY_SECRET_DETECTED',
      )
    }
    return normalized
  }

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
    text: string
    tags?: readonly string[]
    origin: MemoryEntry['origin']
    sourceSession?: string
    now: number
    scope?: Exclude<MemoryScope, 'session' | 'imported'>
    subject?: string
    key?: string
    confidence?: MemoryConfidence
    source?: MemorySource
    supersedes?: readonly string[]
  }): { entry: MemoryEntry; created: boolean; restored: boolean; updated: boolean } {
    const text = this.#validateText(input.text)
    const scope = input.scope ?? (this.tier === 'project' ? 'project' : 'personal-global')
    if (!TIER_SCOPES[this.tier].includes(scope)) {
      throw new MemoryError(
        `scope "${scope}" does not belong in the ${this.tier} memory tier; this tier holds: ${TIER_SCOPES[this.tier].join(', ')}. `,
        'MEMORY_SCOPE_VIOLATION',
      )
    }
    const requestedSubject = input.subject !== undefined && input.subject.trim() !== ''
      ? normalizeLabel(input.subject, defaultSubjectFor(scope))
      : undefined
    const requestedKey = input.key !== undefined && input.key.trim() !== ''
      ? normalizeLabel(input.key, '')
      : undefined
    // With no registration fields the historical loose text dedupe still
    // applies. Supplying scope, subject, or key makes the match strict so two
    // legitimate registrations of the same wording stay separate cards.
    const strictRegistration = input.scope !== undefined
      || requestedSubject !== undefined
      || requestedKey !== undefined
    const importedDuplicate = this.#entries.find(entry =>
      entry.scope === 'imported' && sameText(entry.text, text))
    if (importedDuplicate !== undefined) {
      throw new MemoryError(
        `that text is staged as imported card ${importedDuplicate.id}; confirm or remove the imported card before adding it again.`,
        'MEMORY_ENTRY_DUPLICATE',
      )
    }
    const duplicate = this.#entries.find((entry) => {
      if (!sameText(entry.text, text)) return false
      if (!strictRegistration) return true
      if (entry.scope !== scope) return false
      if (requestedSubject !== undefined && entry.subject !== requestedSubject) return false
      if (requestedKey !== undefined && entry.key !== requestedKey) return false
      return true
    })
    if (duplicate !== undefined) {
      if (isLiveEntry(duplicate)) {
        return { entry: duplicate, created: false, restored: false, updated: false }
      }
      // A dead card with the same fact is reactivated instead of silently
      // reporting "already remembered" while leaving an archived version dead.
      if (this.liveCount >= this.#limits.maxEntries) {
        throw new MemoryError(
          `this memory tier already holds its maximum of ${this.#limits.maxEntries} live entries, so archived card ${duplicate.id} cannot be reactivated. Remove or archive another card first.`,
          'MEMORY_STORE_FULL',
        )
      }
      const provenance = defaultProvenance(input.origin)
      const revivedSubject = requestedSubject ?? duplicate.subject
      const revivedKey = requestedKey ?? duplicate.key
      const revivedTags = input.tags === undefined ? duplicate.tags : validateTags(input.tags, 'a restored memory entry')
      assertNoSecretFields({
        id: duplicate.id,
        subject: revivedSubject,
        key: revivedKey,
        text,
        tags: revivedTags,
        supersedes: duplicate.supersedes,
        sourceSession: input.sourceSession ?? duplicate.sourceSession,
      }, 'a restored memory entry')
      const revived: MemoryEntry = {
        ...duplicate,
        text,
        subject: revivedSubject,
        key: revivedKey,
        status: 'active',
        confidence: input.confidence ?? provenance.confidence,
        source: input.source ?? provenance.source,
        origin: input.origin,
        tags: revivedTags,
        updatedAt: input.now,
        lastVerifiedAt: input.now,
        ...(input.sourceSession === undefined ? {} : { sourceSession: input.sourceSession }),
      }
      this.#entries[this.#entries.indexOf(duplicate)] = revived
      this.#revision += 1
      this.#updatedAt = input.now
      return { entry: revived, created: false, restored: true, updated: false }
    }

    const subject = requestedSubject ?? defaultSubjectFor(scope)
    const id = entryId(text, { scope, subject, key: requestedKey ?? '' })
    const idCollision = this.#entries.find(entry => entry.id === id)
    if (idCollision !== undefined) {
      throw new MemoryError(
        `the generated id ${id} already belongs to another entry; rewrite that entry or rephrase this one.`,
        'MEMORY_ENTRY_DUPLICATE',
      )
    }

    // The cap binds live cards (active + disputed) only: superseded and
    // archived cards stay on disk for replay and must not crowd out facts in
    // force. `size` still reports every stored card.
    if (this.liveCount >= this.#limits.maxEntries) {
      throw new MemoryError(
        `this memory tier already holds its maximum of ${this.#limits.maxEntries} entries (counting live cards only; superseded and archived cards do not consume the budget). `
        + 'Replace an existing entry with memory_update, remove a stale one with memory_delete, '
        + 'or merge several related entries into one before adding.',
        'MEMORY_STORE_FULL',
      )
    }

    const provenance = defaultProvenance(input.origin)
    const tags = validateTags(input.tags ?? [], 'a new memory entry')
    const supersedes = input.supersedes ?? []
    const key = requestedKey ?? id
    assertNoSecretFields({
      id,
      subject,
      key,
      text,
      tags,
      supersedes,
      sourceSession: input.sourceSession,
    }, 'a memory entry')
    const entry: MemoryEntry = {
      id,
      scope,
      subject,
      key,
      text,
      status: 'active',
      confidence: input.confidence ?? provenance.confidence,
      source: input.source ?? provenance.source,
      supersedes,
      tags,
      createdAt: input.now,
      updatedAt: input.now,
      lastVerifiedAt: input.now,
      origin: input.origin,
      ...(input.sourceSession === undefined ? {} : { sourceSession: input.sourceSession }),
    }
    this.#entries.push(entry)
    this.#revision += 1
    this.#updatedAt = input.now
    return { entry, created: true, restored: false, updated: false }
  }

  /**
   * Replace one entry's text and tags, keeping its identity and creation time.
   * @throws {MemoryError} when the id is unknown or the replacement is invalid.
   */
  update(input: {
    id: string
    text?: string
    tags?: readonly string[]
    subject?: string
    key?: string
    origin: MemoryEntry['origin']
    confidence?: MemoryConfidence
    source?: MemorySource
    now: number
  }): MemoryEntry {
    const index = this.#entries.findIndex(entry => entry.id === input.id)
    if (index === -1) {
      throw new MemoryError(
        `there is no memory entry with id ${input.id}. Call memory_list to see the current ids.`,
        'MEMORY_ENTRY_NOT_FOUND',
      )
    }
    const current = this.#entries[index]!
    const text = input.text === undefined ? current.text : this.#validateText(input.text)
    const nextSubject = input.subject === undefined ? current.subject : normalizeLabel(input.subject, current.subject)
    const nextKey = input.key === undefined ? current.key : normalizeLabel(input.key, current.key)
    const textChanged = text !== current.text
    // A rewrite that lands on a different entry's text would silently merge two
    // facts into a duplicate pair, so it is refused as a targeting mistake.
    // Same-text cards legitimately coexist under different registrations, and
    // metadata-only edits on them must keep working.
    if (textChanged) {
      const collision = this.#entries.find((entry, position) =>
        position !== index && sameText(entry.text, text))
      if (collision !== undefined) {
        throw new MemoryError(
          `that text is already stored as entry ${collision.id}; rewrite it there instead of duplicating it here`,
          'MEMORY_ENTRY_DUPLICATE',
        )
      }
    }
    if (textChanged && input.origin === 'consolidator' && current.confidence === 'user-confirmed') {
      throw new MemoryError(
        `entry ${current.id} is user-confirmed; the consolidator cannot rewrite its text. Leave the card for the user to confirm or arbitrate explicitly.`,
        'MEMORY_PROTECTED_ENTRY',
      )
    }
    const provenance = textChanged
      ? defaultProvenance(input.origin)
      : { confidence: current.confidence, source: current.source }
    const updatedTags = input.tags === undefined ? current.tags : validateTags(input.tags, 'the updated memory entry')
    assertNoSecretFields({
      id: current.id,
      subject: nextSubject,
      key: nextKey,
      text,
      tags: updatedTags,
      supersedes: current.supersedes,
      sourceSession: current.sourceSession,
    }, 'the updated memory entry')
    const updated: MemoryEntry = {
      ...current,
      text,
      subject: nextSubject,
      key: nextKey,
      tags: updatedTags,
      confidence: input.confidence ?? provenance.confidence,
      source: input.source ?? provenance.source,
      updatedAt: input.now,
      lastVerifiedAt: textChanged ? input.now : current.lastVerifiedAt ?? current.updatedAt,
      origin: input.origin,
    }
    this.#entries[index] = updated
    this.#revision += 1
    this.#updatedAt = input.now
    return updated
  }

  /**
   * Remove one entry.
   * @throws {MemoryError} when the id is unknown.
   */
  remove(id: string, now: number): MemoryEntry {
    const index = this.#entries.findIndex(entry => entry.id === id)
    if (index === -1) {
      throw new MemoryError(
        `there is no memory entry with id ${id}. Call memory_list to see the current ids.`,
        'MEMORY_ENTRY_NOT_FOUND',
      )
    }
    const [removed] = this.#entries.splice(index, 1)
    this.#revision += 1
    this.#updatedAt = now
    return removed!
  }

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
    id: string
    scope?: MemoryScope
    status?: MemoryStatus
    confidence?: MemoryConfidence
    source?: MemorySource
    supersedes?: readonly string[]
    origin: MemoryEntry['origin']
    now: number
  }): MemoryEntry {
    const index = this.#entries.findIndex(entry => entry.id === input.id)
    if (index === -1) {
      throw new MemoryError(
        `there is no memory entry with id ${input.id}. Call memory_list to see the current ids.`,
        'MEMORY_ENTRY_NOT_FOUND',
      )
    }
    const current = this.#entries[index]!
    const scope = input.scope ?? current.scope
    if (!TIER_SCOPES[this.tier].includes(scope)) {
      throw new MemoryError(
        `scope "${scope}" does not belong in the ${this.tier} memory tier; this tier holds: ${TIER_SCOPES[this.tier].join(', ')}.`,
        'MEMORY_SCOPE_VIOLATION',
      )
    }
    const nextStatus = input.status ?? current.status
    const wasLive = current.scope !== 'imported' && (current.status === 'active' || current.status === 'disputed')
    const willBeLive = scope !== 'imported' && (nextStatus === 'active' || nextStatus === 'disputed')
    if (willBeLive && !wasLive && this.liveCount >= this.#limits.maxEntries) {
      throw new MemoryError(
        `this memory tier already holds its maximum of ${this.#limits.maxEntries} live entries; archive or delete another card before restoring this one to active.`,
        'MEMORY_STORE_FULL',
      )
    }
    const nextConfidence = input.confidence ?? current.confidence
    const nextSupersedes = input.supersedes ?? current.supersedes
    if (nextSupersedes.length > MAX_SUPERSEDES) {
      throw new MemoryError(
        `a card can record at most ${MAX_SUPERSEDES} superseded ids; this ruling would record ${nextSupersedes.length}.`,
        'MEMORY_SUPERSEDES_LIMIT',
      )
    }
    assertNoSecretFields({
      id: current.id,
      subject: current.subject,
      key: current.key,
      text: current.text,
      tags: current.tags,
      supersedes: nextSupersedes,
      sourceSession: current.sourceSession,
    }, 'the adjudicated memory entry')
    const adjudicated: MemoryEntry = {
      ...current,
      scope,
      status: nextStatus,
      confidence: nextConfidence,
      source: input.source ?? current.source,
      supersedes: nextSupersedes,
      updatedAt: input.now,
      lastVerifiedAt: input.origin === 'user' || nextConfidence === 'user-confirmed'
        ? input.now
        : current.lastVerifiedAt ?? current.updatedAt,
      origin: input.origin,
    }
    this.#entries[index] = adjudicated
    this.#revision += 1
    this.#updatedAt = input.now
    return adjudicated
  }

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
  upsertRestored(entry: MemoryEntry): void {
    validateId(entry.id, `restoring into the ${this.tier} tier`)
    assertNoSecretFields({
      id: entry.id,
      subject: entry.subject,
      key: entry.key,
      text: entry.text,
      tags: entry.tags,
      supersedes: entry.supersedes,
      sourceSession: entry.sourceSession,
    }, 'restoring this card')
    const index = this.#entries.findIndex(existing => existing.id === entry.id)
    const next = index === -1
      ? [...this.#entries, entry]
      : this.#entries.map((existing, position) => (position === index ? entry : existing))
    const liveCount = next.filter(isLiveEntry).length
    // Same recovery ceiling as commitMutation: an over-capacity store may be
    // edited or restored without growing, even when maxEntries was lowered.
    const ceiling = this.liveCommitCeiling
    if (liveCount > ceiling) {
      throw new MemoryError(
        `restoring this card would leave ${liveCount} live entries in the ${this.tier} tier, above the configured maximum of ${this.#limits.maxEntries}. Remove or archive another card first.`,
        'MEMORY_STORE_FULL',
      )
    }
    this.#entries = next
    this.#revision += 1
    this.#updatedAt = entry.updatedAt
  }

  /** List entries, optionally narrowed by a literal case-insensitive substring. */
  list(query?: string): MemoryEntry[] {
    const all = this.entries()
    if (query === undefined || query.trim() === '') return all
    const needle = query.trim().toLowerCase()
    return all.filter(entry =>
      entry.text.toLowerCase().includes(needle)
      || entry.tags.some(tag => tag.toLowerCase().includes(needle)))
  }
}
