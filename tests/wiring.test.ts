/**
 * End-to-end wiring tests through the real plugin entry point.
 *
 * Everything else in this suite tests a unit in isolation. These drive `apply()`
 * itself with a fake `ctx`, which is the only way to catch the failures that live
 * in the seams: the turn capture feeding the gate, the `agent/status` trigger, the
 * dispatcher choosing between the child and the fallback, and the degradation
 * paths taken when a service is absent.
 *
 * The `ctx` here is hand-built rather than a real Cordis context, so these tests
 * prove the plugin's own logic and its assumptions about service shapes — not that
 * the live framework matches. `src/typecheck.ts` is what pins those shapes to the
 * published SDK.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SubagentActivationSpec } from '@deepseek-ai/dsh-subagent'
import * as plugin from '../src/index.ts'
import { MemoryError } from '../src/store.ts'
import { CONSOLIDATOR_PERSONA, MEMORY_TOOL_NAMES, PERSONA_PREFIX_SECTION, type SubagentRunLike } from '../src/subagent.ts'
import { configFixture } from './fixtures.ts'

const userEvent = (text: string, seq: number) => ({
  type: 'user/message',
  seq,
  time: 1000 + seq,
  data: { content: [{ type: 'text', text }], source: { kind: 'user' } },
})

const assistantEvent = (text: string, seq: number) => ({
  type: 'assistant/message',
  seq,
  time: 1000 + seq,
  data: { message: { content: [{ type: 'text', text }] } },
})

const routeEvent = (provider: string, model: string) => ({
  type: 'request/header',
  seq: 0,
  time: 1000,
  data: { header: { config: { provider, model } } },
})

/**
 * A fake `ctx` carrying exactly the services the plugin looks up.
 * @param options - which services to omit, and how the subagent service behaves.
 */
