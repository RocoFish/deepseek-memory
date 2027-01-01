/**
 * Snapshot, export, and restore tests — the "take it with you, and look before
 * you roll back" half of the roadmap.
 *
 * The acceptance cases pinned here, straight from the plan:
 *
 * - an exported bundle verifies, and deleting one card file is a *located*
 *   failure, not a silent gap;
 * - credential-shaped strings are masked and counted, never exported raw;
 * - restore always previews first, backs up the current library before
 *   writing, and touches only the confirmed selections.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { buildArbitrationView } from '../src/arbitrate.ts'
import { assembleBundle, buildZip, redactSecrets, verifyExport, writeBundle } from '../src/export.ts'
import { applyRestore, diffRestore } from '../src/restore.ts'
import { MemoryRuntime, PROJECT_MEMORY_DIR, STORE_FILE, USER_MEMORY_DIR } from '../src/runtime.ts'
import { createSnapshot, listSnapshots, loadSnapshot, maybeAutoSnapshot, SNAPSHOT_DIR } from '../src/snapshot.ts'
import type { MemoryConfig } from '../src/config.ts'
import type { MemoryEntry } from '../src/store.ts'
import { createMemoryTools } from '../src/tools.ts'
import { configFixture } from './fixtures.ts'

const config = configFixture()

/** Export card file names are derived from a hash of the id, never the id itself. */
const exportedCardPath = (id: string): string =>
  `cards/${createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 16)}.md`

function sandbox(overrides: Partial<MemoryConfig> = {}): { root: string; home: string; cwd: string; runtime: MemoryRuntime; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'memory-snap-'))
  const home = join(root, 'home')
  const cwd = join(root, 'project')
  const runtime = new MemoryRuntime({ ...config, ...overrides }, home, cwd, () => 1000)
  return { root, home, cwd, runtime, cleanup: () => { rmSync(root, { recursive: true, force: true }) } }
}

function tool(runtime: MemoryRuntime, name: string) {
  const definition = createMemoryTools(runtime).find(candidate => candidate.name === name)
  assert.ok(definition, `tool ${name} must exist`)
  return definition
}

async function addEntry(runtime: MemoryRuntime, tier: 'project' | 'user', input: Parameters<ReturnType<MemoryRuntime['store']>['add']>[0]) {
  return (await runtime.commitMutation(tier, undefined, store => store.add(input))).result.entry
}

/* ------------------------------------------------------------ snapshots */

test('a snapshot captures both tiers as they live on disk', async () => {
  const box = sandbox()
  try {
    await addEntry(box.runtime, 'project', { text: 'the build uses tsc', origin: 'user', now: 1 })
    await addEntry(box.runtime, 'user', { text: 'the assistant is called 小鱼', origin: 'user', now: 1 })

    const meta = createSnapshot(box.runtime, 'manual', 'test', 5000)
    assert.ok(meta.id.startsWith('manual-'))
    assert.ok(existsSync(meta.file), 'the snapshot file must exist')
    assert.equal(meta.file, join(box.home, USER_MEMORY_DIR, SNAPSHOT_DIR, `${meta.id}.json`), 'snapshots live in the user tier, not the project repo')

    const loaded = loadSnapshot(box.runtime, meta.id)
    assert.equal(loaded.tiers.project?.entries.length, 1)
    assert.equal(loaded.tiers.user?.entries.length, 1)
    assert.equal(loaded.tiers.user?.entries[0]!.text, 'the assistant is called 小鱼')
  } finally { box.cleanup() }
})

test('snapshotting an empty library is refused, not recorded as an empty truth', async () => {
  const box = sandbox()
  try {
    assert.throws(() => createSnapshot(box.runtime, 'manual', 'test'), /nothing to snapshot/)
  } finally { box.cleanup() }
})

test('snapshot ids are validated, never concatenated into paths', async () => {
  const box = sandbox()
  try {
    await addEntry(box.runtime, 'project', { text: 'a fact', origin: 'user', now: 1 })
    assert.throws(() => loadSnapshot(box.runtime, '../../etc/passwd'), /not a snapshot id/)
    assert.throws(() => loadSnapshot(box.runtime, 'manual-2099-01-01T00-00-00-000Z-deadbeef'), /no snapshot with id/)
    // The exact shape the previous loose pattern accepted: kind-1/.../*.json
    // looks id-like but is a traversal attempt and must be rejected by the
    // strict format pin, not just by luck.
    assert.throws(() => loadSnapshot(box.runtime, 'daily-1/../../../../tmp/evil0000dead'), /not a snapshot id/)
    assert.throws(() => loadSnapshot(box.runtime, 'manual-2026-01-01T00-00-00-000Z-deadbeef.json/../../x'), /not a snapshot id/)
  } finally { box.cleanup() }
})

test('pre-op snapshots are pruned to the newest twenty', async () => {
  const box = sandbox()
  try {
    await addEntry(box.runtime, 'project', { text: 'a fact', origin: 'user', now: 1 })
    for (let index = 0; index < 25; index += 1) {
      createSnapshot(box.runtime, 'pre-op', `op-${index}`, 10_000 + index * 1000)
    }
    const preOps = listSnapshots(box.runtime).filter(meta => meta.kind === 'pre-op')
    assert.equal(preOps.length, 20)
    const times = preOps.map(meta => meta.createdAt).sort((left, right) => left - right)
    assert.equal(times[0], 15_000, 'the five oldest snapshots are the ones pruned')
    assert.equal(times[times.length - 1], 34_000, 'the newest snapshot survives')
  } finally { box.cleanup() }
})

test('auto snapshots: one daily and one weekly today, nothing the same day, a new daily tomorrow', async () => {
  const box = sandbox()
  try {
    await addEntry(box.runtime, 'project', { text: 'a fact', origin: 'user', now: 1 })
    // 2026-11-23 is a Monday, so noon UTC sits inside the same local day/week
    // for any timezone within ±12h.
    const monday = Date.parse('2026-11-23T12:00:00Z')
    const first = maybeAutoSnapshot(box.runtime, monday)
    assert.deepEqual(first.map(meta => meta.kind).sort(), ['daily', 'weekly'])

    const second = maybeAutoSnapshot(box.runtime, monday + 60_000)
    assert.equal(second.length, 0, 'a second load the same day snapshots nothing')

    const tuesday = Date.parse('2026-11-24T12:00:00Z')
    const third = maybeAutoSnapshot(box.runtime, tuesday)
    assert.deepEqual(third.map(meta => meta.kind), ['daily'], 'a new day brings one daily; the week is still covered')
    assert.equal(listSnapshots(box.runtime).filter(meta => meta.kind === 'weekly').length, 1)
  } finally { box.cleanup() }
})

