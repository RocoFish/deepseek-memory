/**
 * Regression tests for the first v1.2.3 security/reliability round.
 *
 * These cover the four failure modes that can lose or redirect memory data:
 * path swaps after caching, concurrent mutations in one process, recovery
 * from an over-capacity file, and manual edits that leave `revision` untouched.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MemoryConfig } from '../src/config.ts'
import { MemoryRuntime, PROJECT_MEMORY_DIR, STORE_FILE, USER_MEMORY_DIR } from '../src/runtime.ts'
import { STORE_FORMAT, type MemoryEntry } from '../src/store.ts'
import { createMemoryTools } from '../src/tools.ts'
import { configFixture } from './fixtures.ts'

function sandbox(overrides: Partial<MemoryConfig> = {}): { root: string; home: string; cwd: string; runtime: MemoryRuntime; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'memory-sec-'))
  const home = join(root, 'home')
  const cwd = join(root, 'project')
  const runtime = new MemoryRuntime({ ...configFixture(), ...overrides }, home, cwd, () => 1000)
  return {
    root,
    home,
    cwd,
    runtime,
    cleanup: () => { rmSync(root, { recursive: true, force: true }) },
  }
}

function errorCode(code: string) {
  return (error: unknown) => error instanceof Error && 'code' in error && (error as { code: string }).code === code
}

function storedEntry(id: string, text: string, now: number): MemoryEntry {
  return {
    id,
    scope: 'project',
    subject: 'project',
    key: id,
    text,
    status: 'active',
    confidence: 'high',
    source: 'user',
    supersedes: [],
    tags: [],
    createdAt: now,
    updatedAt: now,
    origin: 'user',
  }
}

function writeProjectStore(file: string, entries: readonly MemoryEntry[], revision: number): void {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, `${JSON.stringify({
    format: STORE_FORMAT,
    tier: 'project',
    revision,
    updatedAt: 1,
    entries,
  }, undefined, 2)}\n`)
}

test('a tier directory replaced by a symlink after caching cannot receive writes', async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'fact before the swap', origin: 'user', now: 1 }))
    assert.equal(box.runtime.store('project').size, 1, 'the cached store is loaded before the swap')

    const tierDir = join(box.cwd, PROJECT_MEMORY_DIR)
    const outside = join(box.root, 'outside')
    mkdirSync(outside, { recursive: true })
    rmSync(tierDir, { recursive: true, force: true })
    symlinkSync(outside, tierDir, process.platform === 'win32' ? 'junction' : 'dir')

    await assert.rejects(
      () => box.runtime.commitMutation('project', undefined, store => store.add({ text: 'must not land outside', origin: 'user', now: 2 })),
      errorCode('MEMORY_STORE_ESCAPE'),
    )
    assert.deepEqual(readdirSync(outside), [], 'the symlink target must stay untouched')
  } finally { box.cleanup() }
})

test('a dangling symlink at the tier directory is refused, not treated as missing', { skip: process.platform === 'win32' }, async () => {
  const box = sandbox()
  try {
    mkdirSync(box.cwd, { recursive: true })
    symlinkSync(join(box.root, 'missing-target'), join(box.cwd, PROJECT_MEMORY_DIR))
    await assert.rejects(
      () => box.runtime.commitMutation('project', undefined, store => store.add({ text: 'must not be created through a dangling link', origin: 'user', now: 1 })),
      errorCode('MEMORY_STORE_ESCAPE'),
    )
  } finally { box.cleanup() }
})

test('a store file swapped for a symlink is refused before reading or writing', { skip: process.platform === 'win32' }, async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'fact before the file swap', origin: 'user', now: 1 }))
    const tierDir = join(box.cwd, PROJECT_MEMORY_DIR)
    const file = join(tierDir, STORE_FILE)
    const outsideFile = join(box.root, 'outside.json')
    writeFileSync(outsideFile, '{"outside":true}\n')
    const original = readFileSync(file)
    rmSync(file)
    symlinkSync(outsideFile, file)
    assert.equal(existsSync(file), true)

    await assert.rejects(
      () => box.runtime.commitMutation('project', undefined, store => store.add({ text: 'must not overwrite the target', origin: 'user', now: 2 })),
      errorCode('MEMORY_STORE_ESCAPE'),
    )
    assert.equal(readFileSync(outsideFile, 'utf8'), '{"outside":true}\n', 'the link target must not be written')
    assert.ok(original.length > 0)
  } finally { box.cleanup() }
})

test('the lock path rejects a planted symlink instead of following it', { skip: process.platform === 'win32' }, async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'fact before the lock swap', origin: 'user', now: 1 }))
    const lockPath = join(box.cwd, PROJECT_MEMORY_DIR, '.memory-store.lock')
    const outside = join(box.root, 'outside-lock')
    writeFileSync(outside, 'keep me\n')
    symlinkSync(outside, lockPath)

    await assert.rejects(
      () => box.runtime.commitMutation('project', undefined, store => store.add({ text: 'must not run with a symlinked lock', origin: 'user', now: 2 })),
      errorCode('MEMORY_STORE_ESCAPE'),
    )
    assert.equal(readFileSync(outside, 'utf8'), 'keep me\n', 'the symlink target must not be read or removed')
  } finally { box.cleanup() }
})

test('concurrent mutations in one runtime are serialized and all persist', async () => {
  const box = sandbox({ maxEntries: 50 })
  try {
    const count = 12
    await Promise.all(Array.from({ length: count }, (_, index) =>
      box.runtime.commitMutation('project', undefined, store =>
        store.add({ text: `concurrent fact ${index}`, origin: 'user', now: index + 1 }))))

    const file = join(box.cwd, PROJECT_MEMORY_DIR, STORE_FILE)
    const onDisk = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(onDisk.entries.length, count, 'every concurrent mutation must reach disk')
    assert.equal(box.runtime.store('project').size, count, 'the cache must match the persisted store')
    const texts = new Set(onDisk.entries.map((entry: { text: string }) => entry.text))
    for (let index = 0; index < count; index += 1) {
      assert.ok(texts.has(`concurrent fact ${index}`), `missing concurrent fact ${index}`)
    }
  } finally { box.cleanup() }
})

test('an over-capacity store can recover by deleting and updating, but not by adding', async () => {
  const box = sandbox({ maxEntries: 3 })
  try {
    const file = join(box.cwd, PROJECT_MEMORY_DIR, STORE_FILE)
    const entries = Array.from({ length: 5 }, (_, index) => storedEntry(`e${index}`, `stored fact ${index}`, index + 1))
    writeProjectStore(file, entries, 7)

    const store = box.runtime.store('project')
    assert.equal(store.liveCount, 5)
    assert.equal(store.liveOverflow, 2)

    await assert.rejects(
      () => box.runtime.commitMutation('project', undefined, s => s.add({ text: 'a sixth fact', origin: 'user', now: 10 })),
      errorCode('MEMORY_STORE_FULL'),
    )

    await box.runtime.commitMutation('project', undefined, s =>
      s.update({ id: 'e0', text: 'updated fact zero', origin: 'user', now: 11 }))
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).entries.length, 5, 'updating in recovery mode must commit')

    const removeTool = createMemoryTools(box.runtime).find(candidate => candidate.name === 'memory_delete')
    assert.ok(removeTool)
    await removeTool.execute({ id: 'e1', tier: 'project' }, undefined)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).entries.length, 4, 'deleting from an over-capacity store must commit')
    await removeTool.execute({ id: 'e2', tier: 'project' }, undefined)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).entries.length, 3, 'the store must reach the configured cap')
    await removeTool.execute({ id: 'e3', tier: 'project' }, undefined)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).entries.length, 2, 'recovery must be able to go below the cap')

    const addTool = createMemoryTools(box.runtime).find(candidate => candidate.name === 'memory_add')
    assert.ok(addTool)
    await addTool.execute({ text: 'a fresh fact after recovery', tier: 'project' }, undefined)
    const after = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(after.entries.length, 3, 'adding is allowed again once a slot is free')
    assert.ok(after.entries.some((entry: { text: string }) => entry.text === 'updated fact zero'))
  } finally { box.cleanup() }
})

test('a manual edit that keeps revision unchanged causes MEMORY_STORE_CONFLICT and is preserved', async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'plugin fact', origin: 'user', now: 1 }))
    const file = join(box.cwd, PROJECT_MEMORY_DIR, STORE_FILE)
    const edited = JSON.parse(readFileSync(file, 'utf8'))
    const revisionBefore = edited.revision
    edited.entries.push(storedEntry('manual', 'a fact added by hand', 5))
    writeFileSync(file, `${JSON.stringify(edited, undefined, 2)}\n`)
    const manualBytes = readFileSync(file)

    await assert.rejects(
      () => box.runtime.commitMutation('project', undefined, store => store.add({ text: 'plugin fact after manual edit', origin: 'user', now: 2 })),
      errorCode('MEMORY_STORE_CONFLICT'),
    )
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).revision, revisionBefore, 'the manual edit kept its revision')
    assert.deepEqual(readFileSync(file), manualBytes, 'the conflicting write must not alter the file')

    const reloaded = box.runtime.store('project')
    assert.ok(reloaded.entries().some(entry => entry.id === 'manual'), 'the next read sees the manual edit')
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'retry after reload', origin: 'user', now: 3 }))
    const onDisk = JSON.parse(readFileSync(file, 'utf8'))
    assert.ok(onDisk.entries.some((entry: { id: string }) => entry.id === 'manual'), 'the retry keeps the manual entry')
    assert.ok(onDisk.entries.some((entry: { text: string }) => entry.text === 'retry after reload'))
  } finally { box.cleanup() }
})

test('manual file deletion or external creation is reported as a conflict, not silently overwritten', async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'first fact', origin: 'user', now: 1 }))
    const file = join(box.cwd, PROJECT_MEMORY_DIR, STORE_FILE)
    rmSync(file)
    await assert.rejects(
      () => box.runtime.commitMutation('project', undefined, store => store.add({ text: 'after deletion', origin: 'user', now: 2 })),
      errorCode('MEMORY_STORE_CONFLICT'),
    )
    assert.equal(existsSync(file), false, 'the deleted file must not be recreated by the refused write')

    // A fresh runtime that loaded an empty store must also refuse when a file
    // appears from outside before its first mutation.
    const emptyRoot = mkdtempSync(join(tmpdir(), 'memory-sec-empty-'))
    try {
      const home = join(emptyRoot, 'home')
      const cwd = join(emptyRoot, 'project')
      const runtime = new MemoryRuntime(configFixture(), home, cwd, () => 1000)
      assert.equal(runtime.store('project').size, 0)
      const externalFile = join(cwd, PROJECT_MEMORY_DIR, STORE_FILE)
      writeProjectStore(externalFile, [storedEntry('external', 'written outside', 1)], 1)
      const externalBytes = readFileSync(externalFile)
      await assert.rejects(
        () => runtime.commitMutation('project', undefined, store => store.add({ text: 'plugin write after external file', origin: 'user', now: 2 })),
        errorCode('MEMORY_STORE_CONFLICT'),
      )
      assert.deepEqual(readFileSync(externalFile), externalBytes, 'the external file must remain byte-for-byte intact')
    } finally { rmSync(emptyRoot, { recursive: true, force: true }) }
  } finally { box.cleanup() }
})

test('the user tier rejects a symlinked tier directory as well', async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('user', undefined, store => store.add({ text: 'a personal fact', origin: 'user', now: 1 }))
    const tierDir = join(box.home, USER_MEMORY_DIR)
    const outside = join(box.root, 'outside-user')
    mkdirSync(outside, { recursive: true })
    rmSync(tierDir, { recursive: true, force: true })
    symlinkSync(outside, tierDir, process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(
      () => box.runtime.commitMutation('user', undefined, store => store.add({ text: 'must not escape the user tier', origin: 'user', now: 2 })),
      errorCode('MEMORY_STORE_ESCAPE'),
    )
    assert.deepEqual(readdirSync(outside), [])
  } finally { box.cleanup() }
})
