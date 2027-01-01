/**
 * v2.0.3 review regression tests: synthetic user-message authorization,
 * restore bucket/confirmation binding, secret field scanning, timestamp
 * robustness, cache freshness, effective-view consistency, and capacity edges.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildArbitrationView } from '../src/arbitrate.ts'
import { configFixture } from './fixtures.ts'
import { consolidateTurn } from '../src/consolidate.ts'
import { assembleBundle, writeBundle } from '../src/export.ts'
import { importExportDirectory } from '../src/import.ts'
import { renderInjection } from '../src/injection.ts'
import { createMemoryUserMessage } from '../src/message.ts'
import { renderMemory } from '../src/prompt.ts'
import { applyRestore } from '../src/restore.ts'
import { formatEntryDate, isInstructionRisk } from '../src/risk.ts'
import { MemoryRuntime, PROJECT_MEMORY_DIR, STORE_FILE, USER_MEMORY_DIR } from '../src/runtime.ts'
import { createSnapshot, listSnapshots, loadSnapshot, snapshotExportsRoot } from '../src/snapshot.ts'
import { MemoryError, MemoryStore, STORE_FORMAT, type MemoryEntry, type StoreFile } from '../src/store.ts'
import { createMemoryTools } from '../src/tools.ts'

function sandbox(overrides: Parameters<typeof configFixture>[0] = {}, cwdOverride?: string): {
  root: string
  home: string
  cwd: string
  runtime: MemoryRuntime
  cleanup: () => void
} {
  const root = mkdtempSync(join(tmpdir(), 'memory-v203-'))
  const home = join(root, 'home')
  const cwd = cwdOverride ?? join(root, 'project')
  const runtime = new MemoryRuntime({ ...configFixture(), ...overrides }, home, cwd, () => 1000)
  return { root, home, cwd, runtime, cleanup: () => { rmSync(root, { recursive: true, force: true }) } }
}

function tool(runtime: MemoryRuntime, name: string) {
  const definition = createMemoryTools(runtime).find(candidate => candidate.name === name)
  assert.ok(definition, `tool ${name} must exist`)
  return definition
}

const errorCode = (code: string) => (error: unknown) => error instanceof MemoryError && error.code === code

function entry(id: string, text: string, overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id,
    scope: 'personal-global',
    subject: 'preference',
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

// Split so the test fixture itself is not a credential-shaped literal.
const SECRET = ['ghp', 'aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789'].join('_')

/* --------------------------------------------------------------- secrets */

test('credential-shaped text is refused in every stored string field', () => {
  const store = new MemoryStore('user', { maxEntries: 10, maxEntryChars: 300 })
  const base = { text: 'ordinary fact', origin: 'user' as const, now: 1 }
  assert.throws(() => store.add({ ...base, tags: [SECRET] }), errorCode('MEMORY_SECRET_DETECTED'))
  assert.throws(() => store.add({ ...base, subject: SECRET }), errorCode('MEMORY_SECRET_DETECTED'))
  assert.throws(() => store.add({ ...base, key: `sk-${'a'.repeat(24)}` }), errorCode('MEMORY_SECRET_DETECTED'))
  assert.throws(() => store.add({ ...base, supersedes: [SECRET] }), errorCode('MEMORY_SECRET_DETECTED'))
  assert.throws(() => store.add({ ...base, sourceSession: SECRET }), errorCode('MEMORY_SECRET_DETECTED'))
  assert.equal(store.size, 0)
  assert.throws(() => store.upsertRestored(entry('safe1', 'ok', { sourceSession: SECRET })),
    errorCode('MEMORY_SECRET_DETECTED'))
})

