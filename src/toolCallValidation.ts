/**
 * toolCallValidation.ts — Validate returned tool calls against the dispatched surface.
 *
 * WHY THIS EXISTS
 * ---------------
 * A local model can emit a tool call for a tool that was NOT dispatched to it.
 * The most common cause was the router's old allowlist-stripping contract:
 * the system prompt still said "create a progress card" (that text comes
 * from OpenClaw's own runtime instructions, not from the router), the model
 * obeyed it, and it emitted a `progress_card` call — but the router had
 * already stripped that tool from the request.
 *
 * The call then reached OpenClaw as an unexecutable tool call. OpenClaw
 * rejects it as an unknown tool, the turn wastes retries, and the model
 * eventually gives up. The model's intent was correct; the ROUTER made it
 * unexecutable.
 *
 * Under the pass-through contract (I8) this is rarer, but not impossible:
 * a model can still hallucinate a tool name, and a mode denial can remove a
 * tool the model still believes it has.
 *
 * WHAT THIS DOES
 * --------------
 * Given the tools actually dispatched and the raw model response, this
 * identifies tool calls naming a tool that was NOT dispatched. The caller
 * decides what to do with them; this module only classifies.
 *
 * The check is deliberately applied to the DISPATCHED tool set
 * (`entry.requestBody?.tools`) — the TRANSLATED body — not the original
 * request tools. That is the exact set the model was given, so it is the
 * only set the model could legitimately call.
 */

export interface ToolCallValidationResult {
  /** Tool call names that were NOT dispatched to the model. */
  unknownToolNames: string[];
  /** Number of tool calls in the response. */
  totalToolCalls: number;
  /** Number of tool calls that were executable. */
  validToolCalls: number;
}

/**
 * Extract the tool-call names from a raw OpenAI-style chat completion body.
 * Returns [] when the body is not parseable or carries no tool calls.
 */
export function extractToolCallNames(rawBody: string): string[] {
  let parsed: any;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return [];
  }

  const names: string[] = [];
  for (const choice of parsed?.choices ?? []) {
    for (const call of choice?.message?.tool_calls ?? []) {
      const name = call?.function?.name;
      if (typeof name === 'string' && name.length > 0) names.push(name);
    }
  }
  return names;
}

/**
 * Classify the tool calls in a raw response against the dispatched surface.
 *
 * @param rawBody         - the raw JSON response body from the model
 * @param dispatchedTools - the tool schemas actually sent to the model
 */
export function validateToolCalls(
  rawBody: string,
  dispatchedTools: Array<{ function?: { name?: string } }> | undefined,
): ToolCallValidationResult {
  const dispatchedNames = new Set(
    (dispatchedTools ?? [])
      .map(t => t?.function?.name)
      .filter((n): n is string => typeof n === 'string' && n.length > 0),
  );

  const names = extractToolCallNames(rawBody);
  const unknown = new Set<string>();
  let valid = 0;

  for (const name of names) {
    if (dispatchedNames.has(name)) valid++;
    else unknown.add(name);
  }

  return {
    unknownToolNames: Array.from(unknown),
    totalToolCalls: names.length,
    validToolCalls: valid,
  };
}

/**
 * Remove tool calls that name a tool that was not dispatched.
 *
 * Returns the raw body unchanged when nothing needed removing, so the
 * common case is a no-op passthrough of the original string.
 */
export function stripUnknownToolCalls(
  rawBody: string,
  dispatchedTools: Array<{ function?: { name?: string } }> | undefined,
): { body: string; removed: string[] } {
  const dispatchedNames = new Set(
    (dispatchedTools ?? [])
      .map(t => t?.function?.name)
      .filter((n): n is string => typeof n === 'string' && n.length > 0),
  );

  let parsed: any;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { body: rawBody, removed: [] };
  }

  const removed: string[] = [];
  let changed = false;

  for (const choice of parsed?.choices ?? []) {
    const calls = choice?.message?.tool_calls;
    if (!Array.isArray(calls) || calls.length === 0) continue;

    const kept = calls.filter((call: any) => {
      const name = call?.function?.name;
      const known = typeof name === 'string' && dispatchedNames.has(name);
      if (!known && typeof name === 'string') removed.push(name);
      return known;
    });

    if (kept.length !== calls.length) {
      changed = true;
      if (kept.length === 0) {
        delete choice.message.tool_calls;
      } else {
        choice.message.tool_calls = kept;
      }
    }
  }

  if (!changed) return { body: rawBody, removed: [] };
  return { body: JSON.stringify(parsed), removed: Array.from(new Set(removed)) };
}
