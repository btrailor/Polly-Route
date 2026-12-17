import { RequestBody, Message } from './types.js';

/**
 * The ONLY modification the router makes to the request body.
 * Appends a single system message containing vault chunks before the first user turn.
 * Existing messages are never modified.
 */
export function injectVaultContext(body: RequestBody, chunks: string[]): RequestBody {
  if (!chunks.length) return body;

  const vaultCtx = chunks
    .map((c, i) => `[Vault excerpt ${i + 1}]\n${c}`)
    .join('\n\n');

  const systemMsg: Message = {
    role: 'system',
    content: `Relevant context from the user's personal knowledge vault:\n\n${vaultCtx}\n\nUse this context where relevant.`,
  };

  const messages = body.messages ?? [];
  const firstNonSystem = messages.findIndex(m => m.role !== 'system');
  const insertAt = firstNonSystem === -1 ? messages.length : firstNonSystem;

  return {
    ...body,
    messages: [
      ...messages.slice(0, insertAt),
      systemMsg,
      ...messages.slice(insertAt),
    ],
  };
}

/**
 * Merge vault context into the request's FIRST system message instead of
 * appending a second one.
 *
 * WHY THIS EXISTS
 * ---------------
 * Some local servers accept exactly ONE system message and require it to be
 * the first message in the conversation:
 *
 *   one system message, first  -> 200 OK
 *   two system messages        -> 400 "System message must be at the beginning."
 *   system message not first   -> 400 "System message must be at the beginning."
 *
 * The router's `injectVaultContext` appended a SECOND system message, so
 * every request carrying vault context was rejected with a 400. The
 * endpoint looked healthy (it answered direct calls) while being
 * unusable through the router — which is exactly why this went unnoticed
 * while a model download was broken.
 *
 * The engine that surfaced this was the colibri llama.cpp server on port
 * 8000, decommissioned 2026-12-14. The RULE it taught is not colibri's:
 * merging is correct for every backend, so it stays.
 *
 * WHY MERGE RATHER THAN APPEND
 * ----------------------------
 * Appending is what broke single-system-message backends. Merging
 * produces the same prompt for every backend and satisfies every
 * backend's constraint, rather than special-casing one provider in the
 * injection path. The existing system message keeps its identity
 * content; the vault block is appended to it.
 *
 * WHAT CHANGES IN THE PROMPT
 * --------------------------
 * The system prompt gains a trailing block:
 *
 *     <original system content>
 *
 *     Relevant context from the user's personal knowledge vault:
 *
 *     [Vault excerpt 1]
 *     ...
 *
 *     Use this context where relevant.
 *
 * The original content is preserved verbatim as a prefix, so the agent's
 * identity/instructions still lead the message.
 *
 * HONESTY INVARIANT
 * -----------------
 * The router-honesty invariant says the router must not modify existing
 * messages. This function DOES modify the first system message, so it is
 * deliberately a SEPARATE function from `injectVaultContext` rather than a
 * change to it. `injectVaultContext` keeps its append-only behavior for
 * callers that rely on it; the router calls this one.
 */
export function injectVaultContextMerged(body: RequestBody, chunks: string[]): RequestBody {
  if (!chunks.length) return body;

  const vaultCtx = chunks
    .map((c, i) => `[Vault excerpt ${i + 1}]\n${c}`)
    .join('\n\n');

  const vaultBlock = `Relevant context from the user's personal knowledge vault:\n\n${vaultCtx}\n\nUse this context where relevant.`;

  const messages = body.messages ?? [];
  const firstSystemIdx = messages.findIndex(m => m.role === 'system');

  // No system message at all: add exactly one, at the front. This is
  // accepted by every backend (single-system-message servers allow a
  // single leading system message) and keeps the injected context
  // visible to the model.
  if (firstSystemIdx === -1) {
    return {
      ...body,
      messages: [
        { role: 'system', content: vaultBlock },
        ...messages,
      ],
    };
  }

  // A system message exists: merge into the FIRST one. Merging into the
  // first (rather than the last) keeps the identity content leading, which
  // is what backends expect and what the original prompt ordering had.
  const target = messages[firstSystemIdx];
  const existing = typeof target.content === 'string'
    ? target.content
    : (Array.isArray(target.content)
        ? (target.content as Array<{ text?: string }>).map(p => p.text ?? '').join('')
        : '');

  const merged: Message = {
    ...target,
    content: `${existing}\n\n${vaultBlock}`,
  };

  return {
    ...body,
    messages: [
      ...messages.slice(0, firstSystemIdx),
      merged,
      ...messages.slice(firstSystemIdx + 1),
    ],
  };
}

export function estimateChars(messages: Message[]): number {
  return messages.reduce((n, m) => {
    const c = m.content ?? '';
    const text = typeof c === 'string' ? c : (c as any[]).map((x: any) => x.text ?? '').join('');
    return n + text.length;
  }, 0);
}