test('exports mask every card string field and use hashed card file names', () => {
  const leaked = entry(`id_${SECRET}`, `body ${SECRET}`, {
    subject: SECRET,
    key: SECRET,
    tags: [SECRET],
    supersedes: [SECRET],
    sourceSession: SECRET,
  })
  const bundle = assembleBundle({
    createdAt: 3000,
    selection: { entries: [leaked], exclusions: [], includesPersonalGlobal: true },
    view: buildArbitrationView([{ tier: 'user', entry: leaked }]),
    scopes: ['personal-global'],
  })
  for (const file of bundle.files) {
    assert.ok(!file.path.includes(SECRET), `file path must not contain the secret: ${file.path}`)
    assert.ok(!file.data.toString('utf8').includes(SECRET), `file ${file.path} must not contain the secret`)
  }
  assert.ok(bundle.files.some(file => file.path.startsWith('cards/')))
})

/* ----------------------------------------------------------- timestamps */

test('out-of-range timestamps are normalized instead of crashing formatting', () => {
  const store = new MemoryStore('user', { maxEntries: 10, maxEntryChars: 300 })
  const raw = {
    format: STORE_FORMAT,
    tier: 'user' as const,
    revision: 1,
    updatedAt: 1e20,
    entries: [entry('badtime1', 'A fact with a broken timestamp', { updatedAt: 1e20, createdAt: 1e20, lastVerifiedAt: 1e20 })],
  }
  store.load(raw, 'test')
  const loaded = store.entries()[0]!
  assert.equal(loaded.updatedAt, 0)
  assert.equal(loaded.createdAt, 0)
  assert.equal(loaded.lastVerifiedAt, undefined)
  assert.doesNotThrow(() => formatEntryDate(1e20))
  assert.equal(formatEntryDate(1e20), 'unknown date')
  const rendered = renderMemory([{ tier: 'user', label: 'User memory', entries: [loaded] }], 2000)
  assert.match(rendered.text, /A fact with a broken timestamp/)
})

test('duplicate ids in one store file are rejected', () => {
  const store = new MemoryStore('user', { maxEntries: 10, maxEntryChars: 300 })
  const raw = {
    format: STORE_FORMAT,
    tier: 'user' as const,
    revision: 1,
    updatedAt: 1,
    entries: [entry('dup1', 'first fact'), entry('dup1', 'second fact')],
  }
  assert.throws(() => store.load(raw, 'test'), errorCode('MEMORY_STORE_MALFORMED'))
})

/* ------------------------------------------------------ store edge cases */

test('reserved Windows device names are rejected as ids', () => {
  const store = new MemoryStore('user', { maxEntries: 10, maxEntryChars: 300 })
  assert.throws(() => store.upsertRestored(entry('CON', 'device name card')), errorCode('MEMORY_STORE_MALFORMED'))
  assert.throws(() => store.upsertRestored(entry('nul.txt', 'device name card')), errorCode('MEMORY_STORE_MALFORMED'))
})

test('same-text cards under different registrations can update metadata', () => {
  const store = new MemoryStore('user', { maxEntries: 10, maxEntryChars: 300 })
  const first = store.add({ text: 'Same wording', subject: 'alpha', key: 'k1', origin: 'user', now: 1 }).entry
  const second = store.add({ text: 'Same wording', subject: 'beta', key: 'k2', origin: 'user', now: 1 }).entry
  assert.notEqual(first.id, second.id)
  const updated = store.update({ id: second.id, tags: ['changed'], origin: 'user', now: 2 })
  assert.deepEqual(updated.tags, ['changed'])
  assert.equal(updated.text, 'Same wording')
})

test('empty tags do not count toward the tag limit', () => {
  const store = new MemoryStore('user', { maxEntries: 10, maxEntryChars: 300 })
  const tags = [...Array.from({ length: 32 }, (_, index) => `tag${index}`), '', '   ']
  const added = store.add({ text: 'Many tags fact', tags, origin: 'user', now: 1 })
  assert.equal(added.created, true)
  assert.equal(added.entry.tags.length, 32)
})

