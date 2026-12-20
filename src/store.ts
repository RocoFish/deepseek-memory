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

/** Hard ceiling on entry count per tier. Small on purpose; see the module doc. */
export const DEFAULT_MAX_ENTRIES = 50

/** Hard ceiling on one entry's length, in Unicode code points. */
export const DEFAULT_MAX_ENTRY_CHARS = 500

/** Hard ceiling on how many tags one entry may carry. */
export const MAX_TAGS_PER_ENTRY = 32

/** Hard ceiling on one tag's length, in Unicode code points. */
export const MAX_TAG_CHARS = 64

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
  user: ['personal-global', 'personal-topic'],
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
  /** How the entry last changed, for audit and for the UI. */
  readonly origin: 'user' | 'consolidator'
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
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\s*\n\s*/g, ' ')
    .replace(/\n{2,}/g, '\n')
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

/** Normalize one confidence value. */
function normalizeConfidence(value: unknown): MemoryConfidence {
  return value === 'user-confirmed' || value === 'medium' || value === 'low' ? value : 'high'
}

/** Normalize one source value. */
function normalizeSource(value: unknown, origin: MemoryEntry['origin']): MemorySource {
  if (value === 'user' || value === 'assistant' || value === 'dream' || value === 'import') return value
  return origin === 'user' ? 'user' : 'assistant'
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
  origin: 'user' | 'consolidator'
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
  if (tags.length > MAX_TAGS_PER_ENTRY) {
    throw new MemoryError(
      `${source} carries ${tags.length} tags on one entry, above the maximum of ${MAX_TAGS_PER_ENTRY}. Remove some tags and try again.`,
      'MEMORY_TAGS_INVALID',
    )
  }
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
  return cleaned
}

/** Stable 64-bit id hash; old 8-hex ids remain readable and are deduplicated by text. */
function hashText(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16)
}

/**
 * Derive an entry id from its text.
 *
 * Deriving rather than randomizing gives idempotent adds for free: the same fact
 * expressed the same way lands on the same id, so "remember X" twice does not
 * grow the store, and a conflicting add is detected instead of duplicated.
 * @param text - normalized entry text.
 */
export function entryId(text: string): string {
  return `m${hashText(normalizeEntryText(text).toLowerCase())}`
}