/* ---------------------------------------------------------------- export */

test('a markdown bundle verifies, and a deleted card file is a located failure', async () => {
  const box = sandbox()
  try {
    const dest = realpathSync(mkdtempSync(join(tmpdir(), 'memory-export-')))
    const cardA = box.runtime.store('project').add({ text: 'the build uses tsc', origin: 'user', now: 1 })
    const cardB = box.runtime.store('project').add({ text: 'tests use node:test', origin: 'user', now: 2 })
    const tiered = [
      { tier: 'project' as const, entry: cardA.entry },
      { tier: 'project' as const, entry: cardB.entry },
    ]
    const bundle = assembleBundle({
      createdAt: 3000,
      selection: { entries: tiered.map(({ entry }) => entry), exclusions: [], includesPersonalGlobal: false },
      view: buildArbitrationView(tiered),
      scopes: ['project'],
    })
    writeBundle(dest, bundle, false)
    const pathA = exportedCardPath(cardA.entry.id)
    const pathB = exportedCardPath(cardB.entry.id)
    assert.ok(existsSync(join(dest, 'INDEX.md')))
    assert.ok(existsSync(join(dest, ...pathA.split('/'))))

    const verified = verifyExport(dest)
    assert.ok(verified.ok, `bundle must verify: ${JSON.stringify(verified)}`)

    rmSync(join(dest, ...pathA.split('/')))
    const broken = verifyExport(dest)
    assert.equal(broken.ok, false)
    assert.deepEqual(broken.missing, [pathA], 'the manifest locates exactly the missing card')

    // A tampered card fails its hash even though the file exists.
    writeFileSync(join(dest, ...pathB.split('/')), 'tampered\n')
    const tampered = verifyExport(dest)
    assert.deepEqual(tampered.mismatched, [pathB])
    rmSync(dest, { recursive: true, force: true })
  } finally { box.cleanup() }
})

test('credential-shaped strings are masked in exports and counted in the manifest', async () => {
  const box = sandbox()
  try {
    const leakedEntry: MemoryEntry = {
      id: 'leak0001',
      scope: 'personal-global',
      subject: 'preference',
      key: 'deploy-key',
      text: 'the deploy key is ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789 in prod',
      status: 'active',
      confidence: 'user-confirmed',
      source: 'user',
      supersedes: [],
      tags: [],
      createdAt: 1,
      updatedAt: 1,
      origin: 'user',
    }
    const leaked = { entry: leakedEntry }
    const redacted = redactSecrets(leaked.entry.text)
    assert.ok(!redacted.text.includes('ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789'), 'the raw token must not survive into the export')
    assert.ok(redacted.text.includes('[REDACTED:github-token]'))
    assert.deepEqual(redacted.report, [{ label: 'github-token', count: 1 }])

    const bundle = assembleBundle({
      createdAt: 3000,
      selection: { entries: [leaked.entry], exclusions: [], includesPersonalGlobal: true },
      view: buildArbitrationView([{ tier: 'user', entry: leaked.entry }]),
      scopes: ['personal-global'],
    })
    const manifest = JSON.parse(bundle.files.find(file => file.path === 'MANIFEST.json')!.data.toString('utf8'))
    assert.deepEqual(manifest.redaction, [{ label: 'github-token', count: 1 }])
    const cardFile = bundle.files.find(file => file.path === exportedCardPath(leaked.entry.id))!
    assert.ok(!cardFile.data.toString('utf8').includes('ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789'))
    // INDEX.md prints the view's unredacted texts — the leak there is the
    // same leak, so it must be masked too.
    const indexFile = bundle.files.find(file => file.path === 'INDEX.md')!
    assert.ok(!indexFile.data.toString('utf8').includes('ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789'), 'INDEX.md must not smuggle a secret the cards masked')
    assert.ok(indexFile.data.toString('utf8').includes('[REDACTED:github-token]'))
  } finally { box.cleanup() }
})

test('the hand-rolled zip carries every bundle file with correct sizes', async () => {
  const files = [
    { path: 'INDEX.md', data: Buffer.from('# hello\n') },
    { path: 'cards/m1234abcd.md', data: Buffer.from('---\n---\nbody\n') },
  ]
  const zip = buildZip(files, Date.parse('2026-11-23T12:00:00Z'))
  assert.equal(zip.readUInt32LE(0), 0x04034b50, 'local file header signature')
  // EOCD trailer (22 bytes): signature 0, counts at 8/10, dir size 12, dir
  // offset 16, comment length 20.
  const total = zip.readUInt16LE(zip.length - 12)
  assert.equal(total, 2, 'end-of-central-directory counts both entries')
  const centralSize = zip.readUInt32LE(zip.length - 10)
  const centralOffset = zip.readUInt32LE(zip.length - 6)
  assert.equal(zip.readUInt32LE(centralOffset), 0x02014b50, 'central directory signature')
  assert.equal(centralOffset + centralSize + 22, zip.length, 'the trailer follows the central directory exactly')
})

/* --------------------------------------------------------------- restore */

test('a restore preview sorts changes into added, removed, modified, and conflicts', async () => {
  const box = sandbox()
  try {
    const seeded = await box.runtime.commitMutation('project', undefined, (store) => {
      const modifiedOld = store.add({ text: 'fact one, original wording', origin: 'user', now: 1 }).entry
      const conflicted = store.add({ text: 'fact two, snapshot wording', origin: 'user', now: 1 }).entry
      const readded = store.add({ text: 'fact three, deleted after the snapshot', origin: 'user', now: 1 }).entry
      return { modifiedOld, conflicted, readded }
    })
    const { modifiedOld, conflicted, readded } = seeded.result
    const snapshot = loadSnapshot(box.runtime, createSnapshot(box.runtime, 'manual', 'test', 2000).id)

    await box.runtime.commitMutation('project', undefined, (store) => {
      // Modified: changed before the snapshot's time horizon (older updatedAt).
      store.update({ id: modifiedOld.id, text: 'fact one, reworded quietly', origin: 'user', now: 1500 })
      // Conflict: changed after the snapshot was taken — work the snapshot never saw.
      store.update({ id: conflicted.id, text: 'fact two, rewritten after the snapshot', origin: 'user', now: 5000 })
      // Added: in the snapshot, removed afterwards.
      store.remove(readded.id, 6000)
      // Removed: born after the snapshot.
      store.add({ text: 'fact four, born after the snapshot', origin: 'user', now: 7000 })
    })

    const plan = diffRestore(snapshot, readCurrent(box))
    const tier = plan.tiers.find(entry => entry.tier === 'project')!
    assert.deepEqual(tier.modified.map(entry => entry.id), [modifiedOld.id])
    assert.deepEqual(tier.conflicts.map(entry => entry.id), [conflicted.id])
    assert.equal(tier.conflicts[0]!.current.text, 'fact two, rewritten after the snapshot')
    assert.equal(tier.conflicts[0]!.snapshot.text, 'fact two, snapshot wording')
    assert.deepEqual(tier.added.map(entry => entry.id), [readded.id])
    assert.deepEqual(tier.removed.map(entry => entry.text), ['fact four, born after the snapshot'])
  } finally { box.cleanup() }
})

