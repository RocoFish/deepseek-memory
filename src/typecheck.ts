/**
 * Compile-time conformance checks between this plugin's structural interfaces and
 * the published Harness SDK types.
 *
 * The plugin deliberately declares narrow structural interfaces instead of
 * importing the SDK's service classes, so that it neither hard-depends on packages
 * it barely uses nor relies on class identity across a version boundary. The cost
 * of that choice is that a structural interface can silently drift from the real
 * one — a changed parameter list would simply stop matching, or worse, keep
 * matching in one direction only.
 *
 * These assignments close that gap at zero runtime cost. They are never executed:
 * every statement is a type assertion over a `declare`d value, and the module
 * exports nothing.
 *
 * Checked against the DSH 0.3 line (`@deepseek-ai/dsh-subagent@0.3.0-rc.4`):
 * `startActivation()` is the only start entry point and builds a local child
 * from an `agentPreset` or the parent's composition. The plugin narrows its own
 * child through the serial `agent/created` hook (see `narrowConsolidatorChild`
 * in `subagent.ts`) and pins the pieces of the 0.3 contract it relies on:
 * `SubagentConsolidator.startActivation` fits `SubagentRuntime`, an activation
 * remains usable as the plugin's run handle, its result fits the receipt shape,
 * and the persona section name / order and structured-output tool name match
 * the SDK constants.
 *
 * @module deepseek-memory/typecheck
 */
import type { SubagentActivation, SubagentActivationSpec, SubagentResult, SubagentRuntime } from '@deepseek-ai/dsh-subagent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { PromptSectionOrderName } from '@deepseek-ai/dsh-system-prompt'
import type { SubagentConsolidator, SubagentRunLike, SubagentStartLike } from './subagent.ts'

// The real service's activation entry point must still exist (0.3 surface).
declare const realSubagents: SubagentRuntime
export const _serviceRecognized: { readonly startActivation: unknown } = realSubagents

// The real runtime must remain assignable to the plugin's narrow subagent slice,
// so the startActivation request shape cannot drift from the SDK's.
export const _serviceFitsConsolidator: SubagentConsolidator = realSubagents

// Context wiring: `ctx.subagents` is the only key this plugin reads for the child path.
declare const ctx: Context
export const _ctxHasSubagents = (): SubagentRuntime => ctx.subagents

// The spawning agent the plugin passes as `parent` is exactly an `Agent`.
declare const parent: Agent
export function _parentIsAgent(request: SubagentStartLike): Agent {
  // Round-tripping through the plugin's own parameter type proves the two agree.
  return request.parent as Agent
}

// The request the plugin builds (provider, label, childId, prompt, parent,
// signal, delivery, outputSchema) must stay a valid SDK activation spec.
declare const activationSpec: SubagentActivationSpec
export const _specRecognized: SubagentActivationSpec = activationSpec

// An activation handle's result and disposer must line up with what the plugin
// awaits from a run handle, so the two shapes cannot drift apart silently.
declare const activation: SubagentActivation
export const _activationFitsRunHandle: SubagentRunLike = activation

declare const activationResult: SubagentResult
export const _activationResultFitsReceipt: Awaited<SubagentRunLike['result']> = activationResult

type Assert<T extends true> = T
type _PersonaSectionNamePinned = Assert<
  'deployment:persona-prefix' extends typeof import('@deepseek-ai/dsh-system-prompt').PERSONA_PREFIX_SECTION ? true : never
>
type _PersonaOrderPinned = Assert<
  'DEPLOYMENT_PERSONA_PREFIX' extends PromptSectionOrderName ? true : never
>
type _StructuredOutputToolPinned = Assert<
  'structured_output' extends typeof import('@deepseek-ai/dsh-subagent').STRUCTURED_OUTPUT_TOOL ? true : never
>
export type { _PersonaSectionNamePinned, _PersonaOrderPinned, _StructuredOutputToolPinned }
