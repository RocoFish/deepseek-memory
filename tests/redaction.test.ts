/**
 * Read-side secret redaction: legacy or hand-edited credentials on disk must
 * never reach a model prompt or memory-tool result, while the raw file remains
 * loadable and unchanged until the user edits it.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configFixture } from './fixtures.ts'
import { MemoryRuntime, USER_MEMORY_DIR, STORE_FILE } from '../src/runtime.ts'
import { createSnapshot } from '../src/snapshot.ts'
import { createMemoryTools } from '../src/tools.ts'
import { renderMemory } from '../src/prompt.ts'
import { STORE_FORMAT, type MemoryEntry } from '../src/store.ts'

const SECRET = 'ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789'

function tool(runtime: MemoryRuntime, name: string) {
  const definition = createMemoryTools(runtime).find(candidate => candidate.name === name)
  assert.ok(definition, `tool ${name} must exist`)
  return definition
}

test('stored credentials are redacted in prompts, tools, and restore previews without changing disk', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memory-redact-'))
  const home = join(root, 'home')
  const cwd = join(root, 'project')
  const runtime = new MemoryRuntime(configFixture(), home, cwd, () => 1000)
  const userDir = join(home, USER_MEMORY_DIR)
  const file = join(userDir, STORE_FILE)
  try {
    mkdirSync(userDir, { recursive: true })
    const entry: MemoryEntry = {
      id: 'm1a2b3c4',
      scope: 'personal-global',
      subject: 'preference',
      key: 'deploy',
      text: `the deploy key is ${SECRET} in prod`,
      status: 'active',
      confidence: 'high',
      source: 'assistant',
      supersedes: [],
      tags: [],
      createdAt: 1,
      updatedAt: 1,
      origin: 'assistant',
    }
    const rawStore = `${JSON.stringify({
      format: STORE_FORMAT,
      tier: 'user',
      revision: 1,
      updatedAt: 1,
      entries: [entry],
    }, undefined, 2)}\n`
    writeFileSync(file, rawStore)

    assert.equal(runtime.store('user').size, 1, 'a legacy secret must not make the store unloadable')
    const rendered = renderMemory([{ tier: 'user', label: 'User memory', entries: runtime.store('user').entries() }], 4000).text
    assert.match(rendered, /\[REDACTED:github-token\]/)
    assert.doesNotMatch(rendered, new RegExp(SECRET))

    for (const [name, args] of [
      ['memory_list', { tier: 'user' }],
      ['memory_search', { query: 'deploy' }],
      ['memory_conflicts', {}],
    ] as const) {
      const output = String(await tool(runtime, name).execute(args, undefined))
      assert.match(output, /\[REDACTED:github-token\]/, `${name} must redact credentials`)
      assert.doesNotMatch(output, new RegExp(SECRET), `${name} must not echo the raw credential`)
    }
    assert.equal(readFileSync(file, 'utf8'), rawStore, 'read paths must leave the raw file untouched')

    const snapshot = createSnapshot(runtime, 'manual', 'redaction-test', 2000)
    writeFileSync(file, `${JSON.stringify({
      format: STORE_FORMAT,
      tier: 'user',
      revision: 2,
      updatedAt: 1,
      entries: [],
    }, undefined, 2)}\n`)
    const preview = String(await tool(runtime, 'memory_restore').execute({ snapshot: snapshot.id, action: 'preview' }, undefined))
    assert.match(preview, /\[REDACTED:github-token\]/, 'restore preview must redact removed cards')
    assert.doesNotMatch(preview, new RegExp(SECRET))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
