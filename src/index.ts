/**
 * Plugin entry point.
 *
 * Shape follows the harness convention for a namespace plugin: named `name`,
 * `inject`, and `apply` exports, no default export.
 *
 * ## `inject` is a hard dependency list in Cordis
 *
 * In Cordis 4.3 `inject` names services the plugin *requires*: while any is
 * unavailable the plugin stays PENDING and does not run `apply`. `ctx.get(name)`
 * only returns implementations whose provider fiber is already ACTIVE, so
 * reading required services at apply time without declaring them made the
 * plugin look healthy while registering nothing. This plugin therefore requires
 * `tools` and `systemPrompt` in `inject`; both are core DSH 0.4 services.
 * `llm` and `subagents` stay optional and are resolved at each consolidation
 * call site, so a late or reloaded provider recovers automatically and missing
 * ones degrade only consolidation.
 *
 * @module deepseek-memory
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { LlmRuntime, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
// `node:path` (not `node:path/win32`): the win32 module builds backslash paths
// on every platform, so on Linux/macOS it would silently scatter the user tier
// into a relative directory named like `\home\<user>\.dsh`. The win32-only
// environment candidates (USERPROFILE, HOMEDRIVE/HOMEPATH) simply never match
// on POSIX, which is the correct outcome there.
import { randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join } from 'node:path'
import { resolveConfig, type MemoryConfig } from './config.ts'
import { consolidateTurn, type TurnCapture } from './consolidate.ts'
import { createMemoryUserMessage } from './message.ts'
import { isAbsolutePathForPlatform } from './path-guard.ts'
import { renderInjection } from './injection.ts'
import { MEMORY_SECTION, MEMORY_SECTION_ORDER } from './prompt.ts'
import { maybeAutoSnapshot } from './snapshot.ts'
import { MemoryRuntime } from './runtime.ts'
import { MemoryError } from './store.ts'
import { canNarrowChildren, MEMORY_TOOL_NAMES, narrowConsolidatorChild, type ChildRegistry, type SubagentConsolidator } from './subagent.ts'
import { createMemoryTools } from './tools.ts'

/** Environment variable naming the harness home that holds the user tier. */
const DSH_HOME = 'DSH_HOME'

/** Directory name of the harness home, used when deriving a home from the OS. */
const DSH_DIR_NAME = '.dsh'

/**
 * Plugin name, used for logs and for the injected source marker.
 */
export const name = 'memory'

/**
 * Services Cordis must have ACTIVE before this plugin loads.
 *
 * `tools` and `systemPrompt` are required: without them the plugin cannot
 * register the memory tools or the memory prompt section. Cordis keeps the
 * fiber PENDING while either provider is unavailable. `llm` and `subagents`
 * stay optional and are resolved at each consolidation call site.
 */
export const inject: string[] = ['tools', 'systemPrompt']

/** Per-session turn capture, accumulated from `session/event`. */
interface TurnState {
  /** The turn currently being assembled. */
  user: string[]
  assistant: string[]
  /**
   * Closed turns since the last consolidator run on this session — the
   * run-interval guard. Counted up when a turn closes (a new user message
   * arrives with assistant text pending) and reset to zero when a run starts,
   * so `minTurnsBetweenRuns` is a true interval rather than an ever-growing
   * session total.
   */
  turnsSinceRun: number
  /** Whether the first consolidator run has happened on this session. */
  hasRun: boolean
  /**
   * Whether the current capture has already been fed to a consolidator run.
   * A turn's capture is folded away only by the next turn's opening user
   * message; without this flag a second `idle` for the same turn would run
   * the consolidator twice on identical text.
   */
  consumed: boolean
  /** Whether a consolidation is in flight, so one session cannot stack runs. */
  running: boolean
  /** A closed turn arrived while a run was in flight and must be reconsidered. */
  pending: boolean
  /** The session's recorded project directory. */
  cwd: string | undefined
  /** Latest live agent for this session, used when a pending turn is retried. */
  agent: Agent | undefined
  /** The session's own model route, learned from its logged request headers. */
  route: { provider: string; model: string } | undefined
  /**
   * Whether this session has emitted explicit `turn/start` events. When it has,
   * turn boundaries come from those events instead of guessing from assistant
   * text having appeared, so an in-turn steer message never resets the capture.
   */
  turnMarked: boolean
}

/** The label shown as the tier heading in the injected prompt section. */
/** Pull plain text out of a message's content blocks, ignoring reasoning and non-text. */
function textBlocks(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (block === null || typeof block !== 'object') return ''
      const typed = block as { type?: unknown; text?: unknown }
      return typed.type === 'text' && typeof typed.text === 'string' ? typed.text : ''
    })
    .filter(part => part !== '')
    .join('\n')
}

