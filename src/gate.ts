/**
 * The cheap gate that decides whether a closed turn is worth consolidating.
 *
 * The expensive part of memory maintenance is the model call that reads a turn
 * and rewrites the store. Paying it after every turn is faithful but wasteful:
 * most turns contain nothing durable. This gate is a local, allocation-light,
 * fully deterministic scan for the handful of situations that actually change
 * long-term memory, so the model call happens only when it can pay for itself.
 *
 * Being a heuristic, it is deliberately biased toward **under**-triggering: a
 * missed consolidation is repaired by the next related turn, whereas an eager
 * consolidator that runs on chatter eventually starts inventing memories.
 *
 * @module deepseek-memory/gate
 */
import type { UserMessage } from '@deepseek-ai/dsh-llm'

/** One recognized reason a turn may deserve consolidation. */
export interface GateSignal {
  /** Stable discriminant, also used in logs. */
  readonly kind: string
  /** The matched phrase, for explaining the decision. */
  readonly evidence: string
  /** Relative importance; the highest matching signal decides. */
  readonly weight: number
}

/** The gate's verdict for one closed turn. */
export interface GateDecision {
  /** Whether the consolidator should run. */
  readonly run: boolean
  /** Why, best signal first. */
  readonly signals: readonly GateSignal[]
}

/** Messages the gate inspects. Assistant text counts, tool output does not. */
export interface GateInput {
  /** Every user-role message that entered the turn, in order. */
  readonly userMessages: readonly UserMessage[]
  /** The assistant's own final text for the turn, when available. */
  readonly assistantText?: string
}

interface Pattern {
  readonly kind: string
  readonly weight: number
  readonly re: RegExp
}

/**
 * Minimum signal weight required to run consolidation. User-side signals start
 * at 40; assistant-only signals are discounted to 12 or less, so assistant
 * prose alone can never trigger a run.
 */
export const MIN_RUN_WEIGHT = 40

/**
 * Signals that a turn changed durable knowledge.
 *
 * Ordered by weight: an explicit request to remember always wins, then a
 * correction (which must override existing memory), then a standing preference,
 * then a decision, then a constraint or gotcha. Weights are small integers so a
 * single user signal always outranks any amount of assistant prose.
 */
