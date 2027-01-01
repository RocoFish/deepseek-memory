/**
 * v1.4.0 review regression tests: restore borders, import staging,
 * destructive confirmation, duplicate registration, budget diagnostics,
 * and path-safe ids.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MemoryConfig } from '../src/config.ts'
import { configFixture } from './fixtures.ts'
import { applyRestore } from '../src/restore.ts'
import { MemoryRuntime, STORE_FILE, USER_MEMORY_DIR } from '../src/runtime.ts'
import { createSnapshot, listSnapshots, loadSnapshot, SNAPSHOT_DIR } from '../src/snapshot.ts'
import { MemoryError, MemoryStore, STORE_FORMAT, type MemoryEntry } from '../src/store.ts'
import { createMemoryTools } from '../src/tools.ts'
import { renderInjection } from '../src/injection.ts'

function sandbox(overrides: Partial<MemoryConfig> = {}): { root: string; home: string; cwd: string; runtime: MemoryRuntime; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'memory-v14-'))
  const home = join(root, 'home')
  const cwd = join(root, 'project')
  const runtime = new MemoryRuntime({ ...configFixture(), ...overrides }, home, cwd, () => 1000)
  return { root, home, cwd, runtime, cleanup: () => { rmSync(root, { recursive: true, force: true }) } }
}

function tool(runtime: MemoryRuntime, name: string) {
  const definition = createMemoryTools(runtime).find(candidate => candidate.name === name)
  assert.ok(definition, `tool ${name} must exist`)
  return definition
}

function entry(id: string, text: string, overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id,
    scope: 'project',
    subject: 'project',
    key: id,
    text,
    status: 'active',
    confidence: 'high',
    source: 'assistant',
    supersedes: [],
    tags: [],
    createdAt: 1,
    updatedAt: 1,
    origin: 'assistant',
    ...overrides,
  }
}

function errorCode(code: string) {
  return (error: unknown) => error instanceof MemoryError && error.code === code
}

test('restore refuses disabled tiers and never creates files in them', async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('project', undefined, store => store.add({
      text: 'project convention from a snapshot',
      origin: 'user',
      now: 1,
    }))
    const snapshot = createSnapshot(box.runtime, 'manual', 'test', 2000)
    const disabledRoot = mkdtempSync(join(tmpdir(), 'memory-v14-disabled-'))
    try {
      const disabledCwd = join(disabledRoot, 'project-disabled')
      const runtime = new MemoryRuntime(configFixture({ project: false }), box.home, disabledCwd, () => 1000)
      const loaded = loadSnapshot(runtime, snapshot.id)
      const entryId = loaded.tiers.project!.entries[0]!.id
      await assert.rejects(
        () => applyRestore(runtime, loaded, [{ tier: 'project', id: entryId, direction: 'add' }], 3000),
        errorCode('MEMORY_TIER_DISABLED'),
      )
      assert.equal(existsSync(join(disabledCwd, '.dsh-memory')), false, 'a disabled tier must not be recreated')
    } finally { rmSync(disabledRoot, { recursive: true, force: true }) }
  } finally { box.cleanup() }
})

test('restore caps forged provenance and supports an empty-library backup', async () => {
  const box = sandbox()
  try {
    const seeded = await box.runtime.commitMutation('user', undefined, store => store.add({
      text: 'user confirmed fact to restore',
      origin: 'user',
      now: 1,
    }))
    const id = seeded.result.entry.id
    const snapshot = createSnapshot(box.runtime, 'manual', 'test', 2000)
    await box.runtime.commitMutation('user', undefined, store => store.remove(id, 2))
    rmSync(join(box.home, USER_MEMORY_DIR, STORE_FILE))
    const loaded = loadSnapshot(box.runtime, snapshot.id)
    const result = await applyRestore(box.runtime, loaded, [{ tier: 'user', id, direction: 'add' }], 3000)
    assert.ok(result.preRestoreId.startsWith('pre-restore-'))
    const restored = box.runtime.store('user').entries().find(candidate => candidate.id === id)!
    assert.equal(restored.confidence, 'high')
    assert.equal(restored.source, 'import')
    assert.equal(restored.origin, 'import')
  } finally { box.cleanup() }
})

test('cross-tier restore validates secret-shaped entries before committing any tier', async () => {
  const box = sandbox()
  try {
    const snapshot = {
      snapshotVersion: 1,
      id: 'manual-2026-01-01T00-00-00-000Z-deadbeef',
      kind: 'manual' as const,
      trigger: 'test',
      createdAt: 2000,
      tiers: {
        project: {
          format: STORE_FORMAT,
          tier: 'project' as const,
          revision: 1,
          updatedAt: 1,
          entries: [entry('project01', 'project fact')],
        },
        user: {
          format: STORE_FORMAT,
          tier: 'user' as const,
          revision: 1,
          updatedAt: 1,
          entries: [entry('secret01', 'leaked ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789', {
            scope: 'personal-global',
            subject: 'preference',
          })],
        },
      },
    }
    await assert.rejects(
      () => applyRestore(box.runtime, snapshot, [
        { tier: 'project', id: 'project01', direction: 'add' },
        { tier: 'user', id: 'secret01', direction: 'add' },
      ], 3000),
      errorCode('MEMORY_SECRET_DETECTED'),
    )
    assert.equal(existsSync(join(box.cwd, '.dsh-memory', STORE_FILE)), false, 'project tier must remain untouched')
  } finally { box.cleanup() }
})

test('unsafe ids are rejected at snapshot load', async () => {
  const box = sandbox()
  try {
    const dir = join(box.home, USER_MEMORY_DIR, SNAPSHOT_DIR)
    mkdirSync(dir, { recursive: true })
    const id = 'manual-2026-01-01T00-00-00-000Z-deadbeef'
    writeFileSync(join(dir, `${id}.json`), JSON.stringify({
      snapshotVersion: 1,
      id,
      kind: 'manual',
      trigger: 'test',
      createdAt: 1,
      tiers: {
        user: {
          format: STORE_FORMAT,
          tier: 'user',
          revision: 1,
          updatedAt: 1,
          entries: [entry('../../../../tmp/pwn', 'bad id', {
            scope: 'personal-global',
            subject: 'preference',
          })],
        },
      },
    }))
    assert.throws(() => loadSnapshot(box.runtime, id), errorCode('MEMORY_STORE_MALFORMED'))
  } finally { box.cleanup() }
})

test('destructive operations require the confirmation code from the current user message', async () => {
  const box = sandbox({ requireConfirmation: true })
  try {
    const seeded = await box.runtime.commitMutation('user', undefined, store => store.add({
      text: 'a fact the user may later delete',
      origin: 'assistant',
      now: 1,
    }))
    const id = seeded.result.entry.id
    const remove = tool(box.runtime, 'memory_delete')
    const exec = { agent: { id: 'session-1' } }
    const first = await remove.execute({ id, tier: 'user' }, exec).catch((error: unknown) => error)
    assert.ok(first instanceof Error && 'code' in first && (first as { code: string }).code === 'MEMORY_CONFIRMATION_REQUIRED')
    const code = /confirmation code: ([A-F0-9-]+)/.exec(first.message)?.[1]
    assert.ok(code, 'the error must publish a confirmation code')
    assert.match(first.message, new RegExp(id))
    assert.match(first.message, /a fact the user may later delete/)
    assert.equal(box.runtime.store('user').size, 1)

    box.runtime.noteSessionUserTexts('session-1', [`please delete ${id}`])
    const second = await remove.execute({ id, tier: 'user' }, exec).catch((error: unknown) => error)
    assert.ok(second instanceof Error && 'code' in second && (second as { code: string }).code === 'MEMORY_CONFIRMATION_REQUIRED')
    const freshCode = /confirmation code: ([A-F0-9-]+)/.exec(second.message)?.[1]
    assert.ok(freshCode, 'a retry re-issues the still-valid code')
    assert.equal(freshCode, code, 'a user message without the code keeps the pending code in force')

    box.runtime.noteSessionUserTexts('session-1', [`confirm ${freshCode}`])
    await remove.execute({ id, tier: 'user' }, exec)
    assert.equal(box.runtime.store('user').size, 0)
  } finally { box.cleanup() }
})

test('memory_arbitrate requires confirmation for its target ids', async () => {
  const box = sandbox({ requireConfirmation: true })
  try {
    const seeded = await box.runtime.commitMutation('user', undefined, store => store.add({
      text: 'user fact for arbitration',
      origin: 'assistant',
      now: 1,
    }))
    const id = seeded.result.entry.id
    const arbitrate = tool(box.runtime, 'memory_arbitrate')
    const exec = { agent: { id: 'session-1' } }
    const first = await arbitrate.execute({ action: 'adopt', ids: [id] }, exec).catch((error: unknown) => error)
    assert.ok(first instanceof Error && 'code' in first && (first as { code: string }).code === 'MEMORY_CONFIRMATION_REQUIRED')
    const code = /confirmation code: ([A-F0-9-]+)/.exec(first.message)?.[1]
    assert.ok(code)
    box.runtime.noteSessionUserTexts('session-1', [`please adopt card ${id} with code ${code}`])
    const output = String(await arbitrate.execute({ action: 'adopt', ids: [id] }, exec))
    assert.match(output, /Adopted/)
  } finally { box.cleanup() }
})

test('memory_import stages cards as non-injectable imported and confirm-import activates them', async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('user', undefined, store => store.add({
      text: 'exported personal preference',
      origin: 'user',
      now: 1,
    }))
    const exported = String(await tool(box.runtime, 'memory_export').execute({ format: 'jsonl', include_user: true }, undefined))
    const dir = /to (.+)$/m.exec(exported)![1]!.trim()

    const id = box.runtime.store('user').entries()[0]!.id
    await tool(box.runtime, 'memory_delete').execute({ id, tier: 'user' }, undefined)
    const imported = String(await tool(box.runtime, 'memory_import').execute({ source: dir }, undefined))
    assert.match(imported, /Imported 1 card/)
    const staged = box.runtime.store('user').entries()[0]!
    assert.equal(staged.id, id)
    assert.equal(staged.scope, 'imported')
    assert.equal(staged.origin, 'import')
    assert.equal(staged.source, 'import')
    assert.equal(box.runtime.store('user').liveCount, 0, 'imported staging does not consume live budget')
    assert.doesNotMatch(renderInjection(box.runtime, undefined).rendered.text, /exported personal preference/)

    const conflicts = String(await tool(box.runtime, 'memory_conflicts').execute({}, undefined))
    assert.match(conflicts, /imported/)
    const confirmed = String(await tool(box.runtime, 'memory_arbitrate').execute({
      action: 'confirm-import',
      ids: [id],
      scope: 'personal-global',
    }, undefined))
    assert.match(confirmed, /Confirmed/)
    const active = box.runtime.store('user').entries()[0]!
    assert.equal(active.scope, 'personal-global')
    assert.equal(active.status, 'active')
    assert.equal(active.confidence, 'user-confirmed')
    assert.equal(active.origin, 'user')
    assert.match(renderInjection(box.runtime, undefined).rendered.text, /exported personal preference/)
  } finally { box.cleanup() }
})

test('memory_import refuses tampered export directories', async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('user', undefined, store => store.add({
      text: 'tamper target fact',
      origin: 'user',
      now: 1,
    }))
    const exported = String(await tool(box.runtime, 'memory_export').execute({ format: 'jsonl', include_user: true }, undefined))
    const dir = /to (.+)$/m.exec(exported)![1]!.trim()
    writeFileSync(join(dir, 'memories.jsonl'), `${readFileSync(join(dir, 'memories.jsonl'), 'utf8')}\n{"id":"extra"}\n`)
    await assert.rejects(
      () => tool(box.runtime, 'memory_import').execute({ source: dir }, undefined),
      errorCode('MEMORY_IMPORT_UNVERIFIED'),
    )
  } finally { box.cleanup() }
})

test('duplicate add keeps different registrations separate and matches identical ones', () => {
  const store = new MemoryStore('user', { maxEntries: 5, maxEntryChars: 200 })
  const first = store.add({ text: 'User uses pnpm.', origin: 'assistant', now: 1 })
  assert.equal(first.entry.key, first.entry.id)
  const second = store.add({
    text: 'User uses pnpm.',
    origin: 'assistant',
    now: 2,
    subject: 'workflow',
    key: 'package-manager',
  })
  assert.equal(second.created, true, 'a different subject/key is a separate card')
  assert.notEqual(second.entry.id, first.entry.id)
  assert.equal(second.entry.subject, 'workflow')
  assert.equal(second.entry.key, 'package-manager')
  assert.equal(store.size, 2)

  const same = store.add({
    text: 'User uses pnpm.',
    origin: 'assistant',
    now: 3,
    subject: 'workflow',
    key: 'package-manager',
  })
  assert.equal(same.created, false)
  assert.equal(same.entry.id, second.entry.id)
  assert.equal(store.size, 2)

  const third = store.add({ text: 'User uses pnpm.', origin: 'assistant', now: 4, key: 'other-key' })
  assert.equal(third.created, true, 'a different explicit key is also a separate card')
  assert.equal(store.size, 3)
})

test('memory_status reports cards omitted by the injection budget', async () => {
  const box = sandbox({ maxEntries: 10, injectChars: 300 })
  try {
    await box.runtime.commitMutation('user', undefined, (store) => {
      for (let index = 0; index < 6; index += 1) {
        store.add({ text: `budget fact number ${index} with enough words to consume budget quickly`, origin: 'assistant', now: index + 1 })
      }
    })
    const row = box.runtime.describe().find(candidate => candidate.tier === 'user')!
    assert.ok(row.budgetOmitted > 0, `expected budget omissions, got ${row.budgetOmitted}`)
    const status = String(await tool(box.runtime, 'memory_status').execute({}, undefined))
    assert.match(status, /omitted by the injectChars budget/)
  } finally { box.cleanup() }
})

test('manual snapshots are capped at the newest fifty', async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('user', undefined, store => store.add({ text: 'snapshot seed fact', origin: 'user', now: 1 }))
    for (let index = 0; index < 51; index += 1) {
      createSnapshot(box.runtime, 'manual', `test-${index}`, 10_000 + index)
    }
    const manual = listSnapshots(box.runtime).filter(meta => meta.kind === 'manual')
    assert.equal(manual.length, 50)
  } finally { box.cleanup() }
})

test('snapshots require a user tier rather than falling back into the project repository', async () => {
  const box = sandbox({ user: false, project: true })
  try {
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'project fact', origin: 'user', now: 1 }))
    assert.throws(() => createSnapshot(box.runtime, 'manual', 'test'), errorCode('MEMORY_NO_USER_TIER'))
    assert.equal(existsSync(join(box.cwd, '.dsh-memory', SNAPSHOT_DIR)), false)
  } finally { box.cleanup() }
})