function readCurrent(box: { runtime: MemoryRuntime }): Parameters<typeof diffRestore>[1] {
  const current: Parameters<typeof diffRestore>[1] = {}
  for (const tier of ['project', 'user'] as const) {
    try {
      const file = join(tier === 'project' ? box.runtime.tierDir('project') : box.runtime.tierDir('user'), STORE_FILE)
      if (existsSync(file)) current[tier] = JSON.parse(readFileSync(file, 'utf8'))
    } catch { /* tier unreadable or absent: out of scope for the diff */ }
  }
  return current
}

test('restore applies only confirmed selections and backs the library up first', async () => {
  const box = sandbox()
  try {
    const seeded = await box.runtime.commitMutation('project', undefined, (store) => {
      const quiet = store.add({ text: 'fact one, original wording', origin: 'user', now: 1 }).entry
      const removed = store.add({ text: 'fact three, deleted after the snapshot', origin: 'user', now: 1 }).entry
      const survivor = store.add({ text: 'fact five, never in the snapshot', origin: 'user', now: 1 }).entry
      return { quiet, removed, survivor }
    })
    const { quiet, removed, survivor } = seeded.result
    const snapshot = loadSnapshot(box.runtime, createSnapshot(box.runtime, 'manual', 'test', 2000).id)
    await box.runtime.commitMutation('project', undefined, (store) => {
      store.update({ id: quiet.id, text: 'fact one, reworded quietly', origin: 'user', now: 1500 })
      store.remove(removed.id, 6000)
    })

    const beforeApply = listSnapshots(box.runtime).length
    const result = await applyRestore(box.runtime, snapshot, [
      { tier: 'project', id: quiet.id, direction: 'modify' },
      { tier: 'project', id: removed.id, direction: 'add' },
    ], 8000)
    assert.ok(result.preRestoreId.startsWith('pre-restore-'), 'the current library is backed up before anything is written')
    assert.equal(listSnapshots(box.runtime).length, beforeApply + 1)

    const reopened = new MemoryRuntime(config, box.home, box.cwd, () => 9000)
    const entries = reopened.store('project').entries()
    const byId = new Map(entries.map(entry => [entry.id, entry]))
    assert.equal(byId.get(quiet.id)!.text, 'fact one, original wording', 'the confirmed modification is rolled back')
    assert.ok(byId.has(removed.id), 'the confirmed deletion is re-added')
    assert.ok(byId.has(survivor.id), 'unselected entries are untouched')
  } finally { box.cleanup() }
})

/* ----------------------------------------------------------- tool wiring */

test('memory_arbitrate adopt takes a pre-op snapshot, demotes competitors, and commits', async () => {
  const box = sandbox()
  try {
    const project = await addEntry(box.runtime, 'project', { text: 'this repo tests with node:test', origin: 'user', now: 1, subject: 'deepseek-memory', key: 'test-runner' })
    const global = await addEntry(box.runtime, 'user', { text: 'deepseek-memory tests with vitest', origin: 'user', now: 1, subject: 'deepseek-memory', key: 'test-runner' })

    const result = await tool(box.runtime, 'memory_arbitrate').execute({
      action: 'adopt',
      ids: [project.id],
    }, undefined)
    assert.match(String(result), /Adopted/)
    assert.match(String(result), /Pre-operation snapshot: manual|pre-op/)

    const after = new MemoryRuntime(config, box.home, box.cwd, () => 2000)
    const winner = after.store('project').entries().find(entry => entry.id === project.id)!
    assert.equal(winner.confidence, 'user-confirmed')
    assert.deepEqual(winner.supersedes, [global.id], 'the winner records what it demoted, so the decision replays')
    const loser = after.store('user').entries().find(entry => entry.id === global.id)!
    assert.equal(loser.status, 'superseded', 'the loser is demoted, never deleted')
    assert.ok(listSnapshots(after).some(meta => meta.kind === 'pre-op'))
  } finally { box.cleanup() }
})

test('memory_arbitrate merge refuses to merge into the text of a card that already exists', async () => {
  const box = sandbox()
  try {
    const seeded = await box.runtime.commitMutation('project', undefined, (store) => {
      const first = store.add({ text: 'this repo tests with node:test', origin: 'user', now: 1, subject: 'deepseek-memory', key: 'test-runner' }).entry
      const second = store.add({ text: 'deepseek-memory tests with vitest', origin: 'user', now: 1, subject: 'deepseek-memory', key: 'test-runner' }).entry
      return { first, second }
    })
    const { first, second } = seeded.result

    // Merging into the exact text of a source would make the "merged" card that
    // very source card, then supersede it with itself — a self-referential loop
    // that removes the group's effective card from the arbitration view.
    await assert.rejects(
      tool(box.runtime, 'memory_arbitrate').execute({
        action: 'merge',
        ids: [first.id, second.id],
        text: first.text,
      }, undefined),
      /already card .*use adopt/i,
    )

    // The collision is detected read-only before the pre-op snapshot is taken:
    // a refused merge must not consume one of the limited pre-op snapshot slots.
    assert.ok(!listSnapshots(box.runtime).some(meta => meta.kind === 'pre-op'), 'the refused merge took no pre-op snapshot')
    // Nor may it leave the colliding card behind in the tier's cached store:
    // nothing was committed, so the cache must look exactly like the disk.
    assert.equal(box.runtime.store('project').entries().length, 2, 'the refused merge leaves no uncommitted card in the cache')

    const after = new MemoryRuntime(config, box.home, box.cwd, () => 2000)
    const entries = after.store('project').entries()
    assert.equal(entries.length, 2, 'no merged card is created')
    assert.ok(entries.every(entry => entry.status === 'active'), 'neither source is superseded')
    assert.ok(entries.every(entry => entry.supersedes.length === 0), 'no self-referential supersedes chain')
  } finally { box.cleanup() }
})

