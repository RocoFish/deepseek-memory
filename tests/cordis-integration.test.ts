/**
 * Real Cordis 4.3 integration tests.
 *
 * These load the plugin through an actual Cordis Context instead of a fake
 * `ctx`, so service activation gating (`inject`), provider unload/reload, and
 * late optional services are exercised the way DSH 0.4 exercises them.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from '../src/index.ts'
import { MEMORY_TOOL_NAMES } from '../src/subagent.ts'
import { configFixture } from './fixtures.ts'

const EXPECTED_TOOLS = [
  ...MEMORY_TOOL_NAMES,
  'memory_conflicts',
  'memory_arbitrate',
  'memory_snapshot',
  'memory_restore',
  'memory_import',
  'memory_export',
].sort()

function provide(ctx: Context, name: string, value: unknown): () => void {
  return (ctx as unknown as { provide(name: string, value: unknown): () => void }).provide(name, value)
}

function emit(ctx: Context, name: string, ...args: unknown[]): void {
  ;(ctx as unknown as { emit(event: string, ...rest: unknown[]): void }).emit(name, ...args)
}

function fakeTools() {
  const active = new Map<string, number>()
  const definitions = new Map<string, unknown>()
  let registrations = 0
  let removals = 0
  return {
    service: {
      register(definition: { name: string }) {
        registrations += 1
        const name = definition.name
        definitions.set(name, definition)
        active.set(name, (active.get(name) ?? 0) + 1)
        let disposed = false
        return () => {
          if (disposed) return
          disposed = true
          removals += 1
          const next = (active.get(name) ?? 0) - 1
          if (next <= 0) {
            active.delete(name)
            definitions.delete(name)
          } else active.set(name, next)
        }
      },
    },
    registrations: () => registrations,
    removals: () => removals,
    activeNames: () => [...active.keys()],
    definitions: () => definitions,
  }
}

function fakePrompt() {
  const sections: { name: string; text: unknown }[] = []
  return {
    service: {
      getSectionOrder: () => 0,
      section(section: { name: string; text: unknown }) {
        sections.push(section)
        let disposed = false
        return () => {
          if (disposed) return
          disposed = true
          const index = sections.indexOf(section)
          if (index >= 0) sections.splice(index, 1)
        }
      },
    },
    sections: () => sections,
  }
}

function hostPlugin(tools: ReturnType<typeof fakeTools>, prompt: ReturnType<typeof fakePrompt>) {
  return {
    name: 'fake-host-services',
    apply(ctx: Context) {
      provide(ctx, 'tools', tools.service)
      provide(ctx, 'systemPrompt', prompt.service)
    },
  }
}

function load(root: Context, pluginObject: object, config?: unknown): ReturnType<Context['plugin']> {
  return (root.plugin as unknown as (p: unknown, c?: unknown) => ReturnType<Context['plugin']>)(pluginObject, config)
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

async function withScratch<T>(run: (scratch: string, projectDir: string) => Promise<T>): Promise<T> {
  const scratch = mkdtempSync(join(tmpdir(), 'memory-cordis-'))
  const previousHome = process.env['DSH_HOME']
  process.env['DSH_HOME'] = join(scratch, 'home')
  try {
    return await run(scratch, join(scratch, 'project'))
  } finally {
    if (previousHome === undefined) delete process.env['DSH_HOME']
    else process.env['DSH_HOME'] = previousHome
    rmSync(scratch, { recursive: true, force: true })
  }
}

test('Cordis keeps the memory plugin pending until tools and systemPrompt are active', async () => {
  await withScratch(async () => {
    const root = new Context()
    const tools = fakeTools()
    const prompt = fakePrompt()
    try {
      const memoryFiber = load(root, plugin, configFixture())
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(tools.registrations(), 0, 'no tool may register before tools is active')
      assert.equal(prompt.sections().length, 0, 'no section may register before systemPrompt is active')

      const host = load(root, hostPlugin(tools, prompt))
      await host
      await waitFor(() => tools.activeNames().length === EXPECTED_TOOLS.length)
      assert.deepEqual(tools.activeNames().sort(), EXPECTED_TOOLS)
      assert.equal(prompt.sections().length, 1)
      assert.equal(prompt.sections()[0]!.name, 'memory')

      await memoryFiber.dispose()
      await host.dispose()
    } finally {
      await root.fiber.dispose()
    }
  })
})

test('tools and prompt registrations follow service unload and reload without duplicates', async () => {
  await withScratch(async () => {
    const root = new Context()
    const tools = fakeTools()
    const prompt = fakePrompt()
    try {
      const memoryFiber = load(root, plugin, configFixture())
      let host = load(root, hostPlugin(tools, prompt))
      await host
      await waitFor(() => tools.activeNames().length === EXPECTED_TOOLS.length)
      const firstRegistrations = tools.registrations()
      assert.equal(prompt.sections().length, 1)

      await host.dispose()
      await waitFor(() => tools.activeNames().length === 0)
      assert.equal(prompt.sections().length, 0, 'unloading providers unregisters the prompt section')
      assert.equal(tools.removals(), firstRegistrations)

      host = load(root, hostPlugin(tools, prompt))
      await host
      await waitFor(() => tools.activeNames().length === EXPECTED_TOOLS.length)
      assert.deepEqual(tools.activeNames().sort(), EXPECTED_TOOLS)
      assert.equal(tools.activeNames().filter(name => name === 'memory_status').length, 1, 'no duplicate registrations')
      assert.equal(prompt.sections().length, 1, 'the prompt section is restored once')

      await memoryFiber.dispose()
      await host.dispose()
    } finally {
      await root.fiber.dispose()
    }
  })
})

test('optional llm and subagents services appearing after apply are picked up', async () => {
  await withScratch(async (scratch, projectDir) => {
    const root = new Context()
    const tools = fakeTools()
    const prompt = fakePrompt()
    let llmCalls = 0
    let childCalls = 0
    try {
      const memoryFiber = load(root, plugin, configFixture({
        consolidationRouteProvider: 'late-provider',
        consolidationRouteModel: 'late-model',
        minTurnsBetweenRuns: 0,
      }))
      const host = load(root, hostPlugin(tools, prompt))
      await host
      await waitFor(() => tools.activeNames().length === EXPECTED_TOOLS.length)

      // llm arrives after the plugin is already active.
      const llmHost = load(root, {
        name: 'late-llm',
        apply(ctx: Context) {
          provide(ctx, 'llm', {
            // eslint-disable-next-line require-yield
            async *stream() {
              llmCalls += 1
              const reply = '{"actions":[{"op":"add","tier":"user","text":"late llm fact"}]}'
              yield { type: 'text-delta', index: 0, text: reply }
              yield { type: 'finish', reason: { kind: 'stop' } }
            },
          })
        },
      })
      await llmHost

      const session = { id: 'session-1', header: { id: 'session-1', cwd: projectDir } }
      const user = { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: '记住我用 pnpm' }], source: { kind: 'user' } } }
      const assistant = { type: 'assistant/message', seq: 2, time: 2, data: { message: { content: [{ type: 'text', text: '好的' }] } } }
      emit(root, 'session/event', session, user)
      emit(root, 'session/event', session, assistant)
      emit(root, 'agent/status', { agent: { id: 'session-1' }, status: 'idle' })
      await waitFor(() => llmCalls > 0)
      const storeFile = join(scratch, 'home', 'memory', 'memory.json')
      await waitFor(() => {
        try { return readFileSync(storeFile, 'utf8').includes('late llm fact') } catch { return false }
      })

      // subagents arrives later; the next turn switches to the child path.
      const subagentHost = load(root, {
        name: 'late-subagents',
        apply(ctx: Context) {
          provide(ctx, 'subagents', {
            getProvider: (name: string) => name === 'spawn' ? { continuable: true } : undefined,
            startActivation: async (request: { childId?: string }) => {
              childCalls += 1
              const childCtx = {
                get(service: string) {
                  if (service === 'tools') return { restrict: () => () => {} }
                  if (service === 'systemPrompt') return { getSectionOrder: () => 0, section: () => () => {} }
                  return undefined
                },
              }
              emit(ctx, 'agent/created', { agent: { id: request.childId, ctx: childCtx }, source: 'startup' })
              return {
                result: Promise.resolve({
                  stopReason: 'completed',
                  output: [{ type: 'text', text: '{"summary":"no change","changed":false}' }],
                }),
                dispose: () => Promise.resolve(),
              }
            },
          })
        },
      })
      await subagentHost

      const user2 = { type: 'user/message', seq: 3, time: 3, data: { content: [{ type: 'text', text: '记住我喜欢简洁' }], source: { kind: 'user' } } }
      const assistant2 = { type: 'assistant/message', seq: 4, time: 4, data: { message: { content: [{ type: 'text', text: '好的' }] } } }
      emit(root, 'session/event', session, user2)
      emit(root, 'session/event', session, assistant2)
      emit(root, 'agent/status', { agent: { id: 'session-1' }, status: 'idle' })
      await waitFor(() => childCalls === 1)
      assert.equal(childCalls, 1)

      await memoryFiber.dispose()
      await host.dispose()
      await llmHost.dispose()
      await subagentHost.dispose()
    } finally {
      await root.fiber.dispose()
    }
  })
})