function makeCtx(options: {
  omit?: ('subagents' | 'tools' | 'systemPrompt' | 'llm')[]
  /** Called when the plugin starts a child; return the run handle it should see. */
  onChild?: (request: SubagentActivationSpec) => SubagentRunLike
  /** When true, startActivation rejects as if the configured provider is absent. */
  failChildStart?: boolean
  /** Text chunks the fake LLM streams back on the fallback path. */
  llmReply?: string
  /**
   * Which stream chunk shape the fake LLM uses. `'v03'` (default) emits the
   * DSH 0.4 typed protocol (`text-delta` / `block-end` / `finish`); `'legacy'`
   * emits the older `{delta:{content}}` shape; `'mixed'` streams one block as
   * deltas and emits a second block only as `block-end`.
   */
  llmStyle?: 'v03' | 'legacy' | 'mixed'
  /**
   * Which subagent surface the fake host exposes. `'activation'` (default) is
   * the DSH 0.4 `startActivation()` entry point; `'none'` exposes a subagent
   * service with no start method at all.
   */
  subagentsStyle?: 'activation' | 'none'
  /** When set, the fake subagent service exposes provider lookup with this `continuable` flag. */
  providerContinuable?: boolean
} = {}) {
  const omit = new Set(options.omit ?? [])
  const warns: string[] = []
  const listeners = new Map<string, ((...args: unknown[]) => unknown)[]>()
  const registered: { name: string }[] = []
  const sections: { name: string; text: unknown }[] = []
  const childCalls: SubagentActivationSpec[] = []
  const childRestrictions: { allow?: readonly string[]; deny?: readonly string[] }[] = []
  const childSections: { name: string; order: number; text: string; interpolate?: boolean }[] = []
  const disposers: (() => void)[] = []
  let refused = false

  const root = mkdtempSync(join(tmpdir(), 'memory-e2e-'))
  // The project tier lives under the session's directory. Handing the plugin an
  // explicit `cwd` service keeps each test in its own sandbox instead of letting
  // every case share (and contaminate) `<repo>/.dsh-memory`.
  const projectDir = join(root, 'project')

  const ctx = {
    logger: () => ({
      info: () => {},
      warn: (message: string) => { warns.push(message) },
      error: () => {},
    }),
    get(key: string) {
      if (key === 'cwd') return projectDir
      if (key === 'tools') {
        if (omit.has('tools')) return undefined
        return {
          register: (definition: { name: string }) => {
            if (refused) throw new Error('registry refused')
            registered.push(definition)
            return () => {}
          },
        }
      }
      if (key === 'systemPrompt') {
        if (omit.has('systemPrompt')) return undefined
        return {
          section: (section: { name: string; text: unknown }) => {
            sections.push(section)
            return () => {}
          },
        }
      }
      if (key === 'subagents') {
        if (omit.has('subagents')) return undefined
        if (options.subagentsStyle === 'none') return {}
        return {
          ...(options.providerContinuable === undefined ? {} : {
            getProvider: (providerName: string) => providerName === 'spawn' ? { continuable: options.providerContinuable } : undefined,
          }),
          startActivation: async (request: SubagentActivationSpec): Promise<SubagentRunLike> => {
            childCalls.push(request)
            if (options.failChildStart === true) throw new Error('subagent provider "spawn" is not registered')
            const childId = typeof request.childId === 'string' ? request.childId : 'child-auto'
            // The real DSH 0.4 agent factory emits the serial `agent/created`
            // event before startActivation resolves; emulate it with a child
            // scoped context exposing the two narrowing services.
            const childCtx = {
              get(service: string) {
                if (service === 'tools') {
                  return {
                    restrict: (filter: { allow?: readonly string[]; deny?: readonly string[] }) => {
                      childRestrictions.push(filter)
                      return () => {}
                    },
                  }
                }
                if (service === 'systemPrompt') {
                  return {
                    getSectionOrder: () => 0,
                    section: (definition: { name: string; order: number; text: string; interpolate?: boolean }) => {
                      childSections.push(definition)
                      return () => {}
                    },
                  }
                }
                return undefined
              },
            }
            for (const listener of listeners.get('agent/created') ?? []) {
              await listener({ agent: { id: childId, ctx: childCtx }, source: 'startup' })
            }
            return options.onChild?.(request) ?? {
              result: Promise.resolve({
                stopReason: 'completed',
                output: [{ type: 'text', text: '{"summary":"no change","changed":false}' }] as readonly ContentBlock[],
              }),
              dispose: () => {},
            }
          },
        }
      }
      if (key === 'llm') {
        if (omit.has('llm')) return undefined
        return {
          // eslint-disable-next-line require-yield
          async *stream() {
            const reply = options.llmReply ?? '{"actions":[]}'
            if (options.llmStyle === 'legacy') {
              yield { delta: { content: reply } }
              return
            }
            const cut = Math.max(1, Math.floor(reply.length / 2))
            if (options.llmStyle === 'mixed') {
              // Block 0 is streamed as a delta and repeated at block-end; block 1
              // arrives only as a complete block-end.
              yield { type: 'text-delta', index: 0, text: reply.slice(0, cut) }
              yield { type: 'block-end', index: 0, block: { type: 'text', text: reply.slice(0, cut) } }
              yield { type: 'block-end', index: 1, block: { type: 'text', text: reply.slice(cut) } }
              yield { type: 'finish', reason: 'stop' }
              return
            }
            yield { type: 'text-delta', index: 0, text: reply.slice(0, cut) }
            yield { type: 'text-delta', index: 0, text: reply.slice(cut) }
            // A complete block after the deltas must not be appended twice.
            yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
            yield { type: 'finish', reason: 'stop' }
          },
        }
      }
      return undefined
    },
    on(event: string, listener: (...args: unknown[]) => unknown) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener])
      return () => {}
    },
    inject(_keys: string[], callback: (scoped: unknown) => void) {
      callback(ctx)
      return () => {}
    },
    effect(callback: () => (() => void) | void) {
      const disposer = callback()
      if (typeof disposer === 'function') disposers.push(disposer)
      return () => {}
    },
  }

  return {
    ctx,
    root,
    registered,
    sections,
    childCalls,
    childRestrictions,
    childSections,
    disposers,
    warns,
    setRefused(value: boolean) { refused = value },
    cleanup: () => { rmSync(root, { recursive: true, force: true }) },
    /** Deliver a session event to every `session/event` listener. */
    emitSession(sessionId: string, event: unknown, cwd = projectDir) {
      const session = { id: sessionId, header: { id: sessionId, cwd } }
      for (const listener of listeners.get('session/event') ?? []) listener(session, event)
    },
    /** Deliver an agent/status payload, which is what triggers consolidation. */
    emitStatus(sessionId: string, status: 'idle' | 'running' = 'idle') {
      const agent = { id: sessionId } as unknown as Agent
      for (const listener of listeners.get('agent/status') ?? []) listener({ agent, status })
    },
    /** Render the memory section the plugin registered, if any. */
    renderSection(context?: unknown): string {
      const section = sections.find(entry => entry.name === 'memory')
      if (section === undefined) return ''
      return typeof section.text === 'function' ? (section.text as (context?: unknown) => string)(context) : String(section.text)
    },
  }
}

/** Let queued microtasks and timers settle. */
const settle = () => new Promise(resolve => setTimeout(resolve, 5))