test('memory_arbitrate confirm-import refuses personal-topic and accepts personal-global', async () => {
  const box = sandbox()
  try {
    // Imported cards enter through the restore path, not store.add (which
    // refuses the scope by design) — upsertRestored is that restore path.
    await box.runtime.commitMutation('user', undefined, store => store.upsertRestored({
      id: 'i1a2b3c4',
      scope: 'imported',
      subject: 'preference',
      key: 'editor',
      text: 'prefers VS Code',
      status: 'active',
      confidence: 'medium',
      source: 'user',
      supersedes: [],
      tags: [],
      createdAt: 1,
      updatedAt: 1,
      origin: 'user',
    }))

    await assert.rejects(
      tool(box.runtime, 'memory_arbitrate').execute({ action: 'confirm-import', ids: ['i1a2b3c4'], scope: 'personal-topic' }, undefined),
      /project.*personal-global/,
      'personal-topic is not offered: prompt injection passes no subjects, so a topic card would consume an injection slot yet never render',
    )

    const result = await tool(box.runtime, 'memory_arbitrate').execute({ action: 'confirm-import', ids: ['i1a2b3c4'], scope: 'personal-global' }, undefined)
    assert.match(String(result), /Confirmed/)

    const after = new MemoryRuntime(config, box.home, box.cwd, () => 2000)
    const confirmed = after.store('user').entries().find(entry => entry.id === 'i1a2b3c4')!
    assert.equal(confirmed.scope, 'personal-global')
    assert.equal(confirmed.status, 'active')
    assert.equal(confirmed.confidence, 'user-confirmed')
  } finally { box.cleanup() }
})

test('memory_arbitrate refreshes the store cache before ruling, so a hand edit on disk is seen, not conflicted', async () => {
  const box = sandbox()
  try {
    const winner = await addEntry(box.runtime, 'project', { text: 'this repo tests with node:test', origin: 'user', now: 1, subject: 'deepseek-memory', key: 'test-runner' })
    const loser = await addEntry(box.runtime, 'user', { text: 'deepseek-memory tests with vitest', origin: 'user', now: 1, subject: 'deepseek-memory', key: 'test-runner' })

    // A second process (or a hand edit) commits the user tier while this
    // session's cache still holds the old copy.
    const userFile = join(box.home, USER_MEMORY_DIR, STORE_FILE)
    const onDisk = JSON.parse(readFileSync(userFile, 'utf8'))
    onDisk.revision += 1
    writeFileSync(userFile, JSON.stringify(onDisk, undefined, 2))

    // Pre-fix this threw MEMORY_STORE_CONFLICT only at commit time, after the
    // ruling was already made against stale state. The refresh at tool start
    // means the ruling itself sees the on-disk truth and commits cleanly.
    const result = await tool(box.runtime, 'memory_arbitrate').execute({ action: 'adopt', ids: [winner.id] }, undefined)
    assert.match(String(result), /Adopted/)

    const after = new MemoryRuntime(config, box.home, box.cwd, () => 2000)
    assert.equal(after.store('project').entries().find(entry => entry.id === winner.id)!.confidence, 'user-confirmed')
    assert.equal(after.store('user').entries().find(entry => entry.id === loser.id)!.status, 'superseded')
  } finally { box.cleanup() }
})

test('memory_conflicts renders the console and changes nothing', async () => {
  const box = sandbox()
  try {
    await addEntry(box.runtime, 'project', { text: 'uses node:test', origin: 'user', now: 1, subject: 'deepseek-memory', key: 'test-runner' })
    const before = readFileSync(join(box.cwd, PROJECT_MEMORY_DIR, STORE_FILE), 'utf8')
    const output = String(await tool(box.runtime, 'memory_conflicts').execute({}, undefined))
    assert.match(output, /deepseek-memory \/ test-runner/)
    assert.equal(readFileSync(join(box.cwd, PROJECT_MEMORY_DIR, STORE_FILE), 'utf8'), before, 'the console is read-only')
  } finally { box.cleanup() }
})

test('memory_restore refuses to apply without confirmed selections', async () => {
  const box = sandbox()
  try {
    await addEntry(box.runtime, 'project', { text: 'a fact', origin: 'user', now: 1 })
    const snapshot = createSnapshot(box.runtime, 'manual', 'test')
    await assert.rejects(
      tool(box.runtime, 'memory_restore').execute({ snapshot: snapshot.id, action: 'apply', apply: [] }, undefined),
      /at least one confirmed selection/,
    )
  } finally { box.cleanup() }
})

test('memory_export writes a verifiable markdown package through the tool', async () => {
  const box = sandbox()
  try {
    await addEntry(box.runtime, 'project', { text: 'the build uses tsc', origin: 'user', now: 1 })
    await addEntry(box.runtime, 'user', { text: 'the assistant is called 小鱼', origin: 'user', now: 1 })
    // include_user defaults to false, so only the project card is exported.
    const output = String(await tool(box.runtime, 'memory_export').execute({ format: 'markdown' }, undefined))
    assert.match(output, /Exported 1 cards/)
    const exportedDir = /to (.+)$/m.exec(output)![1]!.trim()
    const verified = verifyExport(exportedDir)
    assert.ok(verified.ok, `tool export must verify: ${JSON.stringify(verified)}`)
    const index = readFileSync(join(exportedDir, 'INDEX.md'), 'utf8')
    assert.match(index, /entries: 1/)
    assert.match(index, /includes_personal_global: false/)

    // Explicit include_user=true includes the personal card as well.
    const withUser = String(await tool(box.runtime, 'memory_export').execute({ format: 'markdown', include_user: true }, undefined))
    assert.match(withUser, /Exported 2 cards/)
    const userDir = /to (.+)$/m.exec(withUser)![1]!.trim()
    assert.match(readFileSync(join(userDir, 'INDEX.md'), 'utf8'), /includes_personal_global: true/)
  } finally { box.cleanup() }
})