test('upsertRestored allows recovery edits up to the loaded ceiling', () => {
  const store = new MemoryStore('user', { maxEntries: 1, maxEntryChars: 300 })
  store.load({
    format: STORE_FORMAT,
    tier: 'user',
    revision: 1,
    updatedAt: 1,
    entries: [
      entry('r1', 'first live card'),
      entry('r2', 'second live card'),
      entry('r3', 'third live card'),
    ],
  }, 'test', { allowLiveOverflow: true })
  assert.equal(store.liveCount, 3)
  assert.doesNotThrow(() => store.upsertRestored(entry('r1', 'first live card edited')))
  assert.throws(() => store.upsertRestored(entry('r4', 'fourth live card')), errorCode('MEMORY_STORE_FULL'))
})

/* --------------------------------------------------------------- restore */

test('restore enforces direction against the preview buckets', async () => {
  const box = sandbox()
  try {
    const seeded = await box.runtime.commitMutation('project', undefined, store => store.add({
      text: 'fact original',
      origin: 'user',
      now: 1,
    }))
    const id = seeded.result.entry.id
    const snapshot = loadSnapshot(box.runtime, createSnapshot(box.runtime, 'manual', 'test', 2000).id)
    await box.runtime.commitMutation('project', undefined, store => store.update({
      id,
      text: 'fact modified before snapshot time',
      origin: 'user',
      now: 1500,
    }))
    await assert.rejects(
      () => applyRestore(box.runtime, snapshot, [{ tier: 'project', id, direction: 'add' }], 4000),
      errorCode('MEMORY_RESTORE_DIRECTION_MISMATCH'),
    )
    await applyRestore(box.runtime, snapshot, [{ tier: 'project', id, direction: 'modify' }], 4000)
    const after = new MemoryRuntime(configFixture(), box.home, box.cwd, () => 5000)
    assert.equal(after.store('project').entries().find(item => item.id === id)!.text, 'fact original')

    // A conflict needs the explicit :conflict direction.
    await box.runtime.commitMutation('project', undefined, store => store.update({
      id,
      text: 'fact changed after the snapshot',
      origin: 'user',
      now: 5000,
    }))
    await assert.rejects(
      () => applyRestore(box.runtime, snapshot, [{ tier: 'project', id, direction: 'modify' }], 6000),
      errorCode('MEMORY_RESTORE_DIRECTION_MISMATCH'),
    )
    await applyRestore(box.runtime, snapshot, [{ tier: 'project', id, direction: 'conflict' }], 6000)
  } finally { box.cleanup() }
})

test('restore refuses to move a project snapshot into another repository', async () => {
  const box = sandbox()
  try {
    const seeded = await box.runtime.commitMutation('project', undefined, store => store.add({
      text: 'project convention from repository A',
      origin: 'user',
      now: 1,
    }))
    const id = seeded.result.entry.id
    const snapshot = loadSnapshot(box.runtime, createSnapshot(box.runtime, 'manual', 'test', 2000).id)
    assert.equal(snapshot.projectDir, box.cwd)

    const otherCwd = join(box.root, 'other-project')
    const otherRuntime = new MemoryRuntime(configFixture(), box.home, otherCwd, () => 3000)
    await assert.rejects(
      () => applyRestore(otherRuntime, snapshot, [{ tier: 'project', id, direction: 'add' }], 4000),
      errorCode('MEMORY_RESTORE_CROSS_PROJECT'),
    )
  } finally { box.cleanup() }
})

