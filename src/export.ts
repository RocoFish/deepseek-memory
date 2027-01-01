/**
 * Export: take the memory library out of the plugin, in a form a human can
 * read on a phone and a machine can verify and re-import.
 *
 * Three shapes, never mixed in one file:
 *
 * - a **Markdown package** — one `.md` per card with YAML frontmatter, plus an
 *   `INDEX.md` a human can open cold and understand;
 * - a **JSONL stream** — one card per line, fields intact, for diffing and
 *   machine recovery;
 * - a **ZIP bundle** — both of the above plus a `MANIFEST.json`, for backup
 *   and migration.
 *
 * Two hard rules, fixed in advance:
 *
 * 1. **Export is lossless but never leaks secrets.** Anything that looks like
 *    a token, a PAT, or a private key is masked in place and reported by
 *    count and kind — silently exporting a credential would turn a backup
 *    into a breach.
 * 2. **Every bundle verifies.** `MANIFEST.json` carries a SHA-256 per file;
 *    {@link verifyExport} re-checks them, so a truncated copy or a missing
 *    card is a located problem, not a silent gap.
 *
 * The ZIP writer is hand-rolled (stored, no compression) to keep the package
 * dependency-free: a memory store is small plain text, and a stored entry is
 * byte-identical to its source, which is exactly what a backup wants.
 *
 * @module deepseek-memory/export
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import type { ArbitrationView } from './arbitrate.ts'
import type { MemoryEntry, MemoryScope } from './store.ts'
import { MemoryError, STORE_FORMAT, isValidTimestamp } from './store.ts'
import { resolveExistingPath } from './path-guard.ts'
import { redactSecrets, type SecretReport as RedactionReport } from './secrets.ts'
export { redactSecrets } from './secrets.ts'
export type { SecretReport as RedactionReport } from './secrets.ts'

/** Bumped when the export shape changes. */
export const EXPORTER_VERSION = '1'

/** Refuse to read an export member larger than this during verification. */
export const MAX_EXPORT_MEMBER_BYTES = 8 * 1_048_576

/** Refuse to read a MANIFEST.json larger than this during verification. */
export const MAX_MANIFEST_BYTES = 4 * 1_048_576

/** Which scopes landed in the export, and which tiers supplied them. */
export interface ExportSelection {
  readonly entries: readonly MemoryEntry[]
  /** Scopes the export deliberately left out, with why. */
  readonly exclusions: readonly { reason: string; count: number }[]
  /** Whether personal-global cards are in this export (an explicit switch). */
  readonly includesPersonalGlobal: boolean
}

/** SHA-256 hex of a buffer. */
export function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

/** One file destined for a bundle. */
export interface BundleFile {
  /** Path inside the bundle, forward slashes. */
  readonly path: string
  readonly data: Buffer
}

/** One entry of MANIFEST.json's file table. */
export interface ManifestEntry {
  readonly path: string
  readonly sha256: string
  readonly bytes: number
}

/** The manifest contract; {@link verifyExport} checks exactly this. */
export interface ExportManifest {
  readonly schemaVersion: number
  readonly createdAt: number
  readonly exporterVersion: string
  readonly files: readonly ManifestEntry[]
  /** Scopes present in this export. */
  readonly scopes: readonly MemoryScope[]
  /** What was deliberately left out, and why. */
  readonly exclusions: readonly { reason: string; count: number }[]
  /** What was masked, and how many times. */
  readonly redaction: RedactionReport
  readonly includesPersonalGlobal: boolean
}

/**
 * Render one card as a Markdown document with YAML frontmatter.
 *
 * The frontmatter carries the household registration; the body is the card's
 * own text. Strings are emitted JSON-style, which is a valid YAML double-
 * quoted scalar, so hand-editing the file cannot corrupt the escape syntax.
 */
export function cardToMarkdown(entry: MemoryEntry): string {
  const updatedAt = isValidTimestamp(entry.updatedAt)
    ? new Date(entry.updatedAt).toISOString().slice(0, 10)
    : 'unknown'
  const frontmatter = [
    '---',
    `id: ${JSON.stringify(entry.id)}`,
    `scope: ${entry.scope}`,
    `subject: ${JSON.stringify(entry.subject)}`,
    `key: ${JSON.stringify(entry.key)}`,
    `status: ${entry.status}`,
    `confidence: ${entry.confidence}`,
    `source: ${entry.source}`,
    `updated_at: ${JSON.stringify(updatedAt)}`,
    `supersedes: [${entry.supersedes.map(id => JSON.stringify(id)).join(', ')}]`,
    `tags: [${entry.tags.map(tag => JSON.stringify(tag)).join(', ')}]`,
    '---',
    '',
    entry.text,
    '',
  ].join('\n')
  return frontmatter
}

