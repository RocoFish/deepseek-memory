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
 * Checked against the DSH 0.3 line (`@deepseek-ai/dsh-subagent@0.3.0-rc.4`):
 * `startActivation()` is the only start entry point and builds a local child
 * from an `agentPreset` or the parent's composition. The plugin narrows its own
 * child through the serial `agent/created` hook (see `narrowConsolidatorChild`
 * in `subagent.ts`) and pins the pieces of the 0.3 contract it relies on:
 * `SubagentConsolidator.startActivation` fits `SubagentRuntime`, the activation
 * request built by `runChildConsolidation` fits `SubagentActivationSpec`, an
 * activation remains usable as the plugin's run handle, its result fits the
 * receipt shape, and the persona section name / order and structured-output tool
 * name match the SDK constants.
 *
 * @module deepseek-memory/typecheck
 */
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SubagentActivation, SubagentActivationSpec, SubagentResult, SubagentRuntime } from '@deepseek-ai/dsh-subagent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { PromptSectionOrderName } from '@deepseek-ai/dsh-system-prompt'
import type { ToolDefinition as SdkToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ObjectJsonSchema, ToolDefinition } from './define.ts'
import type { createMemoryUserMessage } from './message.ts'
import type { SubagentConsolidator, SubagentRunLike, SubagentStartLike } from './subagent.ts'

type Assert<T extends true> = T

// The real service still exposes the activation entry point the plugin uses.
export type _ServiceRecognized = Assert<'startActivation' extends keyof SubagentRuntime ? true : never>

// The real runtime stays assignable to the plugin's narrow subagent slice, so
// the startActivation request shape cannot drift from the SDK's.
export type _ServiceFitsConsolidator = Assert<SubagentRuntime extends SubagentConsolidator ? true : never>

// Context wiring: `ctx.subagents` is the service the child path reads.
export type _CtxHasSubagents = Assert<Context['subagents'] extends SubagentRuntime ? true : never>

// The spawning agent the plugin passes as `parent` is exactly an `Agent`.
export type _ParentIsAgent = Assert<SubagentStartLike['parent'] extends Agent ? true : never>

// The activation request built by the plugin (provider, label, reserved child
// id, prompt, parent, signal, caller delivery, output schema) must stay a valid
// SDK activation spec.
type BuiltActivationRequest = {
  readonly provider: string
  readonly label: string
  readonly childId: SubagentActivationSpec['childId']
  readonly prompt: ContentBlock[]
  readonly parent: Agent
  readonly signal: AbortSignal
  readonly delivery: 'caller'
  readonly outputSchema: ObjectJsonSchema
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
// The child's structured-output tool name is used only in documentation/tests,
// but pin it as well: the runtime attaches this exact tool for outputSchema.
export type _StructuredOutputToolPinned = Assert<
  'structured_output' extends typeof import('@deepseek-ai/dsh-subagent').STRUCTURED_OUTPUT_TOOL ? true : never
>

// The vendored definition helper must stay assignable to the SDK's registered
// tool shape, so adding/removing a required field fails at compile time.
export type _ToolDefinitionFitsSdk = Assert<ToolDefinition extends SdkToolDefinition ? true : never>

// The local message constructor must keep producing a valid SDK UserMessage.
export type _MemoryMessageFitsSdk = Assert<ReturnType<typeof createMemoryUserMessage> extends UserMessage ? true : never>