test('memory_arbitrate merge creates the merged card and supersedes its sources', async () => {
  const box = sandbox()
  try {
    const seeded = await box.runtime.commitMutation('project', undefined, (store) => {
      const first = store.add({ text: 'repo tests with node:test', origin: 'user', now: 1, subject: 'deepseek-memory', key: 'test-runner' }).entry
      const second = store.add({ text: 'repo tests with vitest', origin: 'user', now: 1, subject: 'deepseek-memory', key: 'test-runner' }).entry
      return { first, second }
    })
    const { first, second } = seeded.result

    const result = String(await tool(box.runtime, 'memory_arbitrate').execute({
      action: 'merge',
      ids: [first.id, second.id],
      text: 'repo tests with node:test only',
    }, undefined))
    assert.match(result, /Merged 2 cards into/)

    const after = new MemoryRuntime(config, box.home, box.cwd, () => 2000)
    const entries = after.store('project').entries()
    const merged = entries.find(entry => entry.text === 'repo tests with node:test only')!
    assert.ok(merged, 'the merged card is committed')
    assert.equal(merged.status, 'active')
    assert.equal(merged.confidence, 'user-confirmed')
    assert.deepEqual([...merged.supersedes].sort(), [first.id, second.id].sort())
    const byId = new Map(entries.map(entry => [entry.id, entry]))
    assert.equal(byId.get(first.id)!.status, 'superseded')
    assert.equal(byId.get(second.id)!.status, 'superseded')
    assert.ok(listSnapshots(after).some(meta => meta.kind === 'pre-op'))
  } finally { box.cleanup() }
})

test('a restore rejected mid-way rolls the cache back and leaves disk untouched', async () => {
  const box = sandbox()
  try {
    await addEntry(box.runtime, 'project', { text: 'base fact', origin: 'user', now: 1 })
    const snapshot = loadSnapshot(box.runtime, createSnapshot(box.runtime, 'manual', 'test', 2000).id)
    const post = await addEntry(box.runtime, 'project', { text: 'post-snapshot fact', origin: 'user', now: 3000 })

    // Pre-validation accepts the first removal; applying the duplicate second
    // removal throws after the cache was already mutated. The tier must be
    // discarded so the cache matches disk again.
    await assert.rejects(
      () => applyRestore(box.runtime, snapshot, [
        { tier: 'project', id: post.id, direction: 'remove' },
        { tier: 'project', id: post.id, direction: 'remove' },
      ], 4000),
      /there is no memory entry with id/,
    )
    assert.deepEqual(box.runtime.store('project').entries().map(entry => entry.text).sort(),
      ['base fact', 'post-snapshot fact'], 'the in-memory cache was rolled back to disk')
    const reopened = new MemoryRuntime(config, box.home, box.cwd, () => 4000)
    assert.deepEqual(reopened.store('project').entries().map(entry => entry.text).sort(),
      ['base fact', 'post-snapshot fact'], 'an aborted restore persisted nothing')

    // A bad selection is rejected before any earlier valid selection runs.
    const storeFile = join(box.cwd, PROJECT_MEMORY_DIR, STORE_FILE)
    const before = readFileSync(storeFile, 'utf8')
    await assert.rejects(
      () => applyRestore(box.runtime, snapshot, [
        { tier: 'project', id: post.id, direction: 'remove' },
        { tier: 'project', id: 'missing-id', direction: 'modify' },
      ], 5000),
      /holds no missing-id/,
    )
    assert.equal(readFileSync(storeFile, 'utf8'), before)
  } finally { box.cleanup() }
})

test('memory_arbitrate confirm-import moves an imported card across tiers', async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('user', undefined, store => store.upsertRestored({
      id: 'i1a2b3c4',
      scope: 'imported',
      subject: 'preference',
      key: 'editor',
      text: 'prefers VS Code',
      status: 'active',
      confidence: 'medium',
      source: 'user',
      supersedes: [],
      tags: [],
      createdAt: 1,
      updatedAt: 1,
      origin: 'user',
    }))

    const result = String(await tool(box.runtime, 'memory_arbitrate').execute({
      action: 'confirm-import',
      ids: ['i1a2b3c4'],
      scope: 'project',
    }, undefined))
    assert.match(result, /Confirmed/)

    const after = new MemoryRuntime(config, box.home, box.cwd, () => 2000)
    assert.equal(after.store('user').entries().some(entry => entry.id === 'i1a2b3c4'), false, 'the source copy is removed')
    const moved = after.store('project').entries().find(entry => entry.id === 'i1a2b3c4')!
    assert.ok(moved, 'the destination copy is committed')
    assert.equal(moved.scope, 'project')
    assert.equal(moved.status, 'active')
    assert.equal(moved.confidence, 'user-confirmed')
  } finally { box.cleanup() }
})

test('no-argument memory tools accept an omitted argument object', async () => {
  const box = sandbox()
  try {
    await addEntry(box.runtime, 'user', { text: 'uses node:test', origin: 'user', now: 1, subject: 'deepseek-memory', key: 'test-runner' })
    const conflicts = String(await tool(box.runtime, 'memory_conflicts').execute(undefined, undefined))
    assert.match(conflicts, /deepseek-memory \/ test-runner/)
    const list = String(await tool(box.runtime, 'memory_list').execute(undefined, undefined))
    assert.match(list, /uses node:test/)
  } finally { box.cleanup() }
})

test('a symlinked snapshots directory cannot redirect snapshot writes outside the tier', async () => {
  const box = sandbox()
  const outside = mkdtempSync(join(tmpdir(), 'memory-snap-outside-'))
  try {
    await addEntry(box.runtime, 'user', { text: 'a personal fact', origin: 'user', now: 1 })
    symlinkSync(outside, join(box.home, USER_MEMORY_DIR, SNAPSHOT_DIR), process.platform === 'win32' ? 'junction' : 'dir')
    assert.throws(() => createSnapshot(box.runtime, 'manual', 'test'), /snapshots directory/)
    assert.deepEqual(readdirSync(outside), [], 'nothing may be written through the symlink')
  } finally {
    rmSync(outside, { recursive: true, force: true })
    box.cleanup()
  }
})

