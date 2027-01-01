/**
 * Durability tests for the two-tier runtime.
 *
 * Memory that can be corrupted is worse than no memory, so the properties under
 * test here are the ones that make the store trustworthy: the file survives a
 * round trip, a rewrite keeps the old revision recoverable, and the two tiers
 * never bleed into each other.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LOCK_FILE, MAX_HISTORY_FILES, MemoryRuntime, PROJECT_MEMORY_DIR, STORE_FILE, USER_MEMORY_DIR } from '../src/runtime.ts'
import { createMemoryTools } from '../src/tools.ts'
import { STORE_FORMAT } from '../src/store.ts'
import type { MemoryConfig } from '../src/config.ts'
import { configFixture } from './fixtures.ts'

const config = configFixture()

function sandbox(overrides: Partial<MemoryConfig> = {}): { root: string; home: string; cwd: string; runtime: MemoryRuntime; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'memory-test-'))
  const home = join(root, 'home')
  const cwd = join(root, 'project')
  // The tier directories are created by the runtime on the first commit, so a
  // test can assert that merely reading never creates them.
  const runtime = new MemoryRuntime({ ...config, ...overrides }, home, cwd, () => 1000)
  return {
    root,
    home,
    cwd,
    runtime,
    cleanup: () => { rmSync(root, { recursive: true, force: true }) },
  }
}

test('a fresh runtime starts empty with both tiers enabled, project first', async () => {
  const box = sandbox()
  try {
    assert.deepEqual(box.runtime.enabledTiers(), ['project', 'user'])
    assert.equal(box.runtime.store('project').size, 0)
    assert.equal(box.runtime.store('user').size, 0)
    assert.equal(existsSync(join(box.cwd, PROJECT_MEMORY_DIR)), false, 'reading must not create directories')
  } finally { box.cleanup() }
})

test('a commit writes the store and a second runtime reads it back', async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'the build uses tsdown', origin: 'user', now: 1 }))

    const file = join(box.cwd, PROJECT_MEMORY_DIR, STORE_FILE)
    assert.ok(existsSync(file), 'the store file must exist after a commit')
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(parsed.format, STORE_FORMAT)
    assert.equal(parsed.tier, 'project')
    assert.equal(parsed.entries.length, 1)
    assert.equal(parsed.entries[0].text, 'the build uses tsdown')

    const reopened = new MemoryRuntime(config, box.home, box.cwd, () => 2000)
    assert.equal(reopened.store('project').size, 1, 'a new runtime must observe the committed entry')
  } finally { box.cleanup() }
})

test('a commit keeps the previous revision recoverable', async () => {
  const box = sandbox()
  try {
    const file = join(box.cwd, PROJECT_MEMORY_DIR, STORE_FILE)
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'first revision of the fact', origin: 'user', now: 1 }))
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'second revision of the fact', origin: 'user', now: 2 }))

    const historyDir = join(box.cwd, PROJECT_MEMORY_DIR, 'history')
    const backups = readdirSync(historyDir)
    assert.ok(backups.length >= 1, 'the previous revision must be kept')
    const previous = JSON.parse(readFileSync(join(historyDir, backups[0]!), 'utf8'))
    assert.equal(previous.entries.length, 1)
    assert.equal(previous.entries[0].text, 'first revision of the fact')
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).entries.length, 2)
  } finally { box.cleanup() }
})

test('committed memory files and directories are private to the current user', { skip: process.platform === 'win32' }, async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'first private revision', origin: 'user', now: 1 }))
    const result = await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'second private revision', origin: 'user', now: 2 }))

    const tierDir = join(box.cwd, PROJECT_MEMORY_DIR)
    const historyDir = join(tierDir, 'history')
    const mode = (path: string) => statSync(path).mode & 0o777
    assert.equal(mode(tierDir), 0o700, 'the tier directory must not be accessible to other users')
    assert.equal(mode(join(tierDir, STORE_FILE)), 0o600, 'the memory store must be owner-only')
    assert.equal(mode(historyDir), 0o700, 'the history directory must not be accessible to other users')
    assert.ok(result?.historyPath, 'the second commit must produce a history backup')
    assert.equal(mode(result.historyPath), 0o600, 'history backups must be owner-only')
  } finally { box.cleanup() }
})

test('history can be turned off without breaking the commit', async () => {
  const box = sandbox({ keepHistory: false })
  try {
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'a fact with no history kept', origin: 'user', now: 1 }))
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'another fact with no history', origin: 'user', now: 2 }))
    assert.equal(existsSync(join(box.cwd, PROJECT_MEMORY_DIR, 'history')), false)
    assert.equal(JSON.parse(readFileSync(join(box.cwd, PROJECT_MEMORY_DIR, STORE_FILE), 'utf8')).entries.length, 2)
  } finally { box.cleanup() }
})

test('a history symlink cannot redirect backups or pruning outside the tier', async () => {
  const box = sandbox()
  try {
    const outside = join(box.root, 'outside-history')
    mkdirSync(outside, { recursive: true })
    for (let i = 0; i < MAX_HISTORY_FILES + 1; i += 1) {
      writeFileSync(join(outside, `foreign-${String(i).padStart(2, '0')}.json`), '{}')
    }

    const tierDir = join(box.cwd, PROJECT_MEMORY_DIR)
    mkdirSync(tierDir, { recursive: true })
    symlinkSync(outside, join(tierDir, 'history'), process.platform === 'win32' ? 'junction' : 'dir')

    // The first commit creates the store without a previous revision to back up;
    // the second reaches the history path and must refuse the symlink.
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'first revision', origin: 'user', now: 1 }))
    const result = await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'second revision', origin: 'user', now: 2 }))

    assert.equal(result.historyPath, undefined, 'no backup may be written through the symlink')
    assert.equal(readdirSync(outside).length, MAX_HISTORY_FILES + 1, 'foreign JSON files must not be pruned')
    assert.equal(JSON.parse(readFileSync(join(tierDir, STORE_FILE), 'utf8')).entries.length, 2, 'the main store must still commit')
  } finally { box.cleanup() }
})

test('the two tiers write to different files and never share entries', async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'a project convention worth keeping', origin: 'user', now: 1 }))
    await box.runtime.commitMutation('user', undefined, store => store.add({ text: 'a personal preference worth keeping', origin: 'user', now: 1 }))

    assert.ok(existsSync(join(box.cwd, PROJECT_MEMORY_DIR, STORE_FILE)))
    assert.ok(existsSync(join(box.home, USER_MEMORY_DIR, STORE_FILE)))

    const projectFile = JSON.parse(readFileSync(join(box.cwd, PROJECT_MEMORY_DIR, STORE_FILE), 'utf8'))
    const userFile = JSON.parse(readFileSync(join(box.home, USER_MEMORY_DIR, STORE_FILE), 'utf8'))
    assert.equal(projectFile.tier, 'project')
    assert.equal(userFile.tier, 'user')
    assert.equal(projectFile.entries[0].text, 'a project convention worth keeping')
    assert.equal(userFile.entries[0].text, 'a personal preference worth keeping')
  } finally { box.cleanup() }
})

test('a tier can be disabled by configuration', async () => {
  const box = sandbox({ user: false })
  try {
    assert.deepEqual(box.runtime.enabledTiers(), ['project'])
    const both = sandbox({ user: false, project: false })
    try {
      assert.deepEqual(both.runtime.enabledTiers(), [])
      assert.deepEqual(both.runtime.stores(), [])
      assert.deepEqual(both.runtime.describe(), [])
    } finally { both.cleanup() }
  } finally { box.cleanup() }
})

test('store reads observe an externally edited file without an explicit refresh', async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'a fact from the plugin', origin: 'user', now: 1 }))
    const file = join(box.cwd, PROJECT_MEMORY_DIR, STORE_FILE)

    // A user hand-edits the file, which is the whole point of keeping it plain.
    const edited = JSON.parse(readFileSync(file, 'utf8'))
    edited.entries.push({ id: 'manual', text: 'a fact added by hand', tags: [], createdAt: 5, updatedAt: 5, origin: 'user' })
    writeFileSync(file, JSON.stringify(edited))

    assert.equal(box.runtime.store('project').size, 2, 'the next read must observe the hand edit via the disk fingerprint')
    box.runtime.refresh()
    assert.equal(box.runtime.store('project').size, 2, 'refresh remains valid after the automatic reload')
  } finally { box.cleanup() }
})

test('an unparseable store reports a typed error instead of crashing', async () => {
  const box = sandbox()
  try {
    const dir = join(box.cwd, PROJECT_MEMORY_DIR)
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'seed the directory', origin: 'user', now: 1 }))
    writeFileSync(join(dir, STORE_FILE), '{ not json')
    box.runtime.refresh()

    assert.throws(
      () => box.runtime.store('project'),
      (error: unknown) => error instanceof Error && 'code' in error && (error as { code: string }).code === 'MEMORY_STORE_UNREADABLE',
    )
    // And the failure is contained: describe() reports it without throwing.
    const described = box.runtime.describe()
    assert.equal(described.find(row => row.tier === 'project')?.readable, false)
  } finally { box.cleanup() }
})

test('a project directory that changes under the runtime is re-resolved, not cached', async () => {
  // The project directory arrives from the session's own record, which is not
  // known when the plugin is applied — and a host can move to another project
  // without restarting the plugin. If the runtime kept the first location, project
  // memory would be read from and written to the wrong tree: invisible where it is
  // wanted, misleading where it is found.
  const root = mkdtempSync(join(tmpdir(), 'memory-test-'))
  const home = join(root, 'home')
  const first = join(root, 'project-one')
  const second = join(root, 'project-two')
  let current: string = first
  // A fresh config instance, not the module-level shared one: this test drives the
  // runtime through a mutable directory, and it must not be able to observe (or
  // leave) state from a sibling test.
  const runtime = new MemoryRuntime(configFixture(), home, () => current, () => 1000)
  const projectRow = () => runtime.describe().find(row => row.tier === 'project')
  try {
    assert.equal(
      projectRow()?.file,
      join(first, PROJECT_MEMORY_DIR, STORE_FILE),
      'the project tier starts under the first project',
    )

    await runtime.commitMutation('project', undefined, store => store.add({ text: 'belongs to project one', origin: 'user', now: 1 }))

    // The host moves to another project.
    current = second
    assert.equal(
      projectRow()?.file,
      join(second, PROJECT_MEMORY_DIR, STORE_FILE),
      'the location must follow the project',
    )
    assert.equal(projectRow()?.entries, 0, "the other project must not inherit this one's memory")

    // Going back sees the first project's memory again, from its own file.
    current = first
    assert.equal(
      projectRow()?.entries,
      1,
      "the first project's memory must be reloaded from disk, not left behind in a stale cache",
    )
    assert.equal(projectRow()?.revision, 1)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('memory_status re-reads from disk, so it can explain a store that changed underneath it', async () => {
  // This tool exists to answer "why does memory look wrong", and every interesting
  // answer to that — a hand-edited file, a corrupted one, a fact the user deleted
  // themselves — lives on disk. The runtime caches stores for prompt assembly, so
  // without an explicit refresh the tool could only ever report the state as of the
  // last write, i.e. the one state that is never in doubt. This test is the guard
  // on that refresh.
  const box = sandbox()
  try {
    const tool = createMemoryTools(box.runtime).find(candidate => candidate.name === 'memory_status')
    assert.ok(tool !== undefined, 'memory_status must be registered')

    // Seed through the plugin so the file and the cache agree.
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'a fact from the plugin', origin: 'user', now: 1 }))
    assert.match(String(await tool.execute({}, {})), /project: 1 entries/)

    // Now the file changes without the plugin's knowledge.
    const file = join(box.cwd, PROJECT_MEMORY_DIR, STORE_FILE)
    const edited = JSON.parse(readFileSync(file, 'utf8'))
    edited.entries.push({ id: 'manual', text: 'a fact added by hand', tags: [], createdAt: 5, updatedAt: 5, origin: 'user' })
    writeFileSync(file, JSON.stringify(edited))

    assert.equal(box.runtime.store('project').size, 2, 'a hand edit invalidates the cached read on the next access')
    assert.match(
      String(await tool.execute({}, {})),
      /project: 2 entries/,
      'memory_status must observe the hand edit rather than report a cached view',
    )

    // And a file it cannot parse is reported, not thrown.
    writeFileSync(file, '{ not json')
    assert.match(String(await tool.execute({}, {})), /UNREADABLE/)
  } finally { box.cleanup() }
})

test('a failed mutation leaves the cached store and disk unchanged', async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'the original fact', origin: 'user', now: 1 }))
    const file = join(box.cwd, PROJECT_MEMORY_DIR, STORE_FILE)
    const before = readFileSync(file, 'utf8')

    await assert.rejects(
      () => box.runtime.commitMutation('project', undefined, (store) => {
        store.add({ text: 'the rejected fact', origin: 'user', now: 2 })
        throw new Error('rejected for test')
      }),
      /rejected for test/,
    )
    assert.equal(readFileSync(file, 'utf8'), before, 'the refused mutation must not reach disk')
    assert.equal(box.runtime.store('project').size, 1, 'the cache must still hold the committed state')
  } finally { box.cleanup() }
})

test('a commit refuses to overwrite entries committed by another process', async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'fact from this session', origin: 'user', now: 1 }))
    const file = join(box.cwd, PROJECT_MEMORY_DIR, STORE_FILE)

    // Another process loads the file, adds its own entry, and commits, bumping
    // the revision. This session's cached store still shows the older revision.
    const foreign = JSON.parse(readFileSync(file, 'utf8'))
    foreign.revision += 1
    foreign.updatedAt = 2000
    foreign.entries.push({ id: 'foreign', text: 'fact from another process', tags: [], createdAt: 2000, updatedAt: 2000, origin: 'user' })
    writeFileSync(file, JSON.stringify(foreign))

    await assert.rejects(
      () => box.runtime.commitMutation('project', undefined, store => store.add({ text: 'a later local fact', origin: 'user', now: 2 })),
      (error: unknown) => error instanceof Error && 'code' in error && (error as { code: string }).code === 'MEMORY_STORE_CONFLICT',
    )

    // The other writer's entry survives, the refused local write is absent, and
    // the dropped cache means the next read sees the on-disk truth.
    const onDisk = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(onDisk.entries.length, 2, 'the disk keeps both the original and the foreign entry')
    assert.ok(onDisk.entries.some((entry: { id: string }) => entry.id === 'foreign'), 'the foreign entry must survive')
    assert.ok(!onDisk.entries.some((entry: { text: string }) => entry.text === 'a later local fact'),
      'the refused write must not have landed')
    assert.equal(box.runtime.store('project').size, 2)
  } finally { box.cleanup() }
})

test('sequential mutations in one process never trip the conflict guard', async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'first', origin: 'user', now: 1 }))
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'second', origin: 'user', now: 2 }))

    const reopened = new MemoryRuntime(config, box.home, box.cwd, () => 1000)
    assert.equal(reopened.store('project').size, 2)
  } finally { box.cleanup() }
})

test('history is pruned to a bounded count and size', async () => {
  // More commits than the fixture's default tier cap, so the tier ceiling is
  // raised for this test and the history ceiling stays the thing under test.
  // A mutable clock gives every backup its own timestamped name.
  const box = sandbox({ maxEntries: 50 })
  try {
    let clock = 1_000
    const runtime = new MemoryRuntime({ ...config, maxEntries: 50 }, box.home, box.cwd, () => clock)
    const first = await runtime.commitMutation('project', undefined, store => store.add({ text: 'the rotating fact', origin: 'user', now: clock }))
    const id = first.result.entry.id
    for (let i = 0; i < 25; i += 1) {
      clock += 1_000
      await runtime.commitMutation('project', undefined, store => store.update({ id, text: `the rotating fact v${i}`, origin: 'user', now: clock }))
    }
    const historyDir = join(box.cwd, PROJECT_MEMORY_DIR, 'history')
    assert.ok(exaddirSafe(historyDir).length <= MAX_HISTORY_FILES, 'history must be pruned to the file cap')
    assert.ok(!existsSync(join(box.cwd, PROJECT_MEMORY_DIR, LOCK_FILE)), 'the lock file is released after a commit')
  } finally { box.cleanup() }
})

test('a stale lock left by a crashed process is reclaimed, a live one is not', async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'fact before the crash', origin: 'user', now: 1 }))

    // A lock whose mtime is far in the past belongs to a dead writer.
    const staleLock = join(box.cwd, PROJECT_MEMORY_DIR, LOCK_FILE)
    writeFileSync(staleLock, '999999\n')
    const past = new Date(Date.now() - 60_000)
    utimesSync(staleLock, past, past)
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'fact after the crash', origin: 'user', now: 2 }))
    assert.equal(JSON.parse(readFileSync(join(box.cwd, PROJECT_MEMORY_DIR, STORE_FILE), 'utf8')).entries.length, 2)

    // A live owner's lock blocks the commit until the wait budget runs out.
    writeFileSync(staleLock, JSON.stringify({ pid: process.pid, token: 'other', createdAt: Date.now() }))
    await assert.rejects(
      () => box.runtime.commitMutation('project', undefined, store => store.add({ text: 'one fact too far', origin: 'user', now: 3 })),
      (error: unknown) => error instanceof Error && 'code' in error && (error as { code: string }).code === 'MEMORY_STORE_LOCKED',
    )
    rmSync(staleLock, { force: true })
  } finally { box.cleanup() }
})

test('the per-run mutation budget gates writes only while armed', async () => {
  const box = sandbox()
  try {
    box.runtime.gateMutation()
    box.runtime.armMutationBudget(1)
    box.runtime.gateMutation()
    assert.throws(
      () => box.runtime.gateMutation(),
      (error: unknown) => error instanceof Error && 'code' in error && (error as { code: string }).code === 'MEMORY_RUN_BUDGET_EXHAUSTED',
    )
    box.runtime.disarmMutationBudget()
    box.runtime.gateMutation()
  } finally { box.cleanup() }
})

test('a live-PID lock older than the maximum age is reclaimed', async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'first fact', origin: 'user', now: 1 }))
    const lockPath = join(box.cwd, PROJECT_MEMORY_DIR, LOCK_FILE)
    writeFileSync(lockPath, JSON.stringify({
      pid: process.pid,
      token: 'old-live-pid-lock',
      createdAt: Date.now() - 10 * 60_000,
    }))
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'after stale lock', origin: 'user', now: 2 }))
    const onDisk = JSON.parse(readFileSync(join(box.cwd, PROJECT_MEMORY_DIR, STORE_FILE), 'utf8'))
    assert.equal(onDisk.entries.length, 2)
    assert.equal(existsSync(lockPath), false)
  } finally { box.cleanup() }
})

test('a reused PID with a mismatched Linux starttime is reclaimed', { skip: process.platform !== 'linux' }, async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'first fact', origin: 'user', now: 1 }))
    const lockPath = join(box.cwd, PROJECT_MEMORY_DIR, LOCK_FILE)
    writeFileSync(lockPath, JSON.stringify({
      pid: process.pid,
      token: 'reused-pid-lock',
      createdAt: Date.now(),
      starttime: '0',
    }))
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'after reused pid lock', origin: 'user', now: 2 }))
    const onDisk = JSON.parse(readFileSync(join(box.cwd, PROJECT_MEMORY_DIR, STORE_FILE), 'utf8'))
    assert.equal(onDisk.entries.length, 2)
    assert.equal(existsSync(lockPath), false)
  } finally { box.cleanup() }
})

test('unscoped mutation budget does not gate or relabel calls with another agent id', async () => {
  const box = sandbox()
  try {
    const add = createMemoryTools(box.runtime).find(candidate => candidate.name === 'memory_add')
    assert.ok(add)
    box.runtime.armMutationBudget(1)
    const foreign = { agent: { id: 'unrelated-agent' } }
    await add.execute({ text: 'other session first fact', tier: 'project' }, foreign)
    await add.execute({ text: 'other session second fact', tier: 'project' }, foreign)
    const entries = box.runtime.store('project').entries()
    assert.equal(entries.length, 2, 'the unscoped cap must not gate a different agent id')
    for (const entry of entries) {
      assert.equal(entry.origin, 'assistant')
      assert.equal(entry.confidence, 'high')
      assert.equal(entry.source, 'assistant')
    }

    // A call with no agent id still uses the unscoped legacy budget.
    await add.execute({ text: 'legacy unscoped first fact', tier: 'project' }, undefined)
    await assert.rejects(
      () => add.execute({ text: 'legacy unscoped second fact', tier: 'project' }, undefined),
      (error: unknown) => error instanceof Error && 'code' in error && (error as { code: string }).code === 'MEMORY_RUN_BUDGET_EXHAUSTED',
    )
  } finally { box.cleanup() }
})

test('multiple scoped mutation budgets fail closed when the call has no agent id', () => {
  const box = sandbox()
  try {
    box.runtime.armMutationBudget(2, 'child-a')
    box.runtime.armMutationBudget(2, 'child-b')
    assert.equal(box.runtime.isConsolidatorCall('unrelated-agent'), false)
    assert.equal(box.runtime.isConsolidatorCall('child-a'), true)
    assert.throws(
      () => box.runtime.gateMutation(),
      (error: unknown) => error instanceof Error && 'code' in error && (error as { code: string }).code === 'MEMORY_MUTATION_BUDGET_AMBIGUOUS',
    )
    box.runtime.gateMutation('child-a')
  } finally { box.cleanup() }
})

function exaddirSafe(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

test('lock waiting yields to the host event loop instead of blocking with Atomics.wait', async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'a fact to commit later', origin: 'user', now: 1 }))
    const lockPath = join(box.cwd, PROJECT_MEMORY_DIR, LOCK_FILE)
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'held-by-another-caller', createdAt: Date.now() }))
    let ticks = 0
    const timer = setInterval(() => { ticks += 1 }, 50)
    try {
      await assert.rejects(
        () => box.runtime.commitMutation('project', undefined, store => store.add({ text: 'blocked by lock', origin: 'user', now: 2 })),
        (error: unknown) => error instanceof Error && 'code' in error && (error as { code: string }).code === 'MEMORY_STORE_LOCKED',
      )
    } finally {
      clearInterval(timer)
      rmSync(lockPath, { force: true })
    }
    assert.ok(ticks >= 10, `the event loop must keep ticking during lock wait (ticks=${ticks})`)
  } finally { box.cleanup() }
})

test('a dead lock owner is reclaimed while a live owner is respected', async () => {
  const box = sandbox()
  try {
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'first revision', origin: 'user', now: 1 }))
    const lockPath = join(box.cwd, PROJECT_MEMORY_DIR, LOCK_FILE)
    // A dead process id must be reclaimed even when the lock was just written.
    writeFileSync(lockPath, JSON.stringify({ pid: 99_999_999, token: 'dead-owner', createdAt: Date.now() }))
    await box.runtime.commitMutation('project', undefined, store => store.add({ text: 'second revision', origin: 'user', now: 2 }))
    const onDisk = JSON.parse(readFileSync(join(box.cwd, PROJECT_MEMORY_DIR, STORE_FILE), 'utf8'))
    assert.equal(onDisk.entries.length, 2)
    assert.equal(existsSync(lockPath), false, 'reclaimed lock is released after the commit')
  } finally { box.cleanup() }
})

test('two project directories stay isolated without invalidating each other', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memory-scope-'))
  const home = join(root, 'home')
  const one = join(root, 'project-one')
  const two = join(root, 'project-two')
  const runtime = new MemoryRuntime(configFixture(), home, undefined, () => 1000)
  try {
    assert.deepEqual(runtime.enabledTiers(one), ['project', 'user'])
    await runtime.commitMutation('project', one, store => store.add({ text: 'project one convention', origin: 'user', now: 1 }))

    // Session two writes to its own tree; session one's cache remains valid.
    assert.equal(runtime.store('project', two).size, 0)
    await runtime.commitMutation('project', two, store => store.add({ text: 'project two convention', origin: 'user', now: 2 }))

    assert.equal(runtime.store('project', one).size, 1)
    await runtime.commitMutation('project', one, store => store.add({ text: 'project one second fact', origin: 'user', now: 3 }))
    assert.equal(runtime.store('project', two).entries()[0]?.text, 'project two convention')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('concurrent stale-lock reclaimers serialize and keep both writes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memory-reclaim-'))
  const home = join(root, 'home')
  const cwd = join(root, 'project')
  const first = new MemoryRuntime(configFixture(), home, cwd, () => 1000)
  const second = new MemoryRuntime(configFixture(), home, cwd, () => 1000)
  try {
    await first.commitMutation('project', undefined, store => store.add({ text: 'seed fact', origin: 'user', now: 1 }))
    const dir = join(cwd, PROJECT_MEMORY_DIR)
    const lockPath = join(dir, LOCK_FILE)
    writeFileSync(lockPath, JSON.stringify({ pid: 99_999_999, token: 'dead-owner', createdAt: Date.now() }))
    await Promise.all([
      first.commitMutation('project', undefined, store => store.add({ text: 'writer a fact', origin: 'user', now: 2 })),
      second.commitMutation('project', undefined, store => store.add({ text: 'writer b fact', origin: 'user', now: 3 })),
    ])
    const texts = JSON.parse(readFileSync(join(dir, STORE_FILE), 'utf8')).entries.map((entry: { text: string }) => entry.text)
    assert.ok(texts.includes('seed fact'))
    assert.ok(texts.includes('writer a fact'))
    assert.ok(texts.includes('writer b fact'))
    assert.equal(existsSync(lockPath), false, 'the lock is released after both commits')
    assert.equal(existsSync(`${lockPath}.reclaim`), false, 'the reclaim guard is released')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
