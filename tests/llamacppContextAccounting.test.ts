import { describe, test, expect } from '@jest/globals';
import { LlamacppAdapter } from '../src/providers/llamacpp';
import { probeLlamacppEndpoint } from '../src/llamacppDiagnostics';

/**
 * Regression test for the llama.cpp endpoint budget.
 *
 * Two defects, both live on 2026-11-15:
 *
 * 1. `maxChars()` budgeted against `minCtx` -- the CONFIGURED value -- and
 *    never read the server's actual n_ctx. Raising `minCtx` without raising
 *    the server's real context made the router promise 253,952 chars to a
 *    server holding 16,384. Requests were accepted and then truncated
 *    mid-generation.
 *
 * 2. The probe required llama.cpp's `GET /props`. Endpoints that are
 *    OpenAI-compatible but not llama.cpp (the Colibri server on :8000)
 *    return 404 there, so they could not be used as local endpoints at all.
 *
 * `minCtx` is a GATE (is this endpoint adequate for its role?).
 * `nCtx` is the BUDGET (how much can it actually take?).
 * These must not be conflated.
 */

const ENDPOINT = {
  baseUrl: 'http://127.0.0.1:8000',
  model: 'qwen3.6-colibri',
  minCtx: 32768,
  nCtx: 32768,
  timeoutMs: 1000,
};

describe('llama.cpp endpoint context accounting', () => {
  test('maxChars budgets against the ACTUAL context, not the configured gate', () => {
    const adapter = new LlamacppAdapter(ENDPOINT as any);
    // (32768 - 4096) * 2.0
    expect(adapter.maxChars()).toBe(57344);
  });

  test('a declared nCtx overrides a smaller minCtx for budgeting', () => {
    // minCtx says 16384 (the gate), but the server really holds 131072.
    const adapter = new LlamacppAdapter({
      ...ENDPOINT,
      minCtx: 16384,
      nCtx: 131072,
    } as any);
    // (131072 - 4096) * 2.0 -- NOT (16384 - 4096) * 2.0
    expect(adapter.maxChars()).toBe(253952);
  });

  test('without a declared nCtx the adapter falls back to minCtx', () => {
    const adapter = new LlamacppAdapter({
      baseUrl: 'http://127.0.0.1:4211',
      model: 'muse-glimmer-30b',
      minCtx: 16384,
    } as any);
    // (16384 - 4096) * 2.0
    expect(adapter.maxChars()).toBe(24576);
  });

  test('an endpoint declaring nCtx is probed without needing GET /props', async () => {
    // Colibri's /props returns 404. With nCtx declared the probe must still
    // succeed and report the endpoint as adequate.
    const result = await probeLlamacppEndpoint(ENDPOINT as any, 500);
    expect(result.reachable).toBe(true);
    expect(result.nCtx).toBe(32768);
    expect(result.adequate).toBe(true);
    expect(result.detail).toContain('n_ctx=32768 declared');
  });

  test('a declared nCtx below minCtx is still inadequate', async () => {
    const result = await probeLlamacppEndpoint({
      ...ENDPOINT,
      minCtx: 131072,
      nCtx: 32768,
    } as any, 500);
    expect(result.adequate).toBe(false);
  });
});
