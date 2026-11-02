/**
 * REGRESSION: a tier-forced local request that no local model can hold must
 * fail with a USEFUL error, not a bare 502.
 *
 * Defect (found 2026-11-02): a tier pin forces the LOCAL target, which
 * OVERRIDES a correct CLOUD decision -- and decideTarget() only picks LOCAL
 * when the request FITS a local budget. So a tier-pinned request that does
 * not fit produced an empty local chain, and the caller received
 *
 *   502 {"error":{"message":"All providers failed"}}
 *
 * with no indication of why. Reproduced live with a 90,089-char request and
 * metadata.tier=light: routing logged target=CLOUD (correct), llamacpp-skip-
 * size logged 92,485 > 24,576, then forced-local overrode it and the
 * request died with an opaque 502.
 */
import { describe, test, expect } from '@jest/globals';

type AnyFn = (...args: any[]) => any;

describe('tier-forced local overflow fails clearly', () => {
  test('the error names the request size and the local budget', async () => {
    const { buildChain } = await import('../src/router.js');

    const config: any = {
      port: 4200,
      ollama: {
        baseUrl: 'http://127.0.0.1:11434',
        models: [
          { id: 'qwen2.5:7b', name: '7B', maxChars: 28000, weight: 'light', contextTokens: 32768 },
        ],
      },
      llamacpp: {
        endpoints: [
          { baseUrl: 'http://127.0.0.1:4211', model: 'muse-glimmer-30b', minCtx: 16384, timeoutMs: 300000 },
        ],
      },
      providers: {},
      confidence: { enabled: false },
    };

    // A request far larger than any local budget.
    const body: any = {
      model: 'auto',
      messages: [{ role: 'user', content: 'X'.repeat(90000) }],
      metadata: { tier: 'light' },
    };

    const { chain } = await buildChain(
      body,
      'MEDIUM',
      { confidence: 'ABSENT', score: 0, chunks: [] } as any,
      config,
      { hasSkill: false } as any,
    );

    // The chain must contain a diagnostic entry, not be silently empty.
    const capacityEntry = chain.find((e: any) => e.name === 'local-capacity-exceeded');
    expect(capacityEntry).toBeDefined();

    // Rejecting it must produce a message that actually helps.
    let message = '';
    try {
      await capacityEntry!.fn(body);
    } catch (e: any) {
      message = e?.message ?? String(e);
    }

    expect(message).toMatch(/No local model can serve this request/i);
    // It must state the actual size...
    expect(message).toMatch(/\d+/);
    // ...and the local budget it exceeded.
    expect(message).toMatch(/budget/i);
    // ...and tell the caller what to do about it.
    expect(message).toMatch(/shorten|cloud|budget/i);
  });

  test('a request that FITS is unaffected — no capacity error', async () => {
    const { buildChain } = await import('../src/router.js');

    const config: any = {
      port: 4200,
      ollama: {
        baseUrl: 'http://127.0.0.1:11434',
        models: [
          { id: 'qwen2.5:7b', name: '7B', maxChars: 28000, weight: 'light', contextTokens: 32768 },
        ],
      },
      llamacpp: { endpoints: [] },
      providers: {},
      confidence: { enabled: false },
    };

    const body: any = {
      model: 'auto',
      messages: [{ role: 'user', content: 'short request' }],
      metadata: { tier: 'light' },
    };

    const { chain } = await buildChain(
      body,
      'LIGHT',
      { confidence: 'ABSENT', score: 0, chunks: [] } as any,
      config,
      { hasSkill: false } as any,
    );

    expect(chain.find((e: any) => e.name === 'local-capacity-exceeded')).toBeUndefined();
    // A real local model IS in the chain.
    expect(chain.some((e: any) => e.name.startsWith('ollama/'))).toBe(true);
  });

  test('without a tier, an oversized request is not given a capacity error', async () => {
    // The non-tier path already routes oversized requests to CLOUD. The
    // capacity error must only appear when a tier FORCED local.
    const { buildChain } = await import('../src/router.js');

    const config: any = {
      port: 4200,
      ollama: {
        baseUrl: 'http://127.0.0.1:11434',
        models: [
          { id: 'qwen2.5:7b', name: '7B', maxChars: 28000, weight: 'light', contextTokens: 32768 },
        ],
      },
      llamacpp: { endpoints: [] },
      providers: {},
      confidence: { enabled: false },
    };

    const body: any = {
      model: 'auto',
      messages: [{ role: 'user', content: 'X'.repeat(90000) }],
    };

    const { chain } = await buildChain(
      body,
      'MEDIUM',
      { confidence: 'ABSENT', score: 0, chunks: [] } as any,
      config,
      { hasSkill: false } as any,
    );

    expect(chain.find((e: any) => e.name === 'local-capacity-exceeded')).toBeUndefined();
  });
});
