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
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm';
import type { SubagentActivation, SubagentActivationSpec, SubagentResult, SubagentRuntime } from '@deepseek-ai/dsh-subagent';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Context } from '@deepseek-ai/cordis';
import type { PromptSectionOrderName } from '@deepseek-ai/dsh-system-prompt';
import type { ToolDefinition as SdkToolDefinition } from '@deepseek-ai/dsh-tools';
import type { ToolDefinition } from './define.ts';
import type { createMemoryUserMessage } from './message.ts';
import type { SubagentConsolidator, SubagentRunLike } from './subagent.ts';
type Assert<T extends true> = T;
export type _ServiceRecognized = Assert<'startActivation' extends keyof SubagentRuntime ? true : never>;
export type _ServiceFitsConsolidator = Assert<SubagentRuntime extends SubagentConsolidator ? true : never>;
export type _CtxHasSubagents = Assert<Context['subagents'] extends SubagentRuntime ? true : never>;
export type _ParentIsAgent = Assert<SubagentActivationSpec['parent'] extends Agent ? true : never>;
type BuiltActivationRequest = {
    readonly provider: string;
    readonly label: string;
    readonly childId: SubagentActivationSpec['childId'];
    readonly prompt: ContentBlock[];
    readonly parent: Agent;
    readonly signal: AbortSignal;
    readonly delivery: 'caller';
};
export type _SpecRecognized = Assert<BuiltActivationRequest extends SubagentActivationSpec ? true : never>;
export type _ActivationFitsRunHandle = Assert<SubagentActivation extends SubagentRunLike ? true : never>;
export type _ActivationResultFitsReceipt = Assert<SubagentResult extends Awaited<SubagentRunLike['result']> ? true : never>;
export type _PersonaSectionNamePinned = Assert<'deployment:persona-prefix' extends typeof import('@deepseek-ai/dsh-system-prompt').PERSONA_PREFIX_SECTION ? true : never>;
export type _PersonaOrderPinned = Assert<'DEPLOYMENT_PERSONA_PREFIX' extends PromptSectionOrderName ? true : never>;
export type _SubagentResultExposesOutput = Assert<'output' extends keyof SubagentResult ? true : never>;
export type _SubagentOutputIsContentBlocks = Assert<SubagentResult['output'] extends readonly ContentBlock[] ? true : never>;
export type _ToolDefinitionFitsSdk = Assert<ToolDefinition extends SdkToolDefinition ? true : never>;
export type _MemoryMessageFitsSdk = Assert<ReturnType<typeof createMemoryUserMessage> extends UserMessage ? true : never>;
export {};
