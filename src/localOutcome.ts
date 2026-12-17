/**
 * localOutcome.ts — Classification of local provider attempt outcomes.
 *
 * This module provides the SINGLE DECISION POINT for local reliability
 * accounting. Every local attempt that received an HTTP response is
 * routed through `classifyLocalOutcome` so the reliability record
 * reflects what actually happened — not merely that the HTTP status was 200.
 *
 * Cases that produce `unusable_response` (not a success):
 *   - The response has no assistant content AND no tool calls (empty body).
 *   - Tool-call validation stripped ALL tool calls and nothing executable
 *     remains (signalled by `strippedAllTools = true`).
 *
 * Returns `success` when the response has content or executable tool calls.
 */

import { LocalOutcome } from './reliability.js';

/**
 * Classify a local provider attempt's outcome from the raw response body.
 *
 * @param rawBody          - The raw JSON response body from the model.
 * @param strippedAllTools - True when tool-call validation removed every
 *                           tool call and nothing executable remains.
 */
export function classifyLocalOutcome(
  rawBody: string,
  strippedAllTools: boolean,
): LocalOutcome {
  // If stripping removed every tool call, nothing executable remains.
  if (strippedAllTools) return 'unusable_response';

  // Check for content or tool calls in the response.
  let parsed: any;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    // Unparseable body is unusable.
    return 'unusable_response';
  }

  const choices: any[] = parsed?.choices ?? [];
  let hasContent = false;
  let hasToolCalls = false;

  for (const choice of choices) {
    const msg = choice?.message ?? choice?.delta ?? {};
    if (typeof msg.content === 'string' && msg.content.trim().length > 0) {
      hasContent = true;
    }
    if (typeof msg.content === 'object' && msg.content !== null) {
      // Some models return content as an array of parts.
      hasContent = true;
    }
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      hasToolCalls = true;
    }
  }

  if (!hasContent && !hasToolCalls) {
    return 'unusable_response';
  }

  return 'success';
}
