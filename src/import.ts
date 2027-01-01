/**
 * Import one verified export directory into the user-tier imported staging area.
 *
 * Imported cards are never injected directly: they stay in `scope: 'imported'`
 * until the user confirms them through `memory_arbitrate confirm-import`.
 */
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { assertExportTarget, verifyExport } from './export.ts'
import type { MemoryRuntime } from './runtime.ts'
import { firstSecretField } from './secrets.ts'
import { snapshotExportsRoot } from './snapshot.ts'
import { MemoryError, MemoryStore, STORE_FORMAT, type MemoryEntry } from './store.ts'

export interface ImportResult {
  readonly imported: readonly string[]
  readonly skipped: readonly string[]
  readonly dir: string
}

/**
 * Read and stage one export directory from the export root.
 */
export async function importExportDirectory(
  runtime: MemoryRuntime,
  source: string,
  projectDir: string | undefined,
  now: number,
): Promise<ImportResult> {
  const root = resolve(snapshotExportsRoot(runtime, projectDir))
  const dir = resolve(source)
  assertExportTarget(dir, root, false)
  const verified = verifyExport(dir, root)
  if (!verified.ok) {
    throw new MemoryError(
      `refusing to import ${dir}: export verification failed (missing: ${verified.missing.join(', ') || 'none'}; mismatched: ${verified.mismatched.join(', ') || 'none'}).`,
      'MEMORY_IMPORT_UNVERIFIED',
    )
  }
  const resolvedDir = realpathSync(dir)
  const jsonlPath = join(resolvedDir, 'memories.jsonl')
  const stat = lstatSync(jsonlPath, { throwIfNoEntry: false })
  if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) {
    throw new MemoryError(
      `export ${dir} has no regular memories.jsonl to import.`,
      'MEMORY_IMPORT_MALFORMED',
    )
  }
  let rawEntries: unknown[]
  try {
    const text = readFileSync(jsonlPath, 'utf8')
    rawEntries = text.split(/\r?\n/).filter(line => line.trim() !== '').map(line => JSON.parse(line) as unknown)
  } catch (error) {
    throw new MemoryError(
      `export ${dir} memories.jsonl could not be parsed: ${error instanceof Error ? error.message : String(error)}`,
      'MEMORY_IMPORT_MALFORMED',
    )
  }

  const validation = new MemoryStore('user', runtime.storeLimits())
  try {
    validation.load({
      format: STORE_FORMAT,
      tier: 'user',
      revision: 0,
      updatedAt: now,
      entries: rawEntries,
    }, `import ${dir}`, { allowLiveOverflow: true })
  } catch (error) {
    throw new MemoryError(
      `export ${dir} contains an invalid memory entry: ${error instanceof Error ? error.message : String(error)}`,
      'MEMORY_IMPORT_MALFORMED',
    )
  }

  const staged: MemoryEntry[] = validation.entries().map(entry => {
    const secret = firstSecretField({
      id: entry.id,
      subject: entry.subject,
      key: entry.key,
      text: entry.text,
      tags: entry.tags,
      supersedes: entry.supersedes,
      sourceSession: entry.sourceSession,
    })
    if (secret !== undefined) {
      throw new MemoryError(
        `export ${dir} contains credential-shaped text (${secret.label}) in card ${entry.id} field ${secret.field}; refusing to import it.`,
        'MEMORY_SECRET_DETECTED',
      )
    }
    const { lastVerifiedAt: _discarded, ...importedEntry } = entry
    return {
      ...importedEntry,
      scope: 'imported',
      status: 'active',
      confidence: entry.confidence === 'user-confirmed' ? 'high' : entry.confidence,
      source: 'import',
      origin: 'import',
      updatedAt: now,
    }
  })

  const imported: string[] = []
  const skipped: string[] = []
  await runtime.commitMutation('user', projectDir, (store) => {
    const existingIds = new Set(store.entries().map(entry => entry.id))
    const existingTexts = new Set(store.entries().map(entry => entry.text.trim().toLowerCase()))
    const seenIds = new Set<string>()
    const seenTexts = new Set<string>()
    for (const entry of staged) {
      const textKey = entry.text.trim().toLowerCase()
      if (seenIds.has(entry.id) || seenTexts.has(textKey) || existingIds.has(entry.id) || existingTexts.has(textKey)) {
        skipped.push(entry.id)
        continue
      }
      seenIds.add(entry.id)
      seenTexts.add(textKey)
      existingIds.add(entry.id)
      existingTexts.add(textKey)
      store.upsertRestored(entry)
      imported.push(entry.id)
    }
  })

  return { imported, skipped, dir }
}