/** Render the human-facing INDEX.md. */
export function indexToMarkdown(meta: {
  createdAt: number
  entryCount: number
  scopes: readonly MemoryScope[]
  view: ArbitrationView
  selection: ExportSelection
  redaction: RedactionReport
}): string {
  const date = new Date(meta.createdAt).toISOString()
  const competing = meta.view.groups.filter(group => group.decidedBy !== undefined).length
  const pending = meta.view.flagged.length
    + meta.view.groups.reduce((sum, group) => sum + group.cards.filter(card => card.layer === 'pending').length, 0)
  const lines = [
    '# Memory Export',
    '',
    `- exported_at: ${date}`,
    `- schema_version: ${STORE_FORMAT}`,
    `- exporter_version: ${EXPORTER_VERSION}`,
    `- entries: ${meta.entryCount}`,
    `- scopes: ${meta.scopes.join(', ') || '(none)'}`,
    `- includes_personal_global: ${meta.selection.includesPersonalGlobal}`,
    `- competing_groups: ${competing}`,
    `- pending_confirmation: ${pending}`,
    `- redactions: ${meta.redaction.length === 0 ? 'none' : meta.redaction.map(item => `${item.label} x${item.count}`).join(', ')}`,
    '',
    '## Exclusions',
    '',
  ]
  if (meta.selection.exclusions.length === 0) lines.push('None.')
  else for (const exclusion of meta.selection.exclusions) lines.push(`- ${exclusion.reason}: ${exclusion.count}`)
  lines.push('', '## Cards', '')
  // The view arrives unredacted (it describes the store); INDEX.md leaves the
  // bundle, so every text it prints goes through the same masking as the
  // cards. Redacting an already-masked string is a no-op.
  for (const group of meta.view.groups) {
    for (const card of group.cards) {
      const tier = card.layer === 'effective' ? '+' : '-'
      lines.push(`${tier} [${redactSecrets(card.entry.id).text}] (${card.entry.scope}) ${redactSecrets(card.entry.text).text}`)
    }
  }
  for (const flagged of meta.view.flagged) {
    lines.push(`- [${redactSecrets(flagged.entry.id).text}] (${flagged.entry.scope}, ${flagged.reason}) ${redactSecrets(flagged.entry.text).text}`)
  }
  return `${lines.join('\n')}\n`
}

/** Build MANIFEST.json's payload for one bundle. */
export function buildManifest(meta: {
  createdAt: number
  files: readonly BundleFile[]
  selection: ExportSelection
  scopes: readonly MemoryScope[]
  redaction: RedactionReport
}): ExportManifest {
  return {
    schemaVersion: STORE_FORMAT,
    createdAt: meta.createdAt,
    exporterVersion: EXPORTER_VERSION,
    files: meta.files.map(file => ({ path: file.path, sha256: sha256Hex(file.data), bytes: file.data.length })),
    scopes: meta.scopes,
    exclusions: meta.selection.exclusions,
    redaction: meta.redaction,
    includesPersonalGlobal: meta.selection.includesPersonalGlobal,
  }
}

// ---------------------------------------------------------------------------
// Minimal stored-method ZIP writer (see the module doc for why).
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