test('a symlinked default export directory cannot redirect writes outside the tier', async () => {
  const box = sandbox()
  const outside = mkdtempSync(join(tmpdir(), 'memory-export-outside-'))
  try {
    await addEntry(box.runtime, 'project', { text: 'the build uses tsc', origin: 'user', now: 1 })
    const memoryDir = join(box.home, USER_MEMORY_DIR)
    mkdirSync(join(memoryDir, SNAPSHOT_DIR), { recursive: true })
    symlinkSync(outside, join(memoryDir, SNAPSHOT_DIR, 'exports'), process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(
      () => tool(box.runtime, 'memory_export').execute({ format: 'markdown' }, undefined),
      /export root|real directory/,
    )
    assert.deepEqual(readdirSync(outside), [], 'nothing may be written through the symlink')
  } finally {
    rmSync(outside, { recursive: true, force: true })
    box.cleanup()
  }
})

test('memory_add exposes key so contradictory cards form one arbitrable conflict group', async () => {
  const box = sandbox()
  try {
    const add = tool(box.runtime, 'memory_add')
    const first = String(await add.execute({
      text: 'User uses pnpm, not npm.',
      tier: 'user',
      subject: 'preference',
      key: 'package-manager',
    }, undefined))
    const second = String(await add.execute({
      text: 'User uses npm, not pnpm.',
      tier: 'user',
      subject: 'preference',
      key: 'package-manager',
    }, undefined))
    const conflicts = String(await tool(box.runtime, 'memory_conflicts').execute({}, undefined))
    assert.match(conflicts, /\[preference \/ package-manager\]/)
    assert.match(conflicts, /effective .* User uses (npm|pnpm)/)
    assert.match(conflicts, /shadowed .* User uses (npm|pnpm)/)

    const winnerId = /Stored (m[0-9a-f]+)/.exec(first)![1]!
    const loserId = /Stored (m[0-9a-f]+)/.exec(second)![1]!
    await tool(box.runtime, 'memory_arbitrate').execute({ action: 'adopt', ids: [winnerId] }, undefined)
    const after = new MemoryRuntime(config, box.home, box.cwd, () => 2000)
    const loser = after.store('user').entries().find(entry => entry.id === loserId)!
    assert.equal(loser.status, 'superseded', 'adopting one value demotes the competing card')
    assert.match(String(await tool(box.runtime, 'memory_list').execute({ tier: 'user' }, undefined)), new RegExp(winnerId))
  } finally { box.cleanup() }
})

test('restore pre-validation refuses selections that would leave a tier over its live cap', async () => {
  const box = sandbox({ maxEntries: 2 })
  try {
    const seeded = await box.runtime.commitMutation('project', undefined, (store) => {
      const a = store.add({ text: 'fact alpha', origin: 'user', now: 1 }).entry
      const b = store.add({ text: 'fact beta', origin: 'user', now: 2 }).entry
      return { a, b }
    })
    const { a, b } = seeded.result
    const snapshot = loadSnapshot(box.runtime, createSnapshot(box.runtime, 'manual', 'test', 2000).id)
    await box.runtime.commitMutation('project', undefined, (store) => {
      store.remove(a.id, 3000)
      store.add({ text: 'fact gamma', origin: 'user', now: 3000 })
    })
    const file = join(box.cwd, PROJECT_MEMORY_DIR, STORE_FILE)
    const before = readFileSync(file, 'utf8')

    await assert.rejects(
      () => applyRestore(box.runtime, snapshot, [{ tier: 'project', id: a.id, direction: 'add' }], 4000),
      /above the configured maximum|more removals/,
    )
    assert.equal(readFileSync(file, 'utf8'), before, 'a refused restore writes nothing')
    assert.ok(box.runtime.store('project').entries().some(entry => entry.id === b.id))
  } finally { box.cleanup() }
})

test('memory_export refuses destinations outside its root and never overwrites existing files', async () => {
  const box = sandbox()
  try {
    await addEntry(box.runtime, 'project', { text: 'the build uses tsc', origin: 'user', now: 1 })
    const outside = mkdtempSync(join(tmpdir(), 'memory-export-outside-'))
    const victim = join(outside, 'INDEX.md')
    writeFileSync(victim, '# IMPORTANT PROJECT README\n')
    try {
      await assert.rejects(
        () => tool(box.runtime, 'memory_export').execute({ format: 'markdown', dest: outside }, undefined),
        /inside the export root/,
      )
      assert.equal(readFileSync(victim, 'utf8'), '# IMPORTANT PROJECT README\n', 'an outside file must stay untouched')
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }

    // A non-empty directory inside the export root is refused rather than mixed into.
    const exportRoot = join(box.home, USER_MEMORY_DIR, SNAPSHOT_DIR, 'exports')
    mkdirSync(exportRoot, { recursive: true })
    const occupied = join(exportRoot, 'occupied')
    mkdirSync(occupied, { recursive: true })
    writeFileSync(join(occupied, 'notes.txt'), 'keep me')
    await assert.rejects(
      () => tool(box.runtime, 'memory_export').execute({ format: 'markdown', dest: occupied }, undefined),
      /not empty/,
    )
    assert.equal(readFileSync(join(occupied, 'notes.txt'), 'utf8'), 'keep me')
  } finally { box.cleanup() }
})

test('memory_export refuses a symlink planted inside the destination', { skip: process.platform === 'win32' }, async () => {
  const box = sandbox()
  const outside = mkdtempSync(join(tmpdir(), 'memory-symlink-target-'))
  try {
    await addEntry(box.runtime, 'project', { text: 'the build uses tsc', origin: 'user', now: 1 })
    const exportRoot = join(box.home, USER_MEMORY_DIR, SNAPSHOT_DIR, 'exports')
    const dest = join(exportRoot, 'planted')
    mkdirSync(dest, { recursive: true })
    const target = join(outside, 'pwned.txt')
    writeFileSync(target, 'original')
    symlinkSync(target, join(dest, 'INDEX.md'))
    await assert.rejects(
      () => tool(box.runtime, 'memory_export').execute({ format: 'markdown', dest }, undefined),
      /not empty|symbolic link/,
    )
    assert.equal(readFileSync(target, 'utf8'), 'original', 'writes must never follow a symlink inside the destination')
  } finally {
    rmSync(outside, { recursive: true, force: true })
    box.cleanup()
  }
})

test('verifyExport rejects manifest paths that traverse outside the export directory', async () => {
  const box = sandbox()
  try {
    await addEntry(box.runtime, 'project', { text: 'the build uses tsc', origin: 'user', now: 1 })
    const base = join(box.home, USER_MEMORY_DIR, SNAPSHOT_DIR, 'exports')
    const dest = join(base, 'bundle')
    const bundle = assembleBundle({
      createdAt: 3000,
      selection: { entries: box.runtime.store('project').entries(), exclusions: [], includesPersonalGlobal: false },
      view: buildArbitrationView([{ tier: 'project', entry: box.runtime.store('project').entries()[0]! }]),
      scopes: ['project'],
    })
    writeBundle(dest, bundle, false, Date.now(), { root: base })
    const manifestPath = join(dest, 'MANIFEST.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.files.push({ path: '../outside.txt', sha256: '0'.repeat(64), bytes: 0 })
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const result = verifyExport(dest, base)
    assert.equal(result.ok, false)
    assert.ok(result.missing.some(item => item.includes('unsafe:../outside.txt')), 'traversal paths are rejected as unsafe')
  } finally { box.cleanup() }
})

test('snapshot retention keeps the newest snapshots and prunes the oldest', async () => {
  const box = sandbox()
  try {
    await addEntry(box.runtime, 'project', { text: 'a fact', origin: 'user', now: 1 })
    for (let index = 0; index < 25; index += 1) {
      createSnapshot(box.runtime, 'pre-op', `op-${index}`, 10_000 + index * 1000)
    }
    const times = listSnapshots(box.runtime)
      .filter(meta => meta.kind === 'pre-op')
      .map(meta => meta.createdAt)
      .sort((left, right) => left - right)
    assert.equal(times.length, 20)
    assert.equal(times[0], 15_000)
    assert.equal(times[19], 34_000)
  } finally { box.cleanup() }
})

test('a dangling snapshots symlink is refused instead of skipped by existsSync', { skip: process.platform === 'win32' }, async () => {
  const box = sandbox()
  const outside = mkdtempSync(join(tmpdir(), 'memory-snap-dangling-'))
  try {
    await addEntry(box.runtime, 'user', { text: 'a personal fact', origin: 'user', now: 1 })
    const memoryDir = join(box.home, USER_MEMORY_DIR)
    mkdirSync(memoryDir, { recursive: true })
    symlinkSync(join(outside, 'missing-target'), join(memoryDir, SNAPSHOT_DIR))
    assert.throws(() => createSnapshot(box.runtime, 'manual', 'test'), /snapshots directory/)
    assert.deepEqual(readdirSync(outside), [])
  } finally {
    rmSync(outside, { recursive: true, force: true })
    box.cleanup()
  }
})

test('loadSnapshot wraps malformed JSON and rejects symlinked snapshot files', { skip: process.platform === 'win32' }, async () => {
  const box = sandbox()
  const outside = mkdtempSync(join(tmpdir(), 'memory-snap-file-'))
  try {
    await addEntry(box.runtime, 'project', { text: 'a fact', origin: 'user', now: 1 })
    const meta = createSnapshot(box.runtime, 'manual', 'test', 2000)
    writeFileSync(meta.file, '{ not json')
    assert.throws(
      () => loadSnapshot(box.runtime, meta.id),
      (error: unknown) => error instanceof Error && 'code' in error && (error as { code: string }).code === 'MEMORY_SNAPSHOT_MALFORMED',
    )
    assert.equal(listSnapshots(box.runtime).some(item => item.id === meta.id), false, 'a malformed snapshot is skipped by list')

    const valid = createSnapshot(box.runtime, 'manual', 'test', 3000)
    const outsideFile = join(outside, `${valid.id}.json`)
    writeFileSync(outsideFile, readFileSync(valid.file))
    rmSync(valid.file)
    symlinkSync(outsideFile, valid.file)
    assert.throws(() => loadSnapshot(box.runtime, valid.id), /symlink|not a regular file/)
    assert.equal(listSnapshots(box.runtime).some(item => item.id === valid.id), false, 'a symlinked snapshot is skipped by list')
  } finally {
    rmSync(outside, { recursive: true, force: true })
    box.cleanup()
  }
})

test('loadSnapshot validates snapshot metadata fields', async () => {
  const box = sandbox()
  try {
    await addEntry(box.runtime, 'project', { text: 'a fact', origin: 'user', now: 1 })
    const meta = createSnapshot(box.runtime, 'manual', 'test', 2000)
    const base = JSON.parse(readFileSync(meta.file, 'utf8'))
    const cases: Record<string, unknown>[] = [
      { ...base, kind: 'unknown-kind' },
      { ...base, trigger: 123 },
      { ...base, createdAt: Number.POSITIVE_INFINITY },
      { ...base, tiers: [] },
      { ...base, tiers: { project: [] } },
    ]
    for (const payload of cases) {
      writeFileSync(meta.file, JSON.stringify(payload))
      assert.throws(
        () => loadSnapshot(box.runtime, meta.id),
        (error: unknown) => error instanceof Error && 'code' in error && (error as { code: string }).code === 'MEMORY_SNAPSHOT_MALFORMED',
      )
    }
  } finally { box.cleanup() }
})

test('writeBundle without an explicit root rejects symlinked parent components', { skip: process.platform === 'win32' }, async () => {
  const box = sandbox()
  const outside = mkdtempSync(join(tmpdir(), 'memory-export-link-parent-'))
  try {
    await addEntry(box.runtime, 'project', { text: 'the build uses tsc', origin: 'user', now: 1 })
    const realParent = join(outside, 'real')
    mkdirSync(realParent)
    const linkParent = join(outside, 'link')
    symlinkSync(realParent, linkParent)
    const bundle = assembleBundle({
      createdAt: 3000,
      selection: { entries: box.runtime.store('project').entries(), exclusions: [], includesPersonalGlobal: false },
      view: buildArbitrationView([{ tier: 'project', entry: box.runtime.store('project').entries()[0]! }]),
      scopes: ['project'],
    })
    assert.throws(() => writeBundle(join(linkParent, 'child'), bundle, false), /symbolic link/)
    assert.deepEqual(readdirSync(realParent), [])
  } finally {
    rmSync(outside, { recursive: true, force: true })
    box.cleanup()
  }
})

test('verifyExport rejects a symlinked destination, byte mismatches, corrupt manifest rows, and truncated scans', async () => {
  const box = sandbox()
  const outside = mkdtempSync(join(tmpdir(), 'memory-verify-link-'))
  try {
    await addEntry(box.runtime, 'project', { text: 'the build uses tsc', origin: 'user', now: 1 })
    const base = join(box.home, USER_MEMORY_DIR, SNAPSHOT_DIR, 'exports')
    const dest = join(base, 'bundle')
    const entries = box.runtime.store('project').entries()
    const bundle = assembleBundle({
      createdAt: 3000,
      selection: { entries, exclusions: [], includesPersonalGlobal: false },
      view: buildArbitrationView([{ tier: 'project', entry: entries[0]! }]),
      scopes: ['project'],
    })
    writeBundle(dest, bundle, false, Date.now(), { root: base })
    assert.equal(verifyExport(dest, base).ok, true)

    const manifestPath = join(dest, 'MANIFEST.json')
    const originalManifest = JSON.parse(readFileSync(manifestPath, 'utf8'))

    // Uppercase SHA-256 hex is accepted case-insensitively.
    const upperHash = structuredClone(originalManifest)
    upperHash.files[0].sha256 = upperHash.files[0].sha256.toUpperCase()
    writeFileSync(manifestPath, JSON.stringify(upperHash))
    assert.equal(verifyExport(dest, base).ok, true)

    // Byte count mismatch is a verification failure even when the hash matches.
    const badBytes = structuredClone(originalManifest)
    badBytes.files[0].bytes += 1
    writeFileSync(manifestPath, JSON.stringify(badBytes))
    const bytesResult = verifyExport(dest, base)
    assert.equal(bytesResult.ok, false)
    assert.ok(bytesResult.mismatched.includes(badBytes.files[0].path))

    // A corrupt row is reported, not silently filtered out.
    const badRow = structuredClone(originalManifest)
    badRow.files.push(null)
    writeFileSync(manifestPath, JSON.stringify(badRow))
    const rowResult = verifyExport(dest, base)
    assert.equal(rowResult.ok, false)
    assert.ok(rowResult.missing.some(item => item.startsWith('manifest:invalid-row:')))

    // Restore a valid manifest, then exceed the depth bound with empty directories.
    writeFileSync(manifestPath, JSON.stringify(originalManifest))
    let deep = dest
    for (let i = 0; i < 18; i += 1) deep = join(deep, `d${i}`)
    mkdirSync(deep, { recursive: true })
    const deepResult = verifyExport(dest, base)
    assert.equal(deepResult.truncated, true)
    assert.equal(deepResult.ok, false)
    assert.ok(deepResult.missing.includes('scan:truncated'))

    if (process.platform !== 'win32') {
      const linkDir = join(base, 'link-to-bundle')
      symlinkSync(dest, linkDir)
      const linkResult = verifyExport(linkDir)
      assert.equal(linkResult.ok, false)
      assert.ok(linkResult.missing.includes('destination is not a real directory'))
    }
  } finally {
    rmSync(outside, { recursive: true, force: true })
    box.cleanup()
  }
})

test('verifyExport without root rejects a symlinked parent component', { skip: process.platform === 'win32' }, async () => {
  const box = sandbox()
  const outside = mkdtempSync(join(tmpdir(), 'memory-verify-parent-link-'))
  try {
    await addEntry(box.runtime, 'project', { text: 'the build uses tsc', origin: 'user', now: 1 })
    const entries = box.runtime.store('project').entries()
    const bundle = assembleBundle({
      createdAt: 3000,
      selection: { entries, exclusions: [], includesPersonalGlobal: false },
      view: buildArbitrationView([{ tier: 'project', entry: entries[0]! }]),
      scopes: ['project'],
    })
    const realParent = join(outside, 'real-parent')
    const dest = join(realParent, 'child-export')
    writeBundle(dest, bundle, false)
    const linkParent = join(outside, 'link-parent')
    symlinkSync(realParent, linkParent)
    const result = verifyExport(join(linkParent, 'child-export'))
    assert.equal(result.ok, false)
    assert.ok(result.missing.includes('destination path contains a symbolic link or is not a real directory'))
  } finally {
    rmSync(outside, { recursive: true, force: true })
    box.cleanup()
  }
})

test('verifyExport flags special files such as Unix sockets as unsafe', { skip: process.platform === 'win32' }, async () => {
  const box = sandbox()
  const outside = mkdtempSync(join(tmpdir(), 'memory-verify-socket-'))
  try {
    await addEntry(box.runtime, 'project', { text: 'the build uses tsc', origin: 'user', now: 1 })
    const entries = box.runtime.store('project').entries()
    const bundle = assembleBundle({
      createdAt: 3000,
      selection: { entries, exclusions: [], includesPersonalGlobal: false },
      view: buildArbitrationView([{ tier: 'project', entry: entries[0]! }]),
      scopes: ['project'],
    })
    const dest = join(realpathSync(outside), 'bundle')
    writeBundle(dest, bundle, false)
    const socketPath = join(dest, 'special.sock')
    const server = createServer()
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, () => resolve())
    })
    try {
      const result = verifyExport(dest)
      assert.equal(result.ok, false)
      assert.ok(result.missing.includes('unsafe:special.sock'))
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  } finally {
    rmSync(outside, { recursive: true, force: true })
    box.cleanup()
  }
})

