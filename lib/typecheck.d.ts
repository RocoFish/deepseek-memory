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
import type { SubagentActivationSpec, SubagentRuntime } from '@deepseek-ai/dsh-subagent';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { PromptSectionOrderName } from '@deepseek-ai/dsh-system-prompt';
import type { SubagentConsolidator, SubagentRunLike, SubagentStartLike } from './subagent.ts';
export declare const _serviceRecognized: {
    readonly startActivation: unknown;
};
export declare const _serviceFitsConsolidator: SubagentConsolidator;
export declare const _ctxHasSubagents: () => SubagentRuntime;
export declare function _parentIsAgent(request: SubagentStartLike): Agent;
export declare const _specRecognized: SubagentActivationSpec;
export declare const _activationFitsRunHandle: SubagentRunLike;
export declare const _activationResultFitsReceipt: Awaited<SubagentRunLike['result']>;
type Assert<T extends true> = T;
type _PersonaSectionNamePinned = Assert<'deployment:persona-prefix' extends typeof import('@deepseek-ai/dsh-system-prompt').PERSONA_PREFIX_SECTION ? true : never>;
type _PersonaOrderPinned = Assert<'DEPLOYMENT_PERSONA_PREFIX' extends PromptSectionOrderName ? true : never>;
type _StructuredOutputToolPinned = Assert<'structured_output' extends typeof import('@deepseek-ai/dsh-subagent').STRUCTURED_OUTPUT_TOOL ? true : never>;
export type { _PersonaSectionNamePinned, _PersonaOrderPinned, _StructuredOutputToolPinned };