/** CRC-32 (IEEE), the checksum ZIP's stored entries carry. */
export function crc32(data: Buffer): number {
  let crc = 0xffffffff
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

/** DOS date/time for ZIP headers, from epoch milliseconds. */
function dosDateTime(now: number): { time: number; date: number } {
  const d = new Date(now)
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: (((d.getFullYear() - 1980) & 0x7f) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  }
}

/**
 * Assemble one ZIP archive from stored (uncompressed) entries.
 *
 * Local header + data per file, then the central directory and the end record.
 * Bit 11 marks UTF-8 names so CJK card text in file names survives round
 * trips through mainstream unzip tools.
 */
export function buildZip(files: readonly BundleFile[], now: number = Date.now()): Buffer {
  const { time, date } = dosDateTime(now)
  const chunks: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const file of files) {
    const name = Buffer.from(file.path, 'utf8')
    const crc = crc32(file.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6) // UTF-8 names.
    local.writeUInt16LE(0, 8) // stored
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(file.data.length, 18)
    local.writeUInt32LE(file.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    chunks.push(local, name, file.data)

    const record = Buffer.alloc(46)
    record.writeUInt32LE(0x02014b50, 0)
    record.writeUInt16LE(20, 4)
    record.writeUInt16LE(20, 6)
    record.writeUInt16LE(0x0800, 8)
    record.writeUInt16LE(0, 10)
    record.writeUInt16LE(time, 12)
    record.writeUInt16LE(date, 14)
    record.writeUInt32LE(crc, 16)
    record.writeUInt32LE(file.data.length, 20)
    record.writeUInt32LE(file.data.length, 24)
    record.writeUInt16LE(name.length, 28)
    record.writeUInt32LE(offset, 42)
    central.push(Buffer.concat([record, name]))
    offset += 30 + name.length + file.data.length
  }
  const centralStart = offset
  const centralBuffer = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(centralBuffer.length, 12)
  end.writeUInt32LE(centralStart, 16)
  return Buffer.concat([...chunks, centralBuffer, end])
}

// ---------------------------------------------------------------------------
// Writing a bundle to disk, and verifying it back.
// ---------------------------------------------------------------------------

/**
 * Card file names are a hash of the card id, never the id itself: ids are
 * model-supplied or hand-edited, and a credential-shaped id would otherwise
 * become a file name in the export directory.
 */
function cardPath(entry: MemoryEntry): string {
  const digest = createHash('sha256').update(entry.id, 'utf8').digest('hex').slice(0, 16)
  return `cards/${digest}.md`
}

/**
 * Assemble the full file set for one export: per-card Markdown, `INDEX.md`,
 * `memories.jsonl`, and `MANIFEST.json` (which signs the other three).
 */
export function assembleBundle(meta: {
  createdAt: number
  selection: ExportSelection
  view: ArbitrationView
  scopes: readonly MemoryScope[]
}): { files: BundleFile[]; redaction: RedactionReport } {
  const redactions = new Map<string, number>()
  const files: BundleFile[] = []
  const jsonl: string[] = []
  const redactField = (value: string): string => {
    const redacted = redactSecrets(value)
    for (const item of redacted.report) redactions.set(item.label, (redactions.get(item.label) ?? 0) + item.count)
    return redacted.text
  }
  for (const entry of meta.selection.entries) {
    // Redaction covers every string field the bundle emits, not just the body
    // text: a credential pasted into a subject, key, or tag would otherwise
    // survive in the frontmatter and the JSONL stream. Counts feed the report
    // either way, so masking is never silent.
    const redactedText = redactSecrets(entry.text)
    for (const item of redactedText.report) redactions.set(item.label, (redactions.get(item.label) ?? 0) + item.count)
    const exported: MemoryEntry = {
      ...entry,
      id: redactField(entry.id),
      text: redactedText.text,
      subject: redactField(entry.subject),
      key: redactField(entry.key),
      tags: entry.tags.map(redactField),
      supersedes: entry.supersedes.map(redactField),
      ...(entry.sourceSession === undefined ? {} : { sourceSession: redactField(entry.sourceSession) }),
    }
    files.push({ path: cardPath(entry), data: Buffer.from(cardToMarkdown(exported), 'utf8') })
    jsonl.push(JSON.stringify(exported))
  }
  const redaction = [...redactions.entries()].map(([label, count]) => ({ label, count }))
  files.push({ path: 'INDEX.md', data: Buffer.from(indexToMarkdown({
    createdAt: meta.createdAt,
    entryCount: meta.selection.entries.length,
    scopes: meta.scopes,
    view: meta.view,
    selection: meta.selection,
    redaction,
  }), 'utf8') })
  files.push({ path: 'memories.jsonl', data: Buffer.from(`${jsonl.join('\n')}${jsonl.length > 0 ? '\n' : ''}`, 'utf8') })
  files.push({ path: 'MANIFEST.json', data: Buffer.from(`${JSON.stringify(buildManifest({
    createdAt: meta.createdAt,
    files,
    selection: meta.selection,
    scopes: meta.scopes,
    redaction,
  }), undefined, 2)}\n`, 'utf8') })
  return { files, redaction }
}

/** A safe relative path inside an export bundle (no traversal, absolutes, or control characters). */
function isSafeBundlePath(path: string): boolean {
  if (path === '' || path.includes('\\') || path.startsWith('/')) return false
  if (/[\u0000-\u001f\u007f]/.test(path)) return false
  return path.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

/** Check every existing component of a path for symlinks; missing components are allowed. */
function assertNoSymlinkAncestors(target: string): void {
  const resolved = resolve(target)
  const chain: string[] = []
  let current = resolved
  for (;;) {
    chain.unshift(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  for (let index = 0; index < chain.length; index += 1) {
    const component = chain[index]!
    const stat = lstatSync(component, { throwIfNoEntry: false })
    if (stat === undefined) break
    if (stat.isSymbolicLink()) {
      // macOS ships `/var` and `/tmp` as root-level symlinks into `/private`;
      // creating a top-level symlink requires root, so only deeper links are a
      // plantable escape. Everything below the system prefix still fails.
      const systemRootLink = process.platform !== 'win32' && dirname(component) === '/'
      if (systemRootLink) continue
      throw new MemoryError(
        `export path ${resolved} contains a symbolic link at ${component}; refusing to follow it.`,
        'MEMORY_EXPORT_DEST',
      )
    }
    if (!stat.isDirectory()) {
      throw new MemoryError(
        `export destination ${resolved} is not a real directory (${component} is not a directory).`,
        'MEMORY_EXPORT_DEST',
      )
    }
  }
}

/** Check that a target directory is a real (possibly not-yet-created) path inside root with no symlink components. */
export function assertExportTarget(dir: string, root: string, requireEmpty: boolean): void {
  // Compare canonical paths so a caller spelling the same location through a
  // system symlink (macOS `/var` → `/private/var`) still lands inside root,
  // while the raw walk below still rejects any planted component symlink.
  const rawRoot = resolve(root)
  const rootStat = lstatSync(rawRoot, { throwIfNoEntry: false })
  if (rootStat !== undefined && (rootStat.isSymbolicLink() || !rootStat.isDirectory())) {
    throw new MemoryError(
      `the export root ${rawRoot} must be a real directory, not a symlink or file. Remove it or point it back inside the snapshots root.`,
      'MEMORY_EXPORT_DEST',
    )
  }
  assertNoSymlinkAncestors(resolve(dir))
  const resolvedRoot = resolveExistingPath(rawRoot)
  const resolvedDir = resolveExistingPath(dir)
  if (resolvedDir === resolvedRoot || !resolvedDir.startsWith(resolvedRoot + sep)) {
    throw new MemoryError(
      `export destination ${resolvedDir} must be a directory inside the export root ${resolvedRoot}. Omit "dest" to use a fresh default export directory.`,
      'MEMORY_EXPORT_DEST',
    )
  }
  let current = resolvedRoot
  const parts = relative(resolvedRoot, resolvedDir).split(sep)
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index]!)
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (stat === undefined) break
    if (stat.isSymbolicLink()) {
      throw new MemoryError(
        `export destination ${resolvedDir} contains a symbolic link at ${current}; refusing to follow it.`,
        'MEMORY_EXPORT_DEST',
      )
    }
    const last = index === parts.length - 1
    if ((!last && !stat.isDirectory()) || (last && !stat.isDirectory())) {
      throw new MemoryError(
        `export destination ${resolvedDir} is not a real directory (${current} is not a directory).`,
        'MEMORY_EXPORT_DEST',
      )
    }
  }
  if (requireEmpty) {
    const targetStat = lstatSync(resolvedDir, { throwIfNoEntry: false })
    if (targetStat !== undefined) {
      if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
        throw new MemoryError(`export dest ${resolvedDir} must be a real directory, not a symlink or file.`, 'MEMORY_EXPORT_DEST')
      }
      if (readdirSync(resolvedDir).length > 0) {
        throw new MemoryError(
          `export dest ${resolvedDir} is not empty. Exports never overwrite or mix with existing files; choose a new empty directory.`,
          'MEMORY_EXPORT_DEST',
        )
      }
    }
  }
}