const PATTERNS: readonly Pattern[] = [
  // Explicit instruction to remember — the strongest possible signal.
  { kind: 'explicit-remember', weight: 100, re: /记住|记下来|记一下|别忘了|帮我记住|帮我记下|请记住|请记下|请记得|remember\s+(that|this|my)|make a note|note\s+that|don'?t forget|keep in mind/i },
  // The user is correcting the agent or overriding an earlier belief.
  { kind: 'correction', weight: 80, re: /不对|不是这样|错了|纠正|更正|其实是|我说的是|以后(?:不要|别|不能)|下次别|你搞错|误解/i },
  { kind: 'correction', weight: 80, re: /\b(?:actually,\s+(?:the|i|we|it|that|my|our)\b|correction|i said|not that|that'?s wrong|you misunderstood|instead of|from now on (?:don'?t|do not|use|stop))\b/i },
  // Durable preference or working style.
  { kind: 'preference', weight: 60, re: /我(?:更)?(?:喜欢|偏好|倾向于|习惯|不喜欢|讨厌)|我希望|请(?:尽量|总是|始终|一律|统一)|我们(?:统一|约定)|尽量(?:不要|别)/i },
  { kind: 'preference', weight: 60, re: /\bi (?:prefer|like|dislike|hate|always|never|usually)\b|\balways use\b|\bnever use\b|\bplease always\b/i },
  // Stable identity, location, or profile facts worth remembering.
  { kind: 'identity', weight: 60, re: /我叫|我的名字(?:是|叫)|我来自|我是(?:一名|一个|来自|.{0,12}(?:工程师|开发者|程序员|学生|老师|设计师|产品经理|医生|律师))|我在.{0,24}(?:工作|生活|上学)|我住在|我的(?:时区|职业|角色|邮箱|用户名)(?:是|为|叫)|我用[^。.!?！？]{1,40}(?:而不是|不用|不是)/i },
  { kind: 'identity', weight: 60, re: /\bmy name is\b|\bi live in\b|\bi work (?:at|in|as|for)\b|\bi'?m (?:a|an|from|based in)\b|\bi am (?:a|an|from|based in)\b|\bmy (?:timezone|time zone|role|job|username|email) is\b|\bi (?:always|usually|normally) use\b|\bi (?:default to|stick to)\b|\bi use [^.!?;]{1,60},\s*not\b/i },
  // Tool/language use stated as personal practice, not a transient task action.
  { kind: 'tool-use', weight: 60, re: /(?:我|我们)(?:在)?(?:一直|通常|一般|平时|默认|主要|固定)?(?:常用|用)(?!了|过|这个|那个|它|一个|一种|一下)\s*[A-Za-z][A-Za-z0-9@._+-]{1,}/i },
  { kind: 'tool-use', weight: 60, re: /(?:我|我们)(?:在)?(?:一直|通常|一般|平时|默认|主要|固定)?(?:常用|用)(?:中文|英文|简体中文|繁体中文|普通话|日语|英语)(?:回复|交流|沟通|写|工作)?/i },
  { kind: 'tool-use', weight: 60, re: /\b(?:i|we)\s+(?:always |usually |normally |often |regularly )?use\s+(?!(?:a|an|the|this|that|it|my|our|your|some|any|one)\b)[a-z][a-z0-9@._+-]*\b|\bi(?:'m| am) (?:currently )?using\s+(?!(?:a|an|the|this|that|it|my|our|your|some|any|one)\b)[a-z][a-z0-9@._+-]*\b/i },
  // Durable convention tied to a project/repository/team.
  { kind: 'project-convention', weight: 55, re: /(?:这个|该|本|我们(?:的)?|咱们(?:的)?)?(?:项目|仓库|代码库|包|团队|组)(?:里|中)?(?:统一|默认|平时|一直)?(?:用(?!了|过|这个|那个|它|一个|一种|一下)|使用(?!了|过|这个|那个|它|一个|一种|一下)|采用(?!了|过|这个|那个|它|一个|一种|一下)|基于|依赖)/i },
  { kind: 'project-convention', weight: 55, re: /\b(?:this|our|the)\s+(?:repo|repository|project|codebase|package|team)\s+(?:uses?|is built with|depends on|runs on|relies on)\b/i },
  // A durable decision or convention.
  { kind: 'decision', weight: 50, re: /决定|就这么定|约定|规范|规矩|标准是|统一用|默认用|以后都/i },
  { kind: 'decision', weight: 50, re: /\bwe (?:decided|agreed|settled on)\b|\bthe convention is\b|\bthe rule is\b|\bfrom now on\b|\bgoing forward\b/i },
  { kind: 'decision', weight: 50, re: /以后[^，。,.!?！？]{0,24}(?:用|使用|采用|统一|默认|按照|遵循)/i },
  // A standing constraint stated as a rule rather than ordinary task prose.
  { kind: 'constraint', weight: 45, re: /以后[^，。,.!?！？]{0,16}(?:必须|不能|不要|别|只能|禁止)|永远(?:不要|不能|别|禁止)|务必(?:记住|遵守)|一定要(?:记住|遵守)|只能(?:在|用)|must not\b|\brequired to\b|\bis mandatory\b|\bgotcha\b|\bthe catch is\b|\bonly works if\b/i },
  // Ordinary task words are recorded at low weight only; one appearance of
  // 必须/注意/限制 in technical discussion is not a durable signal.
  { kind: 'constraint', weight: 25, re: /必须|不能|不可以|不允许|注意|坑|限制|只能|务必|一定要/i },
  { kind: 'constraint', weight: 20, re: /\bmust\b|\bcannot\b|\bnever\b|\bavoid\b|\bwatch out\b/i },
]

/** Extract a message's text blocks for pattern matching. Case handling lives in the regexes' `i` flags, not here. */
function textOf(message: UserMessage): string {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks
    .map(block => (block !== null && typeof block === 'object' && block.type === 'text' ? block.text : ''))
    .filter((part): part is string => typeof part === 'string' && part !== '')
    .join('\n')
}

/** Remove fenced and inline code before any keyword matching. */
function stripCodeBlocks(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
}

/**
 * Strip pasted code and quoted blocks before general keyword matching. A
 * document or snippet the user pasted is not the user stating a durable
 * preference, and keyword matches inside it are the easiest way to make the
 * gate fire on command.
 */
function proseOnly(text: string): string {
  return stripCodeBlocks(text)
    .split(/\r?\n/)
    .filter(line => !/^\s*>/.test(line))
    .join('\n')
}

/** Extract quoted (`>`) line content; used only for explicit remember requests. */
function quotedText(text: string): string {
  return stripCodeBlocks(text)
    .split(/\r?\n/)
    .filter(line => /^\s*>/.test(line))
    .map(line => line.replace(/^\s*>\s?/, ''))
    .join('\n')
}

const EXPLICIT_REMEMBER = PATTERNS.find(pattern => pattern.kind === 'explicit-remember')!

/**
 * Evaluate one closed turn.
 *
 * @param input - the turn's user messages and optional assistant text.
 * @returns whether to consolidate, and the signals that decided it.
 */
export function evaluateGate(input: GateInput): GateDecision {
  const found = new Map<string, GateSignal>()

  const record = (kind: string, weight: number, evidence: string): void => {
    const existing = found.get(kind)
    if (existing === undefined || weight > existing.weight) found.set(kind, { kind, weight, evidence })
  }

  // User text carries full weight; the assistant's own prose is discounted,
  // because a model describing its reasoning is not the user asking it to remember.
  for (const message of input.userMessages) {
    const raw = textOf(message)
    const text = proseOnly(raw)
    if (text !== '') {
      for (const pattern of PATTERNS) {
        const match = pattern.re.exec(text)
        if (match === null) continue
        record(pattern.kind, pattern.weight, match[0])
      }
    }
    // A quoted line is normally pasted context, but an explicit "remember
    // this" inside a quote is still a direct user instruction worth honoring.
    const quoted = quotedText(raw)
    if (quoted !== '') {
      const match = EXPLICIT_REMEMBER.re.exec(quoted)
      if (match !== null) record(EXPLICIT_REMEMBER.kind, EXPLICIT_REMEMBER.weight, match[0])
    }
  }

  const assistantText = input.assistantText ?? ''
  if (assistantText !== '') {
    for (const pattern of PATTERNS) {
      // Only the two strongest categories count from the assistant: it may
      // narrate a decision it just took, but it must not create preferences.
      if (pattern.kind !== 'decision' && pattern.kind !== 'constraint') continue
      const match = pattern.re.exec(assistantText)
      if (match === null) continue
      record(pattern.kind, Math.floor(pattern.weight / 4), match[0])
    }
  }

  const signals = [...found.values()].sort((left, right) => right.weight - left.weight)
  return { run: (signals[0]?.weight ?? 0) >= MIN_RUN_WEIGHT, signals }
}

/** One-line explanation for logs, so a skipped or taken run is auditable. */
export function describeDecision(decision: GateDecision): string {
  if (!decision.run) {
    return decision.signals.length === 0
      ? 'no durable signal'
      : `below threshold: ${decision.signals.map(signal => `${signal.kind}:"${signal.evidence}"`).join(', ')}`
  }
  return decision.signals.map(signal => `${signal.kind}:"${signal.evidence}"`).join(', ')
}