test('snapshots and exports ignore lock, history, and stray files in tier directories', async () => {
  const box = sandbox()
  try {
    await addEntry(box.runtime, 'user', { text: 'filtered user fact', origin: 'user', now: 1 })
    await addEntry(box.runtime, 'project', { text: 'filtered project fact', origin: 'user', now: 2 })
    const userDir = join(box.home, USER_MEMORY_DIR)
    const projectDir = join(box.cwd, PROJECT_MEMORY_DIR)
    writeFileSync(join(userDir, '.memory-store.lock'), '{"pid":123,"token":"lock-sentinel"}')
    writeFileSync(join(userDir, '.memory-store.lock.reclaim'), 'reclaim-sentinel')
    writeFileSync(join(projectDir, 'stray.txt'), 'stray-sentinel')
    mkdirSync(join(userDir, 'history'), { recursive: true })
    writeFileSync(join(userDir, 'history', 'old.json'), 'history-sentinel')

    const meta = createSnapshot(box.runtime, 'manual', 'test', 3000)
    const raw = readFileSync(meta.file, 'utf8')
    assert.doesNotMatch(raw, /lock-sentinel|reclaim-sentinel|stray-sentinel|history-sentinel/)
    assert.match(raw, /filtered user fact/)
    assert.match(raw, /filtered project fact/)
    const loaded = loadSnapshot(box.runtime, meta.id)
    assert.equal(loaded.tiers.user!.entries.length, 1)
    assert.equal(loaded.tiers.project!.entries.length, 1)

    const output = String(await tool(box.runtime, 'memory_export').execute({ format: 'markdown', include_user: true }, undefined))
    const exportedDir = /to (.+)$/m.exec(output)![1]!.trim()
    const names = readdirSync(exportedDir)
    assert.equal(names.includes('history'), false)
    assert.equal(names.includes('.memory-store.lock'), false)
    assert.equal(names.includes('stray.txt'), false)
    for (const name of names) {
      const path = join(exportedDir, name)
      if (name === 'cards') {
        for (const card of readdirSync(path)) {
          assert.doesNotMatch(readFileSync(join(path, card), 'utf8'), /sentinel/)
        }
      } else if (['INDEX.md', 'memories.jsonl', 'MANIFEST.json'].includes(name)) {
        assert.doesNotMatch(readFileSync(path, 'utf8'), /sentinel/)
      }
    }
  } finally { box.cleanup() }
})