/** Write a Markdown or JSONL export (flat directory) plus the ZIP next to it when asked. */
export function writeBundle(
  dir: string,
  bundle: { files: BundleFile[]; redaction: RedactionReport },
  zip: boolean,
  now: number = Date.now(),
  options: { root?: string } = {},
): { dir: string; zipPath?: string } {
  if (options.root !== undefined) assertExportTarget(dir, options.root, true)
  else {
    assertNoSymlinkAncestors(dir)
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (stat !== undefined && readdirSync(dir).length > 0) {
      throw new MemoryError(`export dest ${dir} is not empty; exports never overwrite existing files.`, 'MEMORY_EXPORT_DEST')
    }
  }
  const existed = existsSync(dir)
  const createdFiles: string[] = []
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    for (const file of bundle.files) {
      if (!isSafeBundlePath(file.path)) {
        throw new MemoryError(`refusing to write an export file with an unsafe path: ${file.path}`, 'MEMORY_EXPORT_DEST')
      }
      const target = join(dir, ...file.path.split('/'))
      const resolvedTarget = resolve(target)
      if (!resolvedTarget.startsWith(resolve(dir) + sep)) {
        throw new MemoryError(`refusing to write outside the export directory: ${file.path}`, 'MEMORY_EXPORT_DEST')
      }
      // Check every parent component for a symlink before creating/writing.
      let parent = resolve(dir)
      for (const segment of file.path.split('/').slice(0, -1)) {
        parent = join(parent, segment)
        const parentStat = lstatSync(parent, { throwIfNoEntry: false })
        if (parentStat !== undefined && (parentStat.isSymbolicLink() || !parentStat.isDirectory())) {
          throw new MemoryError(`export path ${file.path} crosses a symlink or non-directory at ${parent}.`, 'MEMORY_EXPORT_DEST')
        }
      }
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
      const targetStat = lstatSync(target, { throwIfNoEntry: false })
      if (targetStat !== undefined) {
        throw new MemoryError(`export target ${target} already exists; exports never overwrite files.`, 'MEMORY_EXPORT_DEST')
      }
      writeFileSync(target, file.data, { flag: 'wx', mode: 0o600 })
      createdFiles.push(target)
    }
    let zipPath: string | undefined
    if (zip) {
      zipPath = join(dir, 'memory-export.zip')
      const zipStat = lstatSync(zipPath, { throwIfNoEntry: false })
      if (zipStat !== undefined) {
        throw new MemoryError(`export target ${zipPath} already exists; exports never overwrite files.`, 'MEMORY_EXPORT_DEST')
      }
      writeFileSync(zipPath, buildZip(bundle.files, now), { flag: 'wx', mode: 0o600 })
      createdFiles.push(zipPath)
    }
    return zipPath === undefined ? { dir } : { dir, zipPath }
  } catch (error) {
    for (const created of createdFiles) {
      try { rmSync(created, { force: true }) } catch { /* best effort */ }
    }
    if (!existed) {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
    }
    throw error
  }
}