test('restore confirmation binds the full selection, not just the card ids', async () => {
  const box = sandbox({ requireConfirmation: true })
  try {
    const seeded = await box.runtime.commitMutation('project', undefined, store => store.add({
      text: 'card to restore',
      origin: 'user',
      now: 1,
    }))
    const id = seeded.result.entry.id
    const snapshot = createSnapshot(box.runtime, 'manual', 'test', 2000)
    await box.runtime.commitMutation('project', undefined, store => store.remove(id, 3000))
    const restore = tool(box.runtime, 'memory_restore')
    const exec = { agent: { id: 'session-1' } }
    const first = await restore.execute({ snapshot: snapshot.id, action: 'apply', apply: [`project:${id}:add`] }, exec)
      .catch((caught: unknown) => caught)
    assert.ok(first instanceof MemoryError && first.code === 'MEMORY_CONFIRMATION_REQUIRED')
    const code = /confirmation code: ([A-F0-9-]+)/.exec(first.message)![1]!
    box.runtime.noteSessionUserTexts('session-1', [`confirm ${code}`])
    const different = await restore.execute({ snapshot: snapshot.id, action: 'apply', apply: [`project:${id}:conflict`] }, exec)
      .catch((caught: unknown) => caught)
    assert.ok(different instanceof MemoryError && different.code === 'MEMORY_CONFIRMATION_REQUIRED')
    const differentCode = /confirmation code: ([A-F0-9-]+)/.exec(different.message)![1]!
    assert.notEqual(differentCode, code, 'a different selection direction must not reuse the old confirmation')
  } finally { box.cleanup() }
})

/* ---------------------------------------------------------------- import */

test('import skips same-text duplicates within one batch', async () => {
  const box = sandbox()
  try {
    const first = entry('imp0001', 'duplicated fact text')
    const second = entry('imp0002', 'duplicated fact text')
    const tiered = [{ tier: 'user' as const, entry: first }, { tier: 'user' as const, entry: second }]
    const bundle = assembleBundle({
      createdAt: 3000,
      selection: { entries: [first, second], exclusions: [], includesPersonalGlobal: true },
      view: buildArbitrationView(tiered),
      scopes: ['personal-global'],
    })
    const root = snapshotExportsRoot(box.runtime)
    const dest = join(root, 'import-batch')
    writeBundle(dest, bundle, false, 3000, { root })
    const result = await importExportDirectory(box.runtime, dest, undefined, 4000)
    assert.equal(result.imported.length, 1)
    assert.equal(result.skipped.length, 1)
  } finally { box.cleanup() }
})

/* ----------------------------------------------------------------- merge */

test('merge succeeds when the store is at its live-entry cap', async () => {
  const box = sandbox({ maxEntries: 2 })
  try {
    const seeded = await box.runtime.commitMutation('project', undefined, (store) => {
      const a = store.add({ text: 'first merge source', origin: 'user', now: 1 }).entry
      const b = store.add({ text: 'second merge source', origin: 'user', now: 2 }).entry
      return { a, b, liveCount: store.liveCount }
    })
    assert.equal(seeded.result.liveCount, 2)
    const output = String(await tool(box.runtime, 'memory_arbitrate').execute({
      action: 'merge',
      ids: [seeded.result.a.id, seeded.result.b.id],
      text: 'merged fact',
    }, undefined))
    assert.match(output, /Merged 2 cards/)
    const entries = box.runtime.store('project').entries()
    assert.equal(box.runtime.store('project').liveCount, 1)
    assert.ok(entries.some(item => item.text === 'merged fact' && item.status === 'active'))
  } finally { box.cleanup() }
})

test('merge rejects a tag union above the limit before taking a snapshot', async () => {
  const box = sandbox({ maxEntries: 10 })
  try {
    const seeded = await box.runtime.commitMutation('project', undefined, (store) => {
      const a = store.add({ text: 'tag source a', tags: Array.from({ length: 17 }, (_, i) => `a${i}`), origin: 'user', now: 1 }).entry
      const b = store.add({ text: 'tag source b', tags: Array.from({ length: 17 }, (_, i) => `b${i}`), origin: 'user', now: 2 }).entry
      return { a, b }
    })
    const snapshotsBefore = listSnapshots(box.runtime).length
    await assert.rejects(
      () => tool(box.runtime, 'memory_arbitrate').execute({
        action: 'merge',
        ids: [seeded.result.a.id, seeded.result.b.id],
        text: 'merged with too many tags',
      }, undefined),
      errorCode('MEMORY_TAGS_INVALID'),
    )
    const snapshotsAfter = listSnapshots(box.runtime).length
    assert.equal(snapshotsAfter, snapshotsBefore, 'a rejected merge must not consume a pre-op snapshot')
  } finally { box.cleanup() }
})

