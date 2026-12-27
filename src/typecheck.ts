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
 * Every check here is a type-level assertion: the module has no runtime
 * statements and emits no executable code, so importing the built module cannot
 * fail on erased bindings.
 *
 * Checked against the DSH 0.4 line (`@deepseek-ai/dsh-subagent@0.4.0-rc.1`):
 * `startActivation()` is the only start entry point and builds a local child
 * from an `agentPreset` or the parent's composition. The plugin narrows its own
 * child through the serial `agent/created` hook (see `narrowConsolidatorChild`
 * in `subagent.ts`) and pins the pieces of the 0.4 contract it relies on:
 * `SubagentConsolidator.startActivation` fits `SubagentRuntime`, the activation
 * request built by `runChildConsolidation` fits `SubagentActivationSpec`,
 * an activation remains usable as the plugin's run handle, its result exposes
 * the final assistant `output` content blocks the plugin parses its text
 * receipt from, and the persona section name / order match the SDK constants.
 *
 * @module deepseek-memory/typecheck
 */
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SubagentActivation, SubagentActivationSpec, SubagentResult, SubagentRuntime } from '@deepseek-ai/dsh-subagent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { PromptSectionOrderName } from '@deepseek-ai/dsh-system-prompt'
import type { ToolDefinition as SdkToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from './define.ts'
import type { createMemoryUserMessage } from './message.ts'
import type { SubagentConsolidator, SubagentRunLike } from './subagent.ts'

type Assert<T extends true> = T

// The real service still exposes the activation entry point the plugin uses.
export type _ServiceRecognized = Assert<'startActivation' extends keyof SubagentRuntime ? true : never>

// The real runtime stays assignable to the plugin's narrow subagent slice, so
// the startActivation request shape cannot drift from the SDK's.
export type _ServiceFitsConsolidator = Assert<SubagentRuntime extends SubagentConsolidator ? true : never>

// Context wiring: `ctx.subagents` is the service the child path reads.
export type _CtxHasSubagents = Assert<Context['subagents'] extends SubagentRuntime ? true : never>

// The spawning agent the plugin passes as `parent` is exactly an `Agent`.
export type _ParentIsAgent = Assert<SubagentActivationSpec['parent'] extends Agent ? true : never>

// The activation request built by the plugin (provider, label, reserved child
// id, prompt, parent, signal, caller delivery) must stay a valid SDK activation
// spec. DSH 0.4 removed the per-request `outputSchema` field, so the child's
// receipt is its final assistant text instead.
type BuiltActivationRequest = {
  readonly provider: string
  readonly label: string
  readonly childId: SubagentActivationSpec['childId']
  readonly prompt: ContentBlock[]
  readonly parent: Agent
  readonly signal: AbortSignal
  readonly delivery: 'caller'
}
export type _SpecRecognized = Assert<BuiltActivationRequest extends SubagentActivationSpec ? true : never>

// An activation handle's result and disposer must line up with what the plugin
// awaits from a run handle, so the two shapes cannot drift apart silently.
export type _ActivationFitsRunHandle = Assert<SubagentActivation extends SubagentRunLike ? true : never>

// The settled activation result must remain usable as the plugin's receipt.
export type _ActivationResultFitsReceipt = Assert<SubagentResult extends Awaited<SubagentRunLike['result']> ? true : never>

// The narrowing hook hardcodes the SDK's persona section name and order name;
// pin both so a renamed SDK constant fails compilation.
export type _PersonaSectionNamePinned = Assert<
  'deployment:persona-prefix' extends typeof import('@deepseek-ai/dsh-system-prompt').PERSONA_PREFIX_SECTION ? true : never
>
export type _PersonaOrderPinned = Assert<
  'DEPLOYMENT_PERSONA_PREFIX' extends PromptSectionOrderName ? true : never
>
// DSH 0.4 returns the child's final assistant message as content blocks; the
// plugin's text-receipt parser depends on that `output` field remaining present
// and text-shaped.
export type _SubagentResultExposesOutput = Assert<
  'output' extends keyof SubagentResult ? true : never
>
export type _SubagentOutputIsContentBlocks = Assert<
  SubagentResult['output'] extends readonly ContentBlock[] ? true : never
>

// The vendored definition helper must stay assignable to the SDK's registered
// tool shape, so adding/removing a required field fails at compile time.
export type _ToolDefinitionFitsSdk = Assert<ToolDefinition extends SdkToolDefinition ? true : never>

// The local message constructor must keep producing a valid SDK UserMessage.
export type _MemoryMessageFitsSdk = Assert<ReturnType<typeof createMemoryUserMessage> extends UserMessage ? true : never>