/** Whether one stored entry already carries this normalized fact. */
function sameFact(entry: MemoryEntry, text: string, id: string): boolean {
  return entry.id === id || entry.text.trim().toLowerCase() === text.trim().toLowerCase()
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

  /** Number of live (active or disputed) entries, the count the entry cap binds. */
  get liveCount(): number {
    return this.#entries.filter(entry => entry.status === 'active' || entry.status === 'disputed').length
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
    // budget the moment it is read. Refusing keeps the entries intact on disk
    // for the user to fix, and `memory_status` reports the refusal. The count
    // is over entries that survived filtering, because unusable junk is dropped
    // anyway and must not consume the budget.
    const loaded: MemoryEntry[] = []
    for (const candidate of file.entries) {
      if (candidate === null || typeof candidate !== 'object') continue
      const entry = candidate as Partial<MemoryEntry>
      if (typeof entry.text !== 'string' || entry.text.trim() === '') continue
      const text = normalizeEntryText(entry.text)
      const length = codePointLength(text)
      if (length > this.#limits.maxEntryChars) {
        throw new MemoryError(
          `memory store at ${source} holds an entry of ${length} characters, above the configured maximum of ${this.#limits.maxEntryChars}. Shorten it in the file and try again.`,
          'MEMORY_STORE_MALFORMED',
        )
      }
      const tags = validateTags(Array.isArray(entry.tags) ? entry.tags.filter(tag => typeof tag === 'string') : [], source)
      const origin: MemoryEntry['origin'] = entry.origin === 'user' ? 'user' : 'consolidator'
      if (file.format === 1) {
        loaded.push(migrateV1Entry({
          id: entry.id,
          text,
          tags,
          createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : 0,
          updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0,
          origin,
          ...(typeof entry.sourceSession === 'string' ? { sourceSession: entry.sourceSession } : {}),
        }, this.tier))
        continue
      }
      const scope = normalizeScope(entry.scope, this.tier === 'project' ? 'project' : 'personal-global')
      const id = typeof entry.id === 'string' && entry.id !== '' ? entry.id : entryId(text)
      loaded.push({
        id,
        scope,
        subject: normalizeLabel(entry.subject, scope === 'project' ? 'project' : scope === 'personal-global' ? 'preference' : 'general'),
        key: normalizeLabel(entry.key, id),
        text,
        status: normalizeStatus(entry.status),
        confidence: normalizeConfidence(entry.confidence),
        source: normalizeSource(entry.source, origin),
        supersedes: Array.isArray(entry.supersedes)
          ? entry.supersedes.filter((item): item is string => typeof item === 'string')
          : [],
        tags,
        createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : 0,
        updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0,
        origin,
        ...(typeof entry.sourceSession === 'string' ? { sourceSession: entry.sourceSession } : {}),
      })
    }
    // The entry cap binds live cards only: superseded and archived cards are
    // kept for replay and must not crowd out facts that are actually in force.
    const liveCount = loaded.filter(entry => entry.status === 'active' || entry.status === 'disputed').length
    if (liveCount > this.#limits.maxEntries && options.allowLiveOverflow !== true) {
      throw new MemoryError(
        `memory store at ${source} holds ${liveCount} live entries, above the configured maximum of ${this.#limits.maxEntries}. Remove some entries in the file and try again.`,
        'MEMORY_STORE_OVER_CAPACITY',
      )
    }
    this.#entries = loaded
    this.#revision = typeof file.revision === 'number' ? file.revision : 0
    this.#diskRevision = this.#revision
    this.#diskFingerprint = options.fingerprint ?? MISSING_FILE_FINGERPRINT
    this.#loadedLiveCount = liveCount
    this.#updatedAt = typeof file.updatedAt === 'number' ? file.updatedAt : 0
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
  }): { entry: MemoryEntry; created: boolean } {
    const text = this.#validateText(input.text)
    const id = entryId(text)
    const existing = this.#entries.find(entry => sameFact(entry, text, id))
    if (existing !== undefined) return { entry: existing, created: false }
    const idCollision = this.#entries.find(entry => entry.id === id)
    if (idCollision !== undefined) {
      throw new MemoryError(
        `the generated id ${id} already belongs to another entry; rewrite that entry or rephrase this one.`,
        'MEMORY_ENTRY_DUPLICATE',
      )
    }

    const scope = input.scope ?? (this.tier === 'project' ? 'project' : 'personal-global')
    if (!TIER_SCOPES[this.tier].includes(scope)) {
      throw new MemoryError(
        `scope "${scope}" does not belong in the ${this.tier} memory tier; this tier holds: ${TIER_SCOPES[this.tier].join(', ')}. `,
        'MEMORY_SCOPE_VIOLATION',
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

    const entry: MemoryEntry = {
      id,
      scope,
      subject: normalizeLabel(input.subject, scope === 'project' ? 'project' : scope === 'personal-topic' ? 'general' : 'preference'),
      key: normalizeLabel(input.key, id),
      text,
      status: 'active',
      confidence: input.confidence ?? (input.origin === 'user' ? 'user-confirmed' : 'medium'),
      source: input.source ?? (input.origin === 'user' ? 'user' : 'assistant'),
      supersedes: input.supersedes ?? [],
      tags: validateTags(input.tags ?? [], 'a new memory entry'),
      createdAt: input.now,
      updatedAt: input.now,
      origin: input.origin,
      ...(input.sourceSession === undefined ? {} : { sourceSession: input.sourceSession }),
    }
    this.#entries.push(entry)
    this.#revision += 1
    this.#updatedAt = input.now
    return { entry, created: true }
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
    // A rewrite that lands on a different entry's text would silently merge two
    // facts into a duplicate pair, so it is refused as a targeting mistake.
    const candidateId = entryId(text)
    const collision = this.#entries.find((entry, position) =>
      position !== index && sameFact(entry, text, candidateId))
    if (collision !== undefined) {
      throw new MemoryError(
        `that text is already stored as entry ${collision.id}; rewrite it there instead of duplicating it here`,
        'MEMORY_ENTRY_DUPLICATE',
      )
    }
    const updated: MemoryEntry = {
      ...current,
      text,
      subject: input.subject === undefined ? current.subject : normalizeLabel(input.subject, current.subject),
      key: input.key === undefined ? current.key : normalizeLabel(input.key, current.key),
      tags: input.tags === undefined ? current.tags : validateTags(input.tags, 'the updated memory entry'),
      updatedAt: input.now,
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
    const wasLive = current.status === 'active' || current.status === 'disputed'
    const willBeLive = nextStatus === 'active' || nextStatus === 'disputed'
    if (willBeLive && !wasLive && this.liveCount >= this.#limits.maxEntries) {
      throw new MemoryError(
        `this memory tier already holds its maximum of ${this.#limits.maxEntries} live entries; archive or delete another card before restoring this one to active.`,
        'MEMORY_STORE_FULL',
      )
    }
    const adjudicated: MemoryEntry = {
      ...current,
      scope,
      status: nextStatus,
      confidence: input.confidence ?? current.confidence,
      supersedes: input.supersedes ?? current.supersedes,
      updatedAt: input.now,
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
    const index = this.#entries.findIndex(existing => existing.id === entry.id)
    const next = index === -1
      ? [...this.#entries, entry]
      : this.#entries.map((existing, position) => (position === index ? entry : existing))
    const liveCount = next.filter(candidate => candidate.status === 'active' || candidate.status === 'disputed').length
    if (liveCount > this.#limits.maxEntries) {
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