/** Run `apply` with plugin logging silenced, then settle. */
async function start(handle: ReturnType<typeof makeCtx>, config = configFixture()) {
  const realLog = console.log
  const realWarn = console.warn
  console.log = () => {}
  console.warn = () => {}
  try {
    const previousHome = process.env['DSH_HOME']
    process.env['DSH_HOME'] = join(handle.root, 'home')
    const dispose = plugin.apply(handle.ctx as never, config)
    await settle()
    return {
      dispose,
      restore: () => {
        if (previousHome === undefined) delete process.env['DSH_HOME']
        else process.env['DSH_HOME'] = previousHome
      },
    }
  } finally {
    console.log = realLog
    console.warn = realWarn
  }
}

test('the plugin injects tools and systemPrompt as required Cordis services', () => {
  // Cordis 4.3 only returns ACTIVE service providers from `ctx.get()`. Without
  // `inject`, apply ran before tools/systemPrompt were active and silently
  // skipped registration; the plugin now requires both core services.
  assert.deepEqual(plugin.inject, ['tools', 'systemPrompt'])
})

test('apply registers the memory tools and the prompt section', async () => {
  const handle = makeCtx()
  const started = await start(handle)
  try {
    assert.equal(plugin.name, 'memory')
    // The consolidator child is filtered to MEMORY_TOOL_NAMES (fact curation
    // only); the session gets those plus the arbitration/export/restore tools.
    const TOOL_SURFACE = [...MEMORY_TOOL_NAMES, 'memory_conflicts', 'memory_arbitrate', 'memory_snapshot', 'memory_restore', 'memory_import', 'memory_export']
    assert.deepEqual(handle.registered.map(tool => tool.name).sort(), [...TOOL_SURFACE].sort())
    assert.equal(handle.sections.length, 1)
    assert.equal(handle.sections[0]!.name, 'memory')
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('the prompt section reflects memory written after the section was registered', async () => {
  const handle = makeCtx()
  const started = await start(handle)
  try {
    // The section is a provider, so it must be recomputed on every assembly.
    // A snapshot would not show an entry added afterwards.
    assert.equal(handle.renderSection(), '', 'an empty store contributes nothing')

    const tools = handle.registered.find(tool => (tool as { name: string }).name === 'memory_add') as unknown as {
      execute: (args: { text: string; tier?: string }) => Promise<string>
    }
    await tools.execute({ text: 'the build uses tsc', tier: 'project' })

    const rendered = handle.renderSection()
    assert.match(rendered, /the build uses tsc/, 'a later write must appear without re-registering')
    assert.match(rendered, /<system-reminder>/)
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('a closed turn with a durable signal starts a narrowed DSH 0.4 child agent', async () => {
  const handle = makeCtx()
  const started = await start(handle)
  try {
    handle.emitSession('session-1', routeEvent('deepseek-official', 'deepseek-flash'))
    handle.emitSession('session-1', userEvent('记住我们的构建用 tsc，不要用打包器', 1))
    handle.emitSession('session-1', assistantEvent('好，已记下。', 2))
    handle.emitStatus('session-1')
    await settle()

    assert.equal(handle.childCalls.length, 1, 'one child should have been started')
    const request = handle.childCalls[0]!
    assert.equal(request.provider, 'spawn', 'DSH 0.4 in-process spawn registers under the provider name spawn')
    assert.equal(request.delivery, 'caller', 'the result returns to the plugin without a notice in the user conversation')
    assert.equal(typeof request.childId, 'string', 'the plugin reserves the child id so it can identify and narrow it')
    assert.deepEqual(handle.childRestrictions, [{ allow: [...MEMORY_TOOL_NAMES] }],
      'the serial agent/created hook must restrict inherited tools to the memory tools')
    assert.equal(handle.childSections.length, 1)
    assert.equal(handle.childSections[0]!.name, PERSONA_PREFIX_SECTION)
    assert.equal(handle.childSections[0]!.text, CONSOLIDATOR_PERSONA)
    const promptText = (request.prompt as { text: string }[])[0]!.text
    assert.match(promptText, /Current memory/)
    assert.match(promptText, /记住我们的构建用 tsc/,
      'the child must receive the turn that triggered consolidation')
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('multiple user messages in one turn all reach the consolidator', async () => {
  const handle = makeCtx()
  const started = await start(handle)
  try {
    handle.emitSession('session-1', routeEvent('deepseek-official', 'deepseek-flash'))
    handle.emitSession('session-1', userEvent('记住第一件事 FIRST_USER_TEXT', 1))
    handle.emitSession('session-1', userEvent('还有第二件事 SECOND_USER_TEXT', 2))
    handle.emitSession('session-1', assistantEvent('好，都记下了。', 3))
    handle.emitStatus('session-1')
    await settle()

    assert.equal(handle.childCalls.length, 1, 'one consolidation run should cover the turn')
    const promptText = (handle.childCalls[0]!.prompt as { text: string }[])[0]!.text
    assert.match(promptText, /FIRST_USER_TEXT/, 'the first user message must not be dropped')
    assert.match(promptText, /SECOND_USER_TEXT/, 'the later user message must also be present')
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('a running status transition does not trigger consolidation', async () => {
  const handle = makeCtx()
  const started = await start(handle)
  try {
    handle.emitSession('session-1', userEvent('记住我们的构建用 tsc', 1))
    handle.emitSession('session-1', assistantEvent('好。', 2))
    handle.emitStatus('session-1', 'running')
    await settle()
    assert.equal(handle.childCalls.length, 0, 'DSH 0.4 emits agent/status for running too; only idle closes a turn')
    handle.emitStatus('session-1', 'idle')
    await settle()
    assert.equal(handle.childCalls.length, 1)
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('minTurnsBetweenRuns spaces two runs by whole closed turns', async () => {
  const handle = makeCtx()
  const started = await start(handle, configFixture({ minTurnsBetweenRuns: 2 }))
  try {
    const turn = (seqBase: number) => {
      handle.emitSession('session-1', userEvent('记住我们的构建用 tsc', seqBase))
      handle.emitSession('session-1', assistantEvent('好。', seqBase + 1))
      handle.emitStatus('session-1')
      return settle()
    }

    await turn(1)
    assert.equal(handle.childCalls.length, 1, 'the first run may happen immediately')

    await turn(10)
    assert.equal(handle.childCalls.length, 1, 'only one closed turn has passed since the run; no second run yet')

    await turn(20)
    assert.equal(handle.childCalls.length, 2, 'two closed turns have passed since the run; it may run again')

    await turn(30)
    assert.equal(handle.childCalls.length, 2, 'the interval restarts from each run, not from the session start')
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('a closed turn with no durable signal starts nothing at all', async () => {
  const handle = makeCtx()
  const started = await start(handle)
  try {
    handle.emitSession('session-1', userEvent('帮我看下这个函数', 1))
    handle.emitSession('session-1', assistantEvent('好的。', 2))
    handle.emitStatus('session-1')
    await settle()

    assert.equal(handle.childCalls.length, 0,
      'the gate must stop an uninteresting turn before any model cost is incurred')
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('without a subagent provider the turn still consolidates, via the fallback path', async () => {
  const handle = makeCtx({ omit: ['subagents'], llmReply: '{"actions":[{"op":"add","tier":"project","text":"the build uses tsc"}]}' })
  const started = await start(handle)
  try {
    handle.emitSession('session-1', routeEvent('deepseek-official', 'deepseek-flash'))
    handle.emitSession('session-1', userEvent('记住我们的构建用 tsc', 1))
    handle.emitSession('session-1', assistantEvent('好。', 2))
    handle.emitStatus('session-1')
    await settle()

    assert.equal(handle.childCalls.length, 0, 'no child service, so no child')
    // The fallback applied the change through the same store the tools read.
    const rendered = handle.renderSection()
    assert.match(rendered, /the build uses tsc/,
      'the fallback must be able to write memory when no subagent provider exists')
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('a host whose subagent service exposes no start entry point consolidates via the fallback', async () => {
  const handle = makeCtx({ subagentsStyle: 'none', llmReply: '{"actions":[{"op":"add","tier":"project","text":"the build uses tsc"}]}' })
  const started = await start(handle)
  try {
    handle.emitSession('session-1', routeEvent('deepseek-official', 'deepseek-flash'))
    handle.emitSession('session-1', userEvent('记住我们的构建用 tsc', 1))
    handle.emitSession('session-1', assistantEvent('好。', 2))
    handle.emitStatus('session-1')
    await settle()

    assert.equal(handle.childCalls.length, 0, 'a host with no start entry point cannot run a narrowed child')
    assert.ok(handle.warns.some(message => /unavailable or not a local|no subagent start entry point/.test(message)),
      'the plugin must say once at load that the child path is unavailable')
    const rendered = handle.renderSection()
    assert.match(rendered, /the build uses tsc/,
      'the direct model path (streaming DSH 0.4 text-delta chunks) must still consolidate memory')
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('the direct fallback still reads legacy stream chunk shapes', async () => {
  const handle = makeCtx({
    omit: ['subagents'],
    llmStyle: 'legacy',
    llmReply: '{"actions":[{"op":"add","tier":"project","text":"the build uses tsc"}]}',
  })
  const started = await start(handle)
  try {
    handle.emitSession('session-1', routeEvent('deepseek-official', 'deepseek-flash'))
    handle.emitSession('session-1', userEvent('记住我们的构建用 tsc', 1))
    handle.emitSession('session-1', assistantEvent('好。', 2))
    handle.emitStatus('session-1')
    await settle()
    assert.match(handle.renderSection(), /the build uses tsc/)
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('without an LLM and without subagents the turn is simply skipped', async () => {
  const handle = makeCtx({ omit: ['subagents', 'llm'] })
  const started = await start(handle)
  try {
    handle.emitSession('session-1', userEvent('记住我们的构建用 tsc', 1))
    handle.emitSession('session-1', assistantEvent('好。', 2))
    handle.emitStatus('session-1')
    await settle()
    assert.equal(handle.childCalls.length, 0)
    assert.equal(handle.renderSection(), '', 'nothing may be invented without a model')
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('consolidation: off disables the whole path', async () => {
  const handle = makeCtx()
  const started = await start(handle, configFixture({ consolidation: 'off' }))
  try {
    handle.emitSession('session-1', userEvent('记住我们的构建用 tsc', 1))
    handle.emitSession('session-1', assistantEvent('好。', 2))
    handle.emitStatus('session-1')
    await settle()
    assert.equal(handle.childCalls.length, 0)
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('a refused tool registration does not stop the plugin from loading', async () => {
  const handle = makeCtx()
  handle.setRefused(true)
  const started = await start(handle)
  try {
    assert.equal(handle.registered.length, 0, 'the registry refused every definition')
    // And the injection path is unaffected, which is the point of not hard-failing.
    handle.emitSession('session-1', userEvent('x', 1))
    assert.equal(typeof handle.renderSection(), 'string')
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('apply survives a context whose services all throw', async () => {
  const realLog = console.log
  const realWarn = console.warn
  console.log = () => {}
  console.warn = () => {}
  const scratch = mkdtempSync(join(tmpdir(), 'memory-hostile-'))
  try {
    const hostile = {
      logger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
      // `cwd` answers, so the project tier lands in the scratch directory rather
      // than in whatever directory this test happens to run from.
      get(key: string) {
        if (key === 'cwd') return scratch
        throw new Error('service store exploded')
      },
      on() { throw new Error('event bus exploded') },
      inject() { throw new Error('inject exploded') },
      effect() { throw new Error('effect exploded') },
    }
    // A convenience plugin must never be able to fail the shell's plugin load.
    const dispose = plugin.apply(hostile as never, configFixture())
    assert.equal(typeof dispose, 'function', 'a failed load still returns a disposer')
    dispose()
  } finally {
    console.log = realLog
    console.warn = realWarn
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('disposal stops the plugin from reacting to later events', async () => {
  const handle = makeCtx()
  const started = await start(handle)
  started.dispose()
  started.restore()
  try {
    handle.emitSession('session-1', userEvent('记住我们的构建用 tsc', 1))
    handle.emitSession('session-1', assistantEvent('好。', 2))
    handle.emitStatus('session-1')
    await settle()
    assert.equal(handle.childCalls.length, 0, 'a disposed plugin must be inert')
  } finally { handle.cleanup() }
})

test('memory injection shows only cards that resolution put in force', async () => {
  const handle = makeCtx()
  const card = (id: string, text: string, extra: Record<string, unknown> = {}) => ({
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
    createdAt: 1,
    updatedAt: 1,
    origin: 'user',
    ...extra,
  })
  mkdirSync(join(handle.root, 'project', '.dsh-memory'), { recursive: true })
  mkdirSync(join(handle.root, 'home', 'memory'), { recursive: true })
  writeFileSync(join(handle.root, 'project', '.dsh-memory', 'memory.json'), JSON.stringify({
    format: 2,
    tier: 'project',
    revision: 1,
    updatedAt: 1,
    entries: [
      card('active1', 'ACTIVE_VISIBLE'),
      card('import1', 'IMPORTED_HIDDEN', { scope: 'imported' }),
      card('archiv1', 'ARCHIVED_HIDDEN', { status: 'archived' }),
      card('supers1', 'SUPERSEDED_HIDDEN', { status: 'superseded' }),
      card('viol001', 'SCOPE_VIOLATION_HIDDEN', { scope: 'personal-global' }),
    ],
  }))
  writeFileSync(join(handle.root, 'home', 'memory', 'memory.json'), JSON.stringify({
    format: 2,
    tier: 'user',
    revision: 1,
    updatedAt: 1,
    entries: [
      card('topic01', 'TOPIC_HIDDEN', { scope: 'personal-topic', subject: 'some-topic' }),
      card('topic02', 'TOPIC_VISIBLE', { scope: 'personal-topic', subject: 'project' }),
    ],
  }))
  const started = await start(handle)
  try {
    const rendered = handle.renderSection()
    assert.match(rendered, /ACTIVE_VISIBLE/)
    assert.match(rendered, /TOPIC_VISIBLE/, 'a personal-topic card enters when its subject matches the project in play')
    assert.doesNotMatch(rendered, /IMPORTED_HIDDEN/, 'imported cards never affect answers')
    assert.doesNotMatch(rendered, /ARCHIVED_HIDDEN/)
    assert.doesNotMatch(rendered, /SUPERSEDED_HIDDEN/)
    assert.doesNotMatch(rendered, /SCOPE_VIOLATION_HIDDEN/, 'cards violating their tier scope never inject')
    assert.doesNotMatch(rendered, /TOPIC_HIDDEN/, 'personal-topic cards for other subjects stay hidden')
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('a child whose provider cannot start falls back to the direct model path', async () => {
  const handle = makeCtx({
    failChildStart: true,
    llmReply: '{"actions":[{"op":"add","tier":"project","text":"the build uses tsc"}]}',
  })
  const started = await start(handle)
  try {
    handle.emitSession('session-1', routeEvent('deepseek-official', 'deepseek-flash'))
    handle.emitSession('session-1', userEvent('记住我们的构建用 tsc', 1))
    handle.emitSession('session-1', assistantEvent('好。', 2))
    handle.emitStatus('session-1')
    await settle()

    assert.equal(handle.childCalls.length, 1, 'the child path was attempted first')
    assert.ok(handle.warns.some(message => message.includes('child consolidation failed')))
    assert.match(handle.renderSection(), /the build uses tsc/, 'the fallback still consolidated the turn')
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('the direct fallback keeps both delta-streamed and block-only text', async () => {
  const handle = makeCtx({
    omit: ['subagents'],
    llmStyle: 'mixed',
    llmReply: '{"actions":[{"op":"add","tier":"project","text":"the build uses tsc"}]}',
  })
  const started = await start(handle)
  try {
    handle.emitSession('session-1', routeEvent('deepseek-official', 'deepseek-flash'))
    handle.emitSession('session-1', userEvent('记住我们的构建用 tsc', 1))
    handle.emitSession('session-1', assistantEvent('好。', 2))
    handle.emitStatus('session-1')
    await settle()
    assert.match(handle.renderSection(), /the build uses tsc/)
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('the consolidation child turn cannot recursively trigger another consolidation', async () => {
  const handle = makeCtx({
    onChild: () => ({
      result: new Promise(() => { /* held open until the test releases it */ }),
      dispose: () => {},
    }),
  })
  const started = await start(handle)
  try {
    handle.emitSession('session-1', userEvent('记住我们的构建用 tsc', 1))
    handle.emitSession('session-1', assistantEvent('好。', 2))
    handle.emitStatus('session-1')
    await settle()
    assert.equal(handle.childCalls.length, 1)
    const childId = String(handle.childCalls[0]!.childId)

    // Events emitted for the child's own session must be ignored while the
    // reservation is live, even though its prompt embeds the parent transcript.
    handle.emitSession(childId, userEvent('记住我们的构建用 tsc', 3))
    handle.emitSession(childId, assistantEvent('记住', 4))
    handle.emitStatus(childId)
    await settle()
    assert.equal(handle.childCalls.length, 1, 'a child turn must never start another consolidator')
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('a turn that closes while consolidation is running is queued and run afterward', async () => {
  let releaseFirst: ((value: { stopReason: string; output: readonly ContentBlock[] }) => void) | undefined
  let call = 0
  const handle = makeCtx({
    onChild: () => {
      call += 1
      if (call === 1) {
        return {
          result: new Promise((resolve) => { releaseFirst = resolve }),
          dispose: () => {},
        }
      }
      return {
        result: Promise.resolve({
          stopReason: 'completed',
          output: [{ type: 'text', text: '{"summary":"second run","changed":false}' }] as readonly ContentBlock[],
        }),
        dispose: () => {},
      }
    },
  })
  const started = await start(handle)
  try {
    handle.emitSession('session-1', userEvent('记住我们的构建用 tsc', 1))
    handle.emitSession('session-1', assistantEvent('好。', 2))
    handle.emitStatus('session-1')
    await settle()
    assert.equal(handle.childCalls.length, 1)

    handle.emitSession('session-1', userEvent('记住部署要先跑迁移', 10))
    handle.emitSession('session-1', assistantEvent('好。', 11))
    handle.emitStatus('session-1')
    await settle()
    assert.equal(handle.childCalls.length, 1, 'no overlapping run starts while the first is in flight')

    releaseFirst!({
      stopReason: 'completed',
      output: [{ type: 'text', text: '{"summary":"first","changed":false}' }],
    })
    await settle()
    assert.equal(handle.childCalls.length, 2, 'the queued turn is consolidated after the first run settles')
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('direct apply outside Cordis guards missing required services defensively', async () => {
  // Real Cordis keeps the fiber PENDING via `inject` until both services are
  // ACTIVE (covered in cordis-integration.test.ts). Direct apply invocation
  // still warns and does not throw when the required services are absent.
  const handle = makeCtx({ omit: ['tools', 'systemPrompt'] })
  const started = await start(handle)
  try {
    assert.equal(handle.registered.length, 0)
    assert.equal(handle.sections.length, 0)
    assert.ok(handle.warns.some(message => message.includes('systemPrompt service is absent')))
    assert.ok(handle.warns.some(message => message.includes('tools service is absent')))
    // The plugin still reacts to lifecycle events without throwing.
    handle.emitSession('session-1', userEvent('记住这个', 1))
    handle.emitStatus('session-1')
    await settle()
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('a non-local provider is rejected before start and goes straight to fallback', async () => {
  const handle = makeCtx({
    providerContinuable: false,
    llmReply: '{"actions":[{"op":"add","tier":"project","text":"the build uses tsc"}]}',
  })
  const started = await start(handle)
  try {
    handle.emitSession('session-1', routeEvent('deepseek-official', 'deepseek-flash'))
    handle.emitSession('session-1', userEvent('记住我们的构建用 tsc', 1))
    handle.emitSession('session-1', assistantEvent('好。', 2))
    handle.emitStatus('session-1')
    await settle()
    assert.equal(handle.childCalls.length, 0, 'no doomed child start attempt on an external provider')
    assert.ok(handle.warns.some(message => /unavailable or not a local/.test(message)))
    assert.match(handle.renderSection(), /the build uses tsc/)
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('if any memory tool registration fails, consolidation uses the direct path', async () => {
  const handle = makeCtx({ llmReply: '{"actions":[{"op":"add","tier":"project","text":"the build uses tsc"}]}' })
  // Refuse registration of just one of the six child tools.
  const originalGet = handle.ctx.get.bind(handle.ctx)
  handle.ctx.get = ((key: string) => {
    if (key !== 'tools') return originalGet(key)
    const tools = originalGet(key) as { register: (definition: { name: string }) => () => void }
    return {
      register: (definition: { name: string }) => {
        if (definition.name === 'memory_status') throw new Error('registry refused')
        return tools.register(definition)
      },
    }
  }) as typeof handle.ctx.get
  const started = await start(handle)
  try {
    handle.emitSession('session-1', routeEvent('deepseek-official', 'deepseek-flash'))
    handle.emitSession('session-1', userEvent('记住我们的构建用 tsc', 1))
    handle.emitSession('session-1', assistantEvent('好。', 2))
    handle.emitStatus('session-1')
    await settle()
    assert.equal(handle.childCalls.length, 0)
    assert.ok(handle.warns.some(message => /not every memory tool registered/.test(message)))
    assert.match(handle.renderSection(), /the build uses tsc/)
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('two sessions with different project directories inject and write their own project memory', async () => {
  const handle = makeCtx()
  const started = await start(handle)
  try {
    const dirA = join(handle.root, 'project-a')
    const dirB = join(handle.root, 'project-b')
    const add = handle.registered.find(tool => (tool as { name: string }).name === 'memory_add') as unknown as {
      execute: (args: Record<string, unknown>, exec: unknown) => Promise<string>
    }
    const ctxA = { agent: { id: 'session-a', session: { header: { cwd: dirA } } } }
    const ctxB = { agent: { id: 'session-b', session: { header: { cwd: dirB } } } }
    await add.execute({ text: 'PROJECT_A_FACT', tier: 'project' }, ctxA)
    await add.execute({ text: 'PROJECT_B_FACT', tier: 'project' }, ctxB)

    const sectionA = handle.renderSection({ session: { id: 'session-a', header: { cwd: dirA } } })
    const sectionB = handle.renderSection({ session: { id: 'session-b', header: { cwd: dirB } } })
    assert.match(sectionA, /PROJECT_A_FACT/)
    assert.doesNotMatch(sectionA, /PROJECT_B_FACT/)
    assert.match(sectionB, /PROJECT_B_FACT/)
    assert.doesNotMatch(sectionB, /PROJECT_A_FACT/)

    // Writing to A again after B's write must not trip MEMORY_STORE_STALE.
    await add.execute({ text: 'PROJECT_A_SECOND', tier: 'project' }, ctxA)
    assert.match(handle.renderSection({ session: { id: 'session-a', header: { cwd: dirA } } }), /PROJECT_A_SECOND/)
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('memory_status reports service reachability', async () => {
  const handle = makeCtx({ omit: ['llm', 'subagents'] })
  const started = await start(handle)
  try {
    const definition = handle.registered.find(tool => tool.name === 'memory_status') as unknown as {
      execute(args: unknown, exec: unknown): Promise<unknown>
    }
    const status = String(await definition.execute({}, undefined))
    assert.match(status, /services: tools=available, systemPrompt=available, llm=unavailable, subagents=unavailable/)
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('synthetic user/message events do not feed the gate or create a turn', async () => {
  const handle = makeCtx()
  const started = await start(handle)
  try {
    handle.emitSession('session-1', routeEvent('deepseek-official', 'deepseek-flash'))
    handle.emitSession('session-1', {
      type: 'user/message',
      seq: 1,
      time: 1,
      data: { content: [{ type: 'text', text: '记住 SYNTHETIC_NOTE' }], source: { kind: 'subagent-settled' } },
    })
    handle.emitSession('session-1', assistantEvent('好。', 2))
    handle.emitStatus('session-1')
    await settle()
    assert.equal(handle.childCalls.length, 0, 'a synthetic settlement notice must not trigger consolidation')
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('turn/start keeps an in-turn steer message in the same capture', async () => {
  const handle = makeCtx()
  const started = await start(handle)
  try {
    handle.emitSession('session-1', routeEvent('deepseek-official', 'deepseek-flash'))
    handle.emitSession('session-1', { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } })
    handle.emitSession('session-1', userEvent('记住 FIRST_STEER_TEXT', 1))
    handle.emitSession('session-1', assistantEvent('好。', 2))
    handle.emitSession('session-1', userEvent('另外 SECOND_STEER_TEXT', 3))
    handle.emitStatus('session-1')
    await settle()
    assert.equal(handle.childCalls.length, 1)
    const promptText = (handle.childCalls[0]!.prompt as { text: string }[])[0]!.text
    assert.match(promptText, /FIRST_STEER_TEXT/)
    assert.match(promptText, /SECOND_STEER_TEXT/)
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})

test('synthetic messages cannot authorize or wipe a destructive confirmation', async () => {
  const handle = makeCtx()
  const started = await start(handle, configFixture({ requireConfirmation: true }))
  try {
    const add = handle.registered.find(tool => tool.name === 'memory_add') as unknown as {
      execute(args: unknown, exec: unknown): Promise<unknown>
    }
    const remove = handle.registered.find(tool => tool.name === 'memory_delete') as unknown as {
      execute(args: unknown, exec: unknown): Promise<unknown>
    }
    const exec = { agent: { id: 'session-1' } }
    const stored = String(await add.execute({ text: 'a card the user must confirm', tier: 'user' }, exec))
    const id = /Stored (m[0-9a-f]+)/.exec(stored)![1]!
    const first = await remove.execute({ id, tier: 'user' }, exec).catch((caught: unknown) => caught)
    assert.ok(first instanceof Error && 'code' in first && (first as { code: string }).code === 'MEMORY_CONFIRMATION_REQUIRED')
    const code = /confirmation code: ([A-F0-9-]+)/.exec(first.message)![1]!

    handle.emitSession('session-1', {
      type: 'user/message',
      seq: 1,
      time: 1,
      data: { content: [{ type: 'text', text: `confirm ${code}` }], source: { kind: 'subagent-settled' } },
    })
    const fromSynthetic = await remove.execute({ id, tier: 'user' }, exec).catch((caught: unknown) => caught)
    assert.ok(fromSynthetic instanceof MemoryError && fromSynthetic.code === 'MEMORY_CONFIRMATION_REQUIRED',
      'a subagent settlement notice carrying the code must not authorize deletion')
    const afterSynthetic = /confirmation code: ([A-F0-9-]+)/.exec(fromSynthetic.message)![1]!
    assert.equal(afterSynthetic, code, 'the synthetic message must not invalidate the pending code')

    handle.emitSession('session-1', userEvent(`confirm ${code}`, 2))
    handle.emitSession('session-1', {
      type: 'user/message',
      seq: 3,
      time: 3,
      data: { content: [{ type: 'text', text: 'agent-message noise' }], source: { kind: 'agent-message' } },
    })
    await remove.execute({ id, tier: 'user' }, exec)
  } finally { started.restore(); started.dispose(); handle.cleanup() }
})