/**
 * Verify an export directory against its MANIFEST.json: every listed file
 * present, every SHA-256 matching. Returns located problems, not a boolean,
 * because "a card is missing" only helps if you know which one.
 */
export function verifyExport(dir: string, root?: string): { ok: boolean; missing: string[]; mismatched: string[]; truncated: boolean } {
  if (root !== undefined) assertExportTarget(dir, root, false)
  else {
    const dirStat = lstatSync(dir, { throwIfNoEntry: false })
    if (dirStat !== undefined && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) {
      return { ok: false, missing: ['destination is not a real directory'], mismatched: [], truncated: false }
    }
    try {
      assertNoSymlinkAncestors(dir)
    } catch (error) {
      if (error instanceof MemoryError) {
        return { ok: false, missing: ['destination path contains a symbolic link or is not a real directory'], mismatched: [], truncated: false }
      }
      throw error
    }
  }
  const manifestPath = join(dir, 'MANIFEST.json')
  const manifestStat = lstatSync(manifestPath, { throwIfNoEntry: false })
  if (manifestStat === undefined) {
    return { ok: false, missing: ['MANIFEST.json'], mismatched: [], truncated: false }
  }
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    return { ok: false, missing: ['MANIFEST.json (unsafe)'], mismatched: [], truncated: false }
  }
  if (manifestStat.size > MAX_MANIFEST_BYTES) {
    return { ok: false, missing: ['MANIFEST.json (too large)'], mismatched: [], truncated: false }
  }
  let manifest: ExportManifest | null
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ExportManifest | null
  } catch {
    return { ok: false, missing: ['MANIFEST.json (not valid JSON)'], mismatched: [], truncated: false }
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, missing: ['MANIFEST.json (not an object)'], mismatched: [], truncated: false }
  }
  const missing: string[] = []
  const mismatched: string[] = []
  if (!Array.isArray(manifest.files)) {
    return { ok: false, missing: ['MANIFEST.json (files is not an array)'], mismatched: [], truncated: false }
  }
  // Corrupt rows are reported, never silently dropped: a manifest that can hide
  // an unsigned or malformed entry would make verification meaningless.
  const listed: ManifestEntry[] = []
  for (let index = 0; index < manifest.files.length; index += 1) {
    const raw = manifest.files[index] as unknown
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      missing.push(`manifest:invalid-row:${index}`)
      continue
    }
    const entry = raw as Partial<ManifestEntry>
    if (typeof entry.path !== 'string' || typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(entry.sha256)
      || typeof entry.bytes !== 'number' || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0) {
      missing.push(`manifest:invalid-row:${index}`)
      continue
    }
    listed.push(entry as ManifestEntry)
  }
  const resolvedDir = realpathSync(dir)
  for (const entry of listed) {
    if (!isSafeBundlePath(entry.path)) {
      missing.push(`unsafe:${entry.path}`)
      continue
    }
    const file = join(dir, ...entry.path.split('/'))
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (stat === undefined) {
      missing.push(entry.path)
      continue
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      missing.push(`unsafe:${entry.path}`)
      continue
    }
    let resolvedFile: string
    try { resolvedFile = realpathSync(file) } catch { missing.push(entry.path); continue }
    if (!resolvedFile.startsWith(resolvedDir + sep)) {
      missing.push(`unsafe:${entry.path}`)
      continue
    }
    if (entry.bytes > MAX_EXPORT_MEMBER_BYTES || stat.size > MAX_EXPORT_MEMBER_BYTES) {
      mismatched.push(entry.path)
      continue
    }
    // Check declared size before reading, so a huge (or replaced) file cannot
    // make verification allocate unbounded memory.
    if (stat.size !== entry.bytes) {
      mismatched.push(entry.path)
      continue
    }
    const data = readFileSync(resolvedFile)
    if (data.length !== entry.bytes) mismatched.push(entry.path)
    if (sha256Hex(data) !== entry.sha256.toLowerCase() && !mismatched.includes(entry.path)) mismatched.push(entry.path)
  }
  // A bundle that gained files the manifest never signed is also dishonest.
  // The walk is bounded: verify is a model-reachable path, so a huge or deep
  // directory must not turn it into an unbounded read. Exceeding a bound marks
  // the scan incomplete instead of silently returning a partial pass.
  const onDisk = new Set<string>()
  let truncated = false
  const walk = (relativePath: string, depth: number): void => {
    if (depth > 16) {
      truncated = true
      return
    }
    for (const item of readdirSync(join(dir, relativePath), { withFileTypes: true })) {
      const child = relativePath === '' ? item.name : `${relativePath}/${item.name}`
      if (item.isSymbolicLink()) {
        missing.push(`unsafe:${child}`)
        continue
      }
      if (item.isDirectory()) {
        if (depth + 1 > 16) {
          truncated = true
          continue
        }
        walk(child, depth + 1)
        continue
      }
      if (!item.isFile()) {
        // FIFOs, sockets, and device nodes are not export members; flag them
        // rather than treating them as ordinary unsigned files.
        missing.push(`unsafe:${child}`)
        continue
      }
      if (onDisk.size >= 4096) {
        truncated = true
        return
      }
      onDisk.add(child)
    }
  }
  walk('', 0)
  for (const path of onDisk) {
    // memory-export.zip is a generated container, not a manifest member (signing
    // it inside itself would be circular); it is still checked as a regular file
    // above, and a symlink there is rejected by the walk.
    if (path === 'MANIFEST.json' || path === 'memory-export.zip') continue
    if (!listed.some(entry => entry.path === path)) missing.push(`unsigned:${path}`)
  }
  if (truncated) missing.push('scan:truncated')
  return { ok: missing.length === 0 && mismatched.length === 0, missing, mismatched, truncated }
}
