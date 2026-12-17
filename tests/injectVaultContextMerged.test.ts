/**
 * injectVaultContextMerged.test.ts
 *
 * Some local servers accept exactly ONE system message and require it to
 * be the first message:
 *
 *   one system message, first  -> 200 OK
 *   two system messages        -> 400 "System message must be at the beginning."
 *   system message not first   -> 400 "System message must be at the beginning."
 *
 * The router used to APPEND a second system message carrying vault context,
 * so every request that carried vault context was rejected with a 400.
 * `injectVaultContextMerged` merges the vault block into the existing
 * first system message instead, which satisfies every backend.
 *
 * The engine that surfaced this was the colibri llama.cpp server on port
 * 8000, decommissioned 2026-12-14. The rule it taught is not colibri's.
 */

import { describe, test, expect } from '@jest/globals';
import { injectVaultContextMerged } from '../src/injector';
import type { RequestBody, Message } from '../src/types';

const SYSTEM = 'You are Polly. Create a progress card for substantial work.';

function bodyWith(messages: Message[]): RequestBody {
  return {
    model: 'auto',
    messages,
    tools: [{ type: 'function', function: { name: 'read', parameters: {} } }],
  };
}

/** Count how many system messages the request carries. */
function systemCount(messages: Message[]): number {
  return messages.filter(m => m.role === 'system').length;
}

describe('injectVaultContextMerged', () => {
  test('no chunks — returns the same object reference', () => {
    const body = bodyWith([
      { role: 'system', content: SYSTEM },
      { role: 'user', content: 'hello' },
    ]);
    expect(injectVaultContextMerged(body, [])).toBe(body);
  });

  test('produces EXACTLY ONE system message when one already exists', () => {
    const body = bodyWith([
      { role: 'system', content: SYSTEM },
      { role: 'user', content: 'hello' },
    ]);
    const result = injectVaultContextMerged(body, ['vault chunk']);
    expect(systemCount(result.messages)).toBe(1);
  });

  test('does not increase the message count', () => {
    const body = bodyWith([
      { role: 'system', content: SYSTEM },
      { role: 'user', content: 'hello' },
    ]);
    const result = injectVaultContextMerged(body, ['vault chunk']);
    expect(result.messages.length).toBe(body.messages.length);
  });

  test('preserves the original system content verbatim as a prefix', () => {
    const body = bodyWith([
      { role: 'system', content: SYSTEM },
      { role: 'user', content: 'hello' },
    ]);
    const result = injectVaultContextMerged(body, ['vault chunk']);
    const content = result.messages[0].content as string;
    expect(content.startsWith(SYSTEM)).toBe(true);
  });

  test('includes the vault content in the merged system message', () => {
    const body = bodyWith([
      { role: 'system', content: SYSTEM },
      { role: 'user', content: 'hello' },
    ]);
    const result = injectVaultContextMerged(body, ['important vault data']);
    expect(result.messages[0].content as string).toContain('important vault data');
  });

  test('includes EVERY chunk', () => {
    const body = bodyWith([
      { role: 'system', content: SYSTEM },
      { role: 'user', content: 'hello' },
    ]);
    const result = injectVaultContextMerged(body, ['chunk A', 'chunk B', 'chunk C']);
    const content = result.messages[0].content as string;
    expect(content).toContain('chunk A');
    expect(content).toContain('chunk B');
    expect(content).toContain('chunk C');
  });

  test('the merged system message is the FIRST message', () => {
    const body = bodyWith([
      { role: 'system', content: SYSTEM },
      { role: 'user', content: 'hello' },
    ]);
    const result = injectVaultContextMerged(body, ['vault chunk']);
    expect(result.messages[0].role).toBe('system');
    const userIdx = result.messages.findIndex(m => m.role === 'user');
    expect(userIdx).toBeGreaterThan(0);
  });

  test('leaves user and assistant messages untouched', () => {
    const body = bodyWith([
      { role: 'system', content: SYSTEM },
      { role: 'user', content: 'question one' },
      { role: 'assistant', content: 'answer one' },
      { role: 'user', content: 'question two' },
    ]);
    const result = injectVaultContextMerged(body, ['vault chunk']);
    expect(result.messages[1]).toEqual(body.messages[1]);
    expect(result.messages[2]).toEqual(body.messages[2]);
    expect(result.messages[3]).toEqual(body.messages[3]);
  });

  test('leaves the tools array untouched', () => {
    const body = bodyWith([
      { role: 'system', content: SYSTEM },
      { role: 'user', content: 'hello' },
    ]);
    const result = injectVaultContextMerged(body, ['vault chunk']);
    expect(result.tools).toEqual(body.tools);
  });

  test('when there is NO system message, adds exactly one at the front', () => {
    const body = bodyWith([
      { role: 'user', content: 'hello' },
    ]);
    const result = injectVaultContextMerged(body, ['vault chunk']);
    expect(systemCount(result.messages)).toBe(1);
    expect(result.messages[0].role).toBe('system');
    expect(result.messages[0].content as string).toContain('vault chunk');
    expect(result.messages[1]).toEqual(body.messages[0]);
  });

  test('when the first system message is not first in the list, the FIRST one is still merged', () => {
    const body = bodyWith([
      { role: 'user', content: 'hello' },
      { role: 'system', content: SYSTEM },
    ]);
    const result = injectVaultContextMerged(body, ['vault chunk']);
    expect(result.messages.length).toBe(body.messages.length);
    expect(systemCount(result.messages)).toBe(1);
    const merged = result.messages.find(m => m.role === 'system')!;
    expect(merged.content as string).toContain('vault chunk');
    expect(merged.content as string).toContain(SYSTEM);
  });

  test('a request carrying vault context satisfies the one-system-message rule', () => {
    // The exact shape a single-system-message server accepts.
    const body = bodyWith([
      { role: 'system', content: SYSTEM },
      { role: 'user', content: 'hello' },
    ]);
    const result = injectVaultContextMerged(body, ['vault chunk']);

    const roles = result.messages.map(m => m.role);
    expect(roles.filter(r => r === 'system').length).toBe(1);
    expect(roles[0]).toBe('system');
  });
});