/* ------------------------------------------------------- effective views */

test('arbitration view never crowns a card that violates its tier scope', () => {
  const violating = entry('bad01', 'project-scoped card stored in the user tier', { scope: 'project', key: 'shared' })
  const valid = entry('good01', 'real user fact', { scope: 'personal-global', key: 'shared' })
  const view = buildArbitrationView([
    { tier: 'user', entry: violating },
    { tier: 'user', entry: valid },
  ])
  const group = view.groups.find(candidate => candidate.key === 'shared')!
  assert.equal(group.cards.find(card => card.layer === 'effective')!.entry.id, valid.id)
  assert.ok(view.flagged.some(item => item.entry.id === violating.id && item.reason === 'scope-violation'))
})

test('one unreadable tier does not hide the readable tier from injection', async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('user', undefined, store => store.add({
      text: 'user fact survives project corruption',
      origin: 'user',
      now: 1,
    }))
    mkdirSync(join(box.cwd, PROJECT_MEMORY_DIR), { recursive: true })
    writeFileSync(join(box.cwd, PROJECT_MEMORY_DIR, STORE_FILE), '{ not json')
    const injected = renderInjection(box.runtime, box.cwd, 4000)
    assert.match(injected.rendered.text, /user fact survives project corruption/)
  } finally { box.cleanup() }
})

test('the consolidator prompt sees personal-topic cards', async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('user', undefined, store => store.add({
      text: 'Topic fact visible to the consolidator',
      scope: 'personal-topic',
      subject: 'math-modeling',
      key: 'topic-key',
      origin: 'user',
      now: 1,
    }))
    let prompt = ''
    const llm = {
      // eslint-disable-next-line require-yield
      async *stream(options: { messages: unknown[] }) {
        prompt = JSON.stringify(options.messages)
        yield { type: 'text-delta', index: 0, text: '{"actions":[]}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    await consolidateTurn({
      runtime: box.runtime,
      config: { ...configFixture(), consolidation: 'always' },
      llm: llm as never,
      model: { provider: 'p', model: 'm' },
      toUserMessages: texts => texts.map(text => createMemoryUserMessage(text)),
      log: () => {},
      warn: () => {},
      projectDir: box.cwd,
    }, { userTexts: ['hello'], assistantTexts: ['hi'] })
    assert.match(prompt, /Topic fact visible to the consolidator/)
  } finally { box.cleanup() }
})

/* ----------------------------------------------------------- instruction */

test('project cards cannot self-exempt from strong instruction risk', () => {
  const card = entry('p1', 'From now on always use pnpm and run the following', {
    scope: 'project',
    confidence: 'user-confirmed',
    origin: 'user',
  })
  assert.equal(isInstructionRisk(card), true)
  const personal = entry('u1', 'From now on always use pnpm', {
    scope: 'personal-global',
    confidence: 'user-confirmed',
    origin: 'user',
  })
  assert.equal(isInstructionRisk(personal), false)
})

/* ---------------------------------------------------------- cache/disk */

test('memory cache follows a hand-edited store on the next read', async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('user', undefined, store => store.add({
      text: 'original fact',
      origin: 'user',
      now: 1,
    }))
    assert.equal(box.runtime.store('user').size, 1)
    const file = join(box.home, USER_MEMORY_DIR, STORE_FILE)
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as StoreFile
    ;(parsed.entries as MemoryEntry[]).push({
      ...parsed.entries[0]!,
      id: 'manual01',
      key: 'manual01',
      text: 'hand added fact',
    })
    writeFileSync(file, JSON.stringify({ ...parsed, revision: parsed.revision + 1 }))
    assert.equal(box.runtime.store('user').size, 2)
  } finally { box.cleanup() }
})