/** Read a message's producer source, when the host supplies one. */
function messageSource(data: unknown): { kind: string | undefined; form: string | undefined } {
  if (data === null || typeof data !== 'object') return { kind: undefined, form: undefined }
  const source = (data as { source?: unknown }).source
  if (source === null || typeof source !== 'object') return { kind: undefined, form: undefined }
  const typed = source as { kind?: unknown; form?: unknown }
  return {
    kind: typeof typed.kind === 'string' ? typed.kind : undefined,
    form: typeof typed.form === 'string' ? typed.form : undefined,
  }
}

/**
 * Whether a `user/message` event was written by the human user themselves.
 *
 * `user/message` carries both real prompts and synthetic context injected by
 * `agent.inject()`, subagent settlement notices, and inter-agent messages; only
 * `source.kind === 'user'` is the person. Missing source defaults to synthetic
 * so an unknown producer can never authorize a destructive operation.
 */
function isHumanUserMessage(data: unknown): boolean {
  const { kind, form } = messageSource(data)
  if (kind !== 'user') return false
  return form !== 'notice' && form !== 'relay'
}

/** Read one session event's contribution to the turn capture. */
function eventText(event: unknown): { role: 'user' | 'assistant'; text: string; humanUser: boolean } | undefined {
  if (event === null || typeof event !== 'object') return undefined
  const typed = event as { type?: unknown; data?: unknown }
  const data = (typed.data ?? {}) as { content?: unknown; message?: { content?: unknown } }
  if (typed.type === 'user/message') {
    const text = textBlocks(data.content)
    return text === '' ? undefined : { role: 'user', text, humanUser: isHumanUserMessage(data) }
  }
  if (typed.type === 'assistant/message') {
    // A cancelled turn finalizes a partial prefix with `interrupted: true`.
    // That half-reply is not a settled fact and must not be consolidated.
    if ((data as { interrupted?: unknown }).interrupted === true) return undefined
    const text = textBlocks(data.message?.content)
    return text === '' ? undefined : { role: 'assistant', text, humanUser: false }
  }
  return undefined
}

/** Whether a session header classifies this session as a subagent child. */
function isSubagentSession(session: unknown): boolean {
  if (session === null || typeof session !== 'object') return false
  const header = (session as { header?: { origin?: unknown } }).header
  return header?.origin === 'subagent'
}

/** Whether an agent's session is a subagent child. */
function isSubagentAgent(agent: unknown): boolean {
  if (agent === null || typeof agent !== 'object') return false
  const session = (agent as { session?: unknown }).session
  return isSubagentSession(session)
}

/** The project directory recorded on an agent's session, when present. */
function readAgentCwd(agent: unknown): string | undefined {
  if (agent === null || typeof agent !== 'object') return undefined
  return readSessionCwd((agent as { session?: unknown }).session)
}

/** Whether a session event is the host's explicit turn boundary marker. */
function isTurnStartEvent(event: unknown): boolean {
  if (event === null || typeof event !== 'object') return false
  const typed = event as { type?: unknown; data?: unknown }
  if (typed.type !== 'turn/start') return false
  return typed.data !== null && typeof typed.data === 'object'
}

/**
 * Learn the session's own model route from its logged request events.
 *
 * Reusing the session's route is the only defensible choice for the consolidator:
 * it is the model the user already selected for this conversation, it needs no
 * extra configuration, and it cannot silently call something they did not
 * choose. Two event types can carry it, and both are read because either may be
 * absent depending on how the request was assembled.
 */
function routeFromEvent(event: unknown): { provider: string; model: string } | undefined {
  if (event === null || typeof event !== 'object') return undefined
  const typed = event as { type?: unknown; data?: Record<string, unknown> }
  const data = typed.data
  if (data === undefined) return undefined

  if (typed.type === 'request/header') {
    const config = (data['header'] as { config?: Record<string, unknown> } | undefined)?.config
    const provider = config?.['provider']
    const model = config?.['model']
    if (typeof provider === 'string' && typeof model === 'string') return { provider, model }
    return undefined
  }
  if (typed.type === 'request/context') {
    const provider = data['provider']
    const model = data['model']
    if (typeof provider === 'string' && typeof model === 'string') return { provider, model }
    return undefined
  }
  return undefined
}

/**
 * Apply the plugin.
 * @param ctx - the plugin context.
 * @param rawConfig - configuration validated by {@link Config}.
 * @returns the disposer, called by the loader on unload.
 */
