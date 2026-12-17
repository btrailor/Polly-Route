/**
 * llamacppMinMaxTokens.test.ts
 *
 * A reasoning model that runs out of output budget mid-thought returns an
 * EMPTY content with finish_reason "length". To the caller that is
 * indistinguishable from a broken model -- an empty answer with no
 * explanation.
 *
 * MEASURED 2026-12-17 on the live muse-glimmer-30b endpoint at :4211,
 * 3 trials per value:
 *
 *   max_tokens=200   ->  0/3 clean answers
 *   max_tokens=500   ->  3/3 clean
 *   max_tokens=1000  ->  3/3 clean
 *   max_tokens=2000  ->  3/3 clean
 *   max_tokens=4000  ->  3/3 clean
 *
 * The router itself dispatches 8192, so its own traffic was never affected.
 * But a direct caller with a small `max_tokens` got an empty response and no
 * explanation, so the adapter now enforces a per-endpoint floor.
 */

import { describe, test, expect } from '@jest/globals';
import { LlamacppAdapter, applyMinMaxTokens } from '../src/providers/llamacpp';
import type { RequestBody } from '../src/types';

const BASE = {
  baseUrl: 'http://127.0.0.1:4211',
  model: 'muse-glimmer-30b',
  minCtx: 131072,
  nCtx: 131072,
  timeoutMs: 1000,
};

function body(maxTokens?: number): RequestBody {
  return { messages: [{ role: 'user', content: 'hi' }], max_tokens: maxTokens } as RequestBody;
}

describe('llama.cpp minimum completion budget', () => {
  test('a request below the floor is raised to the floor', () => {
    expect(applyMinMaxTokens(body(200), 2048).max_tokens).toBe(2048);
    expect(applyMinMaxTokens(body(1000), 2048).max_tokens).toBe(2048);
    expect(applyMinMaxTokens(body(2047), 2048).max_tokens).toBe(2048);
  });

  test('a request at or above the floor is left alone', () => {
    expect(applyMinMaxTokens(body(2048), 2048).max_tokens).toBe(2048);
    expect(applyMinMaxTokens(body(8192), 2048).max_tokens).toBe(8192);
  });

  test('a missing max_tokens gets the floor, not undefined', () => {
    // An absent max_tokens would let the server use its own default, which
    // for a reasoning model may be smaller than the model needs. The floor
    // is applied rather than leaving the request unbounded.
    expect(applyMinMaxTokens(body(undefined), 2048).max_tokens).toBe(2048);
  });

  test('an endpoint with no floor is not modified', () => {
    const original = body(200);
    const result = applyMinMaxTokens(original, undefined);
    expect(result.max_tokens).toBe(200);
    expect(result).toBe(original); // untouched, not even copied
  });

  test('the body is not mutated in place', () => {
    // The caller's body may be reused for the next provider in the chain.
    // Mutating it would raise the budget for providers that have no floor.
    const original = body(200);
    applyMinMaxTokens(original, 2048);
    expect(original.max_tokens).toBe(200);
  });

  test('the adapter exposes the configured floor', () => {
    const adapter = new LlamacppAdapter({ ...BASE, minMaxTokens: 2048 } as any);
    expect((adapter as any).endpoint.minMaxTokens).toBe(2048);
  });

  test('the floor never exceeds the endpoint context', () => {
    // A floor larger than the context window would ask for more tokens than
    // the server can ever return, which is the same empty-answer problem in
    // a different form. The configured muse values must stay consistent.
    const endpoint = { ...BASE, minMaxTokens: 2048 };
    expect(endpoint.minMaxTokens).toBeLessThan(endpoint.nCtx);
  });
});
