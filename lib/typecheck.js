export const _serviceRecognized = realSubagents;
// The real runtime must remain assignable to the plugin's narrow subagent slice,
// so the startActivation request shape cannot drift from the SDK's.
export const _serviceFitsConsolidator = realSubagents;
export const _ctxHasSubagents = () => ctx.subagents;
export function _parentIsAgent(request) {
    // Round-tripping through the plugin's own parameter type proves the two agree.
    return request.parent;
}
export const _specRecognized = activationSpec;
export const _activationFitsRunHandle = activation;
export const _activationResultFitsReceipt = activationResult;