export function apply(ctx: Context, rawConfig?: unknown): () => void {
  const config: MemoryConfig = resolveConfig(rawConfig)

  // Every login path goes through these, so a context whose service store throws
  // can never take the plugin — or the shell's plugin load — down with it.
  const safeGet = <T>(key: string): T | undefined => {
    try {
      return ctx.get(key) as T | undefined
    } catch (error) {
      console.warn(`[memory] could not read service "${key}": ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }
  const log = (message: string): void => {
    try { ctx.logger?.('memory').info(message) } catch { /* logging must never throw */ }
  }
  const warn = (message: string): void => {
    try { ctx.logger?.('memory').warn(message) } catch {
      try { console.warn(`[memory] ${message}`) } catch { /* nothing left to do */ }
    }
  }
  /**
   * Run one registration step, containing its failure.
   *
   * A registry or event bus is free to reject a registration, and none of those
   * refusals should cost the plugin its other capabilities — or, worse, escape
   * into the shell's plugin load.
   */
  const register = (what: string, step: () => unknown): boolean => {
    try {
      step()
      return true
    } catch (error) {
      warn(`${what} could not be registered: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  /** Host-provided project directory; sessions supply their own header cwd per operation. */
  const hostCwd = resolveCwd(safeGet, warn)

  const homeResolution = resolveDshHome(safeGet, warn)
  const runtime = new MemoryRuntime(config, homeResolution.home, () => hostCwd)

  // Slow-drift safety net: a daily snapshot when none exists today, a weekly
  // when none exists this week. Runs at load, never blocks it: snapshot trouble
  // is logged, not fatal.
  try {
    const created = maybeAutoSnapshot(runtime)
    for (const meta of created) log(`snapshot ${meta.id} (${meta.kind}) created at load`)
  } catch (error) {
    warn(`snapshot maintenance at load failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  const turns = new Map<string, TurnState>()
  const warnedRelativeCwd = new Set<string>()
  let disposed = false
  const lifetime = new AbortController()
  /** Ids reserved for consolidation children, kept until the child run settles. */
  const consolidatorIds = new Set<string>()

  /**
   * Consolidation children currently being started, keyed by the child id we
   * reserved. DSH 0.4's subagent API no longer accepts per-request
   * `toolFilter`/`persona`, so the plugin narrows its own child through the
   * serial `agent/created` event: it identifies the child by this reserved id,
   * then restricts its tools and shadows the deployment persona in the child's
   * own scope before the child's first prompt assembly.
   */
  const pendingChildren = new Map<string, { narrowed: boolean; canceled: boolean }>()
  /**
   * Canceled child ids kept as tombstones for a bounded grace period after the
   * reservation is released. A late `agent/created` for one of these is still
   * rejected fail-closed instead of publishing an un-narrowed child.
   */
  const canceledChildren = new Map<string, number>()
  const CANCELED_CHILD_TOMBSTONE_MS = 10 * 60_000
  const pruneCanceledChildren = (): void => {
    const cutoff = Date.now() - CANCELED_CHILD_TOMBSTONE_MS
    for (const [id, canceledAt] of canceledChildren) {
      if (canceledAt < cutoff) canceledChildren.delete(id)
    }
  }
  const childRegistry: ChildRegistry = {
    reserve() {
      pruneCanceledChildren()
      const id = randomUUID()
      const record = { narrowed: false, canceled: false }
      pendingChildren.set(id, record)
      consolidatorIds.add(id)
      return {
        id,
        markNarrowed: () => { record.narrowed = true },
        isNarrowed: () => record.narrowed,
        cancel: () => {
          record.canceled = true
          canceledChildren.set(id, Date.now())
        },
        release: () => {
          pendingChildren.delete(id)
          consolidatorIds.delete(id)
        },
      }
    },
  }

  const turnState = (sessionId: string): TurnState => {
    const existing = turns.get(sessionId)
    if (existing !== undefined) return existing
    const created: TurnState = {
      user: [],
      assistant: [],
      turnsSinceRun: 0,
      hasRun: false,
      consumed: false,
      running: false,
      pending: false,
      cwd: undefined,
      agent: undefined,
      route: undefined,
      turnMarked: false,
    }
    turns.set(sessionId, created)
    return created
  }

  /* ------------------------------------------------------------- injection */

  const systemPrompt = safeGet<SystemPrompt>('systemPrompt')
  if (systemPrompt === undefined || systemPrompt === null) {
    warn('systemPrompt service is absent: memory will not be injected')
  } else {
    // `text` as a provider is the point: the section is recomputed at every
    // assembly, so a memory written a second ago is visible on the next request
    // and no stale copy accumulates in session history.
    register('prompt section', () => ctx.effect(() => systemPrompt.section({
      name: MEMORY_SECTION,
      order: MEMORY_SECTION_ORDER,
      interpolate: false,
      text: (context?: { session?: { id?: unknown; header?: { cwd?: unknown } } }) => {
        if (disposed) return ''
        try {
          const sessionId = typeof context?.session?.id === 'string' ? context.session.id : undefined
          const fromSession = readSessionCwd(context?.session)
          const projectDir = fromSession ?? (sessionId === undefined ? undefined : turns.get(sessionId)?.cwd) ?? hostCwd
          // Resolve scope precedence before rendering: imported, superseded,
          // archived, scope-violating, and out-of-subject personal-topic cards
          // must stay out of the prompt; the project directory basename is the
          // one subject the plugin can establish without asking the user.
          return renderInjection(runtime, projectDir, config.injectChars).rendered.text
        } catch (error) {
          // A broken store must not break the request. The tools report the
          // detail; the prompt just goes without memory this once.
          warn(`memory injection skipped: ${error instanceof Error ? error.message : String(error)}`)
          return ''
        }
      },
    }), 'deepseek-memory: prompt section'))
  }

  /* ----------------------------------------------------------------- tools */

  const tools = safeGet<{ register(definition: unknown): () => void }>('tools')
  const registeredToolNames = new Set<string>()
  if (config.tools && (tools === undefined || tools === null)) {
    warn('tools service is absent: memory tools are not registered')
  } else if (config.tools && tools !== undefined && tools !== null) {
    // Registration is per tool and independently contained: a registry that
    // refuses one definition must not cost the plugin its other tools. A failure
    // here also must not stop injection, which needs no tool registry.
    try {
      const definitions = createMemoryTools(runtime, {
        homeSource: homeResolution.source,
        home: homeResolution.home,
        projectDir: hostCwd,
        services: () => ({
          tools: safeGet('tools') !== undefined,
          systemPrompt: safeGet<SystemPrompt>('systemPrompt') !== undefined,
          llm: currentLlm() !== undefined,
          subagents: currentSubagents() !== undefined,
        }),
      })
      for (const definition of definitions) {
        const ok = register(`tool ${definition.name}`, () => ctx.effect(
          () => tools.register(definition),
          `deepseek-memory: tool ${definition.name}`,
        ))
        if (ok) registeredToolNames.add(definition.name)
      }
      log(`registered ${registeredToolNames.size} memory tool(s)`)
    } catch (error: unknown) {
      warn(`memory tools could not be prepared: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const childToolsReady = config.tools && MEMORY_TOOL_NAMES.every(name => registeredToolNames.has(name))
  if (config.consolidation !== 'off' && config.tools && !childToolsReady) {
    warn('not every memory tool registered; consolidation will use the direct model path instead of a child agent')
  }

  /* -------------------------------------------------------- turn lifecycle */

  register('session listener', () => ctx.on('session/event', (...args: unknown[]) => {
    if (disposed) return
    const [session, event] = args as [{ id?: unknown; header?: { cwd?: unknown } } | undefined, unknown]
    const sessionId = typeof session?.id === 'string' ? session.id : undefined
    if (sessionId === undefined) return
    // Never capture our own consolidation child's turn: its prompt contains the
    // parent transcript, so treating it as a normal turn would recursively start
    // another consolidator. The id check covers the reservation lifetime and the
    // header check covers subagent sessions from other sources.
    if (consolidatorIds.has(sessionId) || isSubagentSession(session)) return
    const state = turnState(sessionId)
    const rawSessionCwd = readRawSessionCwd(session)
    const sessionCwd = readSessionCwd(session)
    if (rawSessionCwd !== undefined && sessionCwd === undefined && !warnedRelativeCwd.has(sessionId)) {
      warnedRelativeCwd.add(sessionId)
      warn(`session ${sessionId} header.cwd "${rawSessionCwd}" is not an absolute path on this platform; ignoring it for the project memory tier`)
    }
    if (sessionCwd !== undefined && sessionCwd !== state.cwd) {
      state.cwd = sessionCwd
      log(`session ${sessionId} project memory tier tracks ${sessionCwd}`)
    }
    const route = routeFromEvent(event)
    if (route !== undefined) {
      state.route = route
      return
    }
    if (isTurnStartEvent(event)) {
      // The host tells us where a turn begins, so a mid-turn steer message after
      // assistant text does not look like a new turn. Close the previous capture
      // exactly as the old heuristic did, then start empty.
      if (state.user.length > 0) {
        if (state.assistant.length > 0 || state.consumed) state.turnsSinceRun += 1
        state.user = []
        state.assistant = []
        state.consumed = false
      }
      state.turnMarked = true
      return
    }
    const contribution = eventText(event)
    if (contribution === undefined) return
    if (contribution.role === 'user') {
      // Synthetic user/message events (agent.inject notices, subagent
      // settlement relays, inter-agent messages) are not the user's own words:
      // they must not feed the gate, turn capture, or destructive confirmation.
      if (!contribution.humanUser) return
      // Fallback for hosts that send no turn/start events: a new turn begins
      // once the previous one has assistant output or has already been consumed.
      if (!state.turnMarked && state.user.length > 0 && (state.assistant.length > 0 || state.consumed)) {
        state.turnsSinceRun += 1
        state.user = []
        state.assistant = []
        state.consumed = false
      }
      state.user.push(contribution.text)
      // Confirmation checks only the latest human user message, never
      // accumulated older turns; the turn capture keeps the full list for the gate.
      runtime.noteSessionUserTexts(sessionId, [contribution.text])
    } else {
      state.assistant.push(contribution.text)
    }
  }))

  /** Optional model service, read at each consolidation call so late providers work. */
  const currentLlm = (): LlmRuntime | undefined => {
    const value = safeGet<LlmRuntime>('llm')
    return value === null ? undefined : value
  }
  /** Optional subagent service, read at each consolidation call so late providers work. */
  const currentSubagents = (): SubagentConsolidator | undefined => {
    const value = safeGet<SubagentConsolidator>('subagents')
    return value === null ? undefined : value
  }

  let lastSubagents: SubagentConsolidator | undefined
  let childUnavailableProvider: string | undefined
  const observeSubagents = (): SubagentConsolidator | undefined => {
    const current = currentSubagents()
    if (current !== lastSubagents) {
      lastSubagents = current
      // A reloaded provider gets a fresh chance to run the child path.
      childUnavailableProvider = undefined
    }
    return current
  }

  const initialLlm = currentLlm()
  if (config.consolidation !== 'off' && initialLlm === undefined) {
    warn('llm service is absent at load: the fallback consolidation path will resolve it again when available')
  }
  const initialSubagents = observeSubagents()
  if (config.consolidation !== 'off' && initialSubagents === undefined) {
    warn('subagents service is absent at load: consolidation will resolve it again and otherwise fall back to a direct model request')
  }
  // A host that exposes no `startActivation()` (DSH 0.4's entry point), or
  // whose configured provider is non-local, cannot run a narrowed child; say so
  // once at load and use the tool-less direct model path instead.
  const providerCanRunChild = initialSubagents !== undefined
    && canNarrowChildren(initialSubagents, config.consolidationSubagentProvider)
  if (config.consolidation !== 'off' && initialSubagents !== undefined && !providerCanRunChild) {
    warn(`subagent provider "${config.consolidationSubagentProvider}" is unavailable or not a local continuable provider; consolidation uses the direct model path (when a model route is configured or learned)`)
  }
  const fallbackWillBeUsed = !providerCanRunChild || !childToolsReady
  if (config.consolidation !== 'off' && fallbackWillBeUsed && initialLlm !== undefined && config.consolidationRouteProvider === undefined) {
    warn('no explicit consolidation model route is configured; the direct path requires a session request route to be learned first')
  }

  const childEligible = (subagents: SubagentConsolidator | undefined = observeSubagents()): boolean => {
    if (config.consolidation === 'off' || !childToolsReady) return false
    if (subagents === undefined) return false
    if (childUnavailableProvider === config.consolidationSubagentProvider) return false
    return canNarrowChildren(subagents, config.consolidationSubagentProvider)
  }

  // Narrow the plugin's own consolidation child before publication completes.
  // The event is serial and awaited by the agent factory, so a throw here
  // rejects child creation (fail closed) rather than running un-narrowed.
  register('agent-created listener', () => ctx.on('agent/created', (...args: unknown[]): undefined => {
    if (disposed) return undefined
    const [payload] = args as [{ agent?: { id?: unknown; ctx?: unknown; session?: { header?: { cwd?: unknown } } } } | undefined]
    const agent = payload?.agent
    const id = typeof agent?.id === 'string' ? agent.id : undefined
    if (agent === undefined || id === undefined) return undefined
    const record = pendingChildren.get(id)
    if (record !== undefined) {
      if (record.canceled) {
        throw new Error('MEMORY_CHILD_UNAVAILABLE: the consolidation child activation was cancelled before it was published')
      }
      narrowConsolidatorChild(agent)
      record.narrowed = true
      return undefined
    }
    if (canceledChildren.has(id)) {
      canceledChildren.delete(id)
      throw new Error('MEMORY_CHILD_UNAVAILABLE: the consolidation child activation was cancelled before it was published')
    }
    const existing = turns.get(id)
    if (existing !== undefined) {
      const cwd = readAgentCwd(agent)
      if (cwd !== undefined) existing.cwd = cwd
      existing.agent = agent as Agent
    }
    return undefined
  }))

  register('agent-disposed listener', () => ctx.on('agent/disposed', (...args: unknown[]) => {
    const [payload] = args as [{ agent?: { id?: unknown } } | undefined]
    const id = payload?.agent?.id
    if (typeof id === 'string') {
      turns.delete(id)
      warnedRelativeCwd.delete(id)
      runtime.clearSessionUserTexts(id)
    }
  }))

  const maybeConsolidate = (sessionId: string, agent: Agent | undefined): void => {
    if (disposed) return
    const turn = turns.get(sessionId)
    if (turn === undefined) return
    if (turn.running) {
      if (turn.user.length > 0 && !turn.consumed) turn.pending = true
      return
    }
    if (turn.user.length === 0 || turn.consumed) return
    // The first run is allowed to happen immediately; after that, at least
    // `minTurnsBetweenRuns` closed turns must pass between two runs. Counting
    // turns *since the last run* — rather than a session-lifetime total — is
    // what makes the configured interval actually hold.
    if (turn.hasRun && turn.turnsSinceRun < config.minTurnsBetweenRuns) return

    const capture: TurnCapture = { userTexts: [...turn.user], assistantTexts: [...turn.assistant] }
    turn.consumed = true
    turn.running = true
    turn.hasRun = true
    turn.turnsSinceRun = 0
    if (agent !== undefined) turn.agent = agent
    const projectDir = turn.cwd ?? readAgentCwd(agent) ?? hostCwd

    const llm = currentLlm()
    const subagents = observeSubagents()
    const useChild = childEligible(subagents) && agent !== undefined && subagents !== undefined
    void consolidateTurn({
      runtime,
      config,
      llm,
      // An explicit pin wins; otherwise the session's own learned route is used,
      // so the direct path calls the model the user already chose here. The child
      // path needs no route at all: the child inherits the parent's.
      model: resolveModel(config, turn.route),
      toUserMessages: (texts: readonly string[]): readonly UserMessage[] =>
        texts.map(text => createMemoryUserMessage(text)),
      log,
      warn,
      signal: lifetime.signal,
      projectDir,
      onChildUnavailable: () => { childUnavailableProvider = config.consolidationSubagentProvider },
      // Present only when the deployment mounts a usable subagent provider and
      // all memory tools registered; otherwise use the direct model path.
      ...(useChild ? {
        child: {
          subagents: subagents!,
          provider: config.consolidationSubagentProvider,
          parent: agent!,
          timeoutMs: config.consolidationTimeoutMs,
          registry: childRegistry,
        },
      } : {}),
    }, capture)
      .catch((error: unknown) => {
        warn(`consolidation crashed: ${error instanceof Error ? error.message : String(error)}`)
      })
      .finally(() => {
        turn.running = false
        if (disposed) return
        if (turn.pending) {
          turn.pending = false
          maybeConsolidate(sessionId, turn.agent ?? agent)
        }
      })
  }

  // `agent/status` -> idle is an emit, so this listener is never awaited: the
  // turn is already closed and the next one is not waiting on memory work.
  register('status listener', () => ctx.on('agent/status', (...args: unknown[]) => {
    if (disposed) return
    try {
      const [payload] = args as [{ agent?: { id?: unknown }; status?: unknown } | undefined]
      // DSH 0.4 emits agent/status on both idle -> running and running -> idle.
      // Consolidate only after the turn has closed; ignore running transitions.
      if (payload?.status !== undefined && payload.status !== 'idle') return
      const agent = payload?.agent as Agent | undefined
      const sessionId = typeof agent?.id === 'string' ? agent.id : undefined
      if (agent === undefined || sessionId === undefined) return
      if (consolidatorIds.has(sessionId) || isSubagentAgent(agent)) return
      const turn = turns.get(sessionId)
      if (turn === undefined) return
      turn.agent = agent
      const cwd = readAgentCwd(agent)
      if (cwd !== undefined && turn.cwd === undefined) turn.cwd = cwd
      maybeConsolidate(sessionId, agent)
    } catch (error) {
      warn(`consolidation trigger failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }))

  log(`loaded (project=${runtime.enabledTiers(hostCwd).includes('project')}, user=${runtime.enabledTiers(hostCwd).includes('user')}, consolidation=${config.consolidation})`)

  return () => {
    disposed = true
    lifetime.abort()
    turns.clear()
    warnedRelativeCwd.clear()
    pendingChildren.clear()
    consolidatorIds.clear()
    canceledChildren.clear()
    runtime.disarmAllMutationBudgets()
    runtime.clearSessionUserTexts()
  }
}

/**
 * Where the harness home came from, for the load log and `memory_status`.
 *
 * Reported rather than silent because the tier's availability is otherwise
 * invisible: a disabled user tier looks exactly like an empty one, and on the
 * packaged desktop app that is precisely what happened.
 */
export type HomeSource =
  | 'DSH_HOME'
  | 'dshHome service'
  | 'DSH_PROFILE_DIR parent'
  | 'USERPROFILE/.dsh'
  | 'HOMEDRIVE+HOMEPATH/.dsh'
  | 'unset'

/**
 * Whether a `USERPROFILE` / `HOMEDRIVE`+`HOMEPATH` candidate may supply the
 * home on this platform.
 *
 * On Windows the candidate must be drive-absolute (`C:\...` or `C:/...`):
 * `path.win32.isAbsolute('/home/x')` is also true, because Windows treats a
 * leading separator as root-relative to the current drive — so `isAbsolute`
 * alone would accept a POSIX-shaped value and `join` would nest the memory
 * directory at `\home\x\.dsh` under the working directory. On POSIX the
 * candidate must be absolute under POSIX rules, which the Windows shapes
 * (`C:\Users\x`) never are, so a leaked Windows value is skipped there too.
 */
function isAbsoluteOnCurrentPlatform(candidate: string): boolean {
  return isAbsolutePathForPlatform(candidate)
}

/**
 * The environment lookup the home resolver performs, as a pure function of an
 * environment map.
 *
 * Split out from {@link resolveDshHome} so it can be tested without mutating
 * `process.env`: the test runner executes files concurrently in one process, and a
 * test that edits global state can be observed by an unrelated file mid-flight.
 * That is exactly what happened here, so the seam is deliberate.
 *
 * @param env - the environment to read, or undefined when there is none.
 * @returns the home and which candidate supplied it; `unset` when nothing did.
 */
export function resolveHomeFromEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
): { home: string | undefined; source: HomeSource } {
  if (env === undefined) return { home: undefined, source: 'unset' }

  const fromEnv = env[DSH_HOME]
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '' && isAbsoluteOnCurrentPlatform(fromEnv.trim())) {
    return { home: fromEnv.trim(), source: 'DSH_HOME' }
  }
  // The app publishes where its profile lives: `<home>/profiles/<name>`, so the
  // harness home is two levels up, not one.
  const profileDir = env['DSH_PROFILE_DIR']
  if (typeof profileDir === 'string' && profileDir.trim() !== '' && isAbsolute(profileDir.trim())) {
    const parent = dirname(dirname(profileDir.trim()))
    if (parent !== '' && parent !== profileDir.trim()) return { home: parent, source: 'DSH_PROFILE_DIR parent' }
  }
  // Windows-only variables. They are not expected on POSIX, but when they do
  // appear there (Wine, a cross-compiled host, a manually exported shell),
  // their values are Windows-shaped — `C:\Users\x` parses as one relative
  // directory name under `node:path`, silently nesting the memory directory
  // somewhere harmless-looking but wrong. Only a candidate that resolves to
  // an absolute path on the *current* platform is trusted.
  //
  // The platform check is deliberately stricter than `isAbsolute` alone:
  // `path.win32.isAbsolute('/home/x')` is true (a root-relative path is
  // absolute on Windows), which would let a POSIX-shaped value through on
  // Windows and produce `\\home\\x\\.dsh` next to the working directory.
  // A drive-letter root is the only Windows shape these variables may carry.
  const userProfile = env['USERPROFILE']
  if (typeof userProfile === 'string' && userProfile.trim() !== '' && isAbsoluteOnCurrentPlatform(userProfile.trim())) {
    return { home: join(userProfile.trim(), DSH_DIR_NAME), source: 'USERPROFILE/.dsh' }
  }
  const drive = env['HOMEDRIVE']
  const path = env['HOMEPATH']
  if (typeof drive === 'string' && drive.trim() !== '' && typeof path === 'string' && path.trim() !== '') {
    const windowsHome = `${drive.trim()}${path.trim()}`
    if (isAbsoluteOnCurrentPlatform(windowsHome)) return { home: join(windowsHome, DSH_DIR_NAME), source: 'HOMEDRIVE+HOMEPATH/.dsh' }
  }
  return { home: undefined, source: 'unset' }
}

/**
 * Resolve the harness home from an environment map and a service lookup.
 *
 * Pure, so both sources can be asserted directly. `resolveDshHome` is the
 * production wrapper that supplies the real ones.
 *
 * @param env - the environment to read, or undefined when there is none.
 * @param serviceHome - the `dshHome` service value, if the host publishes one.
 */
export function resolveHome(
  env: Readonly<Record<string, string | undefined>> | undefined,
  serviceHome: string | undefined,
): { home: string | undefined; source: HomeSource } {
  const fromEnv = resolveHomeFromEnv(env)
  if (fromEnv.home !== undefined) return fromEnv
  if (typeof serviceHome === 'string' && serviceHome.trim() !== '' && isAbsoluteOnCurrentPlatform(serviceHome.trim())) {
    return { home: serviceHome.trim(), source: 'dshHome service' }
  }
  return { home: undefined, source: 'unset' }
}

/**
 * Read the harness home the user tier lives under.
 *
 * The candidates are ordered by how directly each names the harness home, and the
 * one actually used is reported so a deployment can see why a tier is on or off.
 *
 * `undefined` disables the user tier. It deliberately does **not** fall back to
 * the process working directory: that would scatter standing personal facts into
 * whatever directory the host happened to start in, and inside a plugin's own
 * repository it could commit them. A tier with no established home is a tier that
 * stays off.
 *
 * The later candidates exist because the desktop app's host process does not carry
 * `DSH_HOME` — measured: the tool reported the user tier as absent while a
 * sandboxed shell spawned from the same application had the variable set, so it is
 * injected into shells rather than present at the host's own startup. `USERPROFILE`
 * is the standard Windows home and `.dsh` is the harness's documented directory
 * name, so the derived path matches an unmodified installation.
 */
export function resolveDshHome(
  safeGet: <T>(key: string) => T | undefined,
  warn?: (message: string) => void,
): { home: string | undefined; source: HomeSource } {
  const env = typeof process === 'undefined' ? undefined : process.env
  const serviceHome = safeGet<string>('dshHome')
  if (warn !== undefined) {
    const fromEnv = env?.[DSH_HOME]
    if (typeof fromEnv === 'string' && fromEnv.trim() !== '' && !isAbsoluteOnCurrentPlatform(fromEnv.trim())) {
      warn(`DSH_HOME "${fromEnv.trim()}" is not an absolute path on this platform; ignoring it for the user memory tier`)
    }
    if (typeof serviceHome === 'string' && serviceHome.trim() !== '' && !isAbsoluteOnCurrentPlatform(serviceHome.trim())) {
      warn(`dshHome service path "${serviceHome.trim()}" is not an absolute path on this platform; ignoring it for the user memory tier`)
    }
  }
  return resolveHome(env, serviceHome)
}

/**
 * Read the project directory the session itself records.
 *
 * This is the authoritative source, and it was measured on a live host rather
 * than assumed: the object passed to `session/event` carries a `header` with
 * `{ createdAt, cwd, id, isSeeded, version }`, so `header.cwd` is the session's
 * own validated absolute project directory — the same value the harness writes
 * into the session log.
 *
 * It is also the only source that is always right. `ctx.get('cwd')` is not a
 * service on any host measured (it returns `undefined` even with services
 * injected, so the lookup was dead code), and `process.cwd()` is a property of how
 * the host was *launched*, not of the project: the same installed application
 * produced `D:\WSL\DSH Workspace` on one launch and its own profile directory on
 * another. Trusting it silently wrote project memory into
 * `…\.dsh\profiles\desktop\.dsh-memory\`.
 */
function readRawSessionCwd(session: unknown): string | undefined {
  if (session === null || typeof session !== 'object') return undefined
  const header = (session as { header?: unknown }).header
  if (header === null || typeof header !== 'object') return undefined
  const cwd = (header as { cwd?: unknown }).cwd
  return typeof cwd === 'string' && cwd.trim() !== '' ? cwd.trim() : undefined
}

export function readSessionCwd(session: unknown): string | undefined {
  const cwd = readRawSessionCwd(session)
  return cwd !== undefined && isAbsoluteOnCurrentPlatform(cwd) ? cwd : undefined
}

/**
 * The project directory the project tier lives under.
 *
 * Uses a host-provided `cwd` service when one exists, otherwise waits for the
 * session's own record: {@link readSessionCwd} supplies it once a session event
 * arrives, and the getter reads it on demand. It deliberately never falls back
 * to `process.cwd()`, which describes how the host was launched rather than
 * which project is open.
 *
 * `undefined` disables the project tier entirely, on the same principle as the
 * user tier: a tier whose location cannot be established is a tier that stays off.
 * Writing memory into the wrong tree is worse than not having project memory —
 * the entries are then invisible where they are wanted and misleading where they
 * are found.
 */
export function resolveCwd(
  safeGet: (key: string) => unknown,
  warn?: (message: string) => void,
): string | undefined {
  const fromService = safeGet('cwd')
  if (typeof fromService !== 'string' || fromService.trim() === '') return undefined
  const trimmed = fromService.trim()
  if (!isAbsoluteOnCurrentPlatform(trimmed)) {
    warn?.(`cwd service value "${trimmed}" is not an absolute path on this platform; ignoring it for the project memory tier`)
    return undefined
  }
  return trimmed
}

/**
 * Resolve the **direct fallback** path's model route.
 *
 * An explicit pin wins. Otherwise the session's own logged route is used, which is
 * the honest default: it is the model the user selected for this conversation.
 * When neither exists the fallback is skipped rather than guessing a provider — a
 * wrong guess would either fail on every turn or call a model the user did not
 * choose. The child path needs none of this: the child inherits the parent's.
 */
function resolveModel(
  config: MemoryConfig,
  sessionRoute: { provider: string; model: string } | undefined,
): { provider: string; model: string } | undefined {
  if (config.consolidationRouteProvider !== undefined && config.consolidationRouteModel !== undefined) {
    return { provider: config.consolidationRouteProvider, model: config.consolidationRouteModel }
  }
  return sessionRoute
}

export { MemoryError }
