import { describe, test, expect } from '@jest/globals';
import { buildChain } from '../src/router';
import { Config } from '../src/config';
import { RequestBody, VaultSignal } from '../src/types';

/**
 * P10 regression test — the LOCAL-vs-CLOUD decision must count llama.cpp
 * endpoints, not just Ollama.
 *
 * Measured 2026-11-14 over 6,190 logged routing decisions:
 *   requests fitting the Ollama budget   ->  2.2% went to CLOUD
 *   requests exceeding the Ollama budget -> 77.1% went to CLOUD
 *
 * Muse Glimmer had served 1,474 completions against the Ollama 32B's 1,087
 * — it was the primary local engine in practice — yet its guaranteed n_ctx
 * never entered the target decision, because llamacpp endpoints were only
 * consulted when the chain was BUILT (llamacpp-skip-size), long after
 * decideTarget() had already chosen CLOUD.
 *
 * These tests drive the REAL buildChain() so they cannot pass vacuously.
 * If the P10 fix is reverted, the "served locally" assertions fail.
 *
 * NOTE on which branches matter: `fits` only influences the target in the
 * DIRECT and ADJACENT vault branches. The ABSENT branch sends MEDIUM+
 * requests to CLOUD unconditionally (no skill match means "we do not know
 * this domain" -> cloud), and the conductor branch has its own bias. So
 * these tests use DIRECT/ADJACENT, which is where the measured cloud leak
 * actually occurred.
 */

// --- Fixtures ---------------------------------------------------------------

function makeConfig(museMinCtx: number): Config {
  return {
    ollama: {
      baseUrl: 'http://127.0.0.1:11434',
      timeoutMs: 1000,
      models: [
        { id: 'qwen2.5:7b',        name: 'Qwen 2.5 7B',        maxChars: 28000,  weight: 'light',  contextTokens: 32768 },
        { id: 'qwen2.5-coder:32b', name: 'Qwen 2.5 Coder 32B', maxChars: 112000, weight: 'medium', contextTokens: 32768 },
        { id: 'qwen2.5-coder:32b', name: 'Qwen 2.5 Coder 32B (heavy tier)', maxChars: 112000, weight: 'heavy', contextTokens: 32768 },
      ],
    },
    providers: {},
    llamacpp: {
      endpoints: [
        { baseUrl: 'http://127.0.0.1:4211', model: 'muse-glimmer-30b', minCtx: museMinCtx, timeoutMs: 1000 },
      ],
    },
  } as unknown as Config;
}

const VAULT_DIRECT: VaultSignal = { confidence: 'DIRECT', score: 0.95, chunks: [] };
const VAULT_ADJACENT: VaultSignal = { confidence: 'ADJACENT', score: 0.55, chunks: [] };

/** A request whose character count lands in the band that was leaking to cloud. */
function bigBody(chars: number): RequestBody {
  return {
    model: 'auto',
    messages: [{ role: 'user', content: 'x'.repeat(chars) }],
    max_tokens: 20,
    temperature: 0,
  } as RequestBody;
}

const OLLAMA_BUDGET = 57344; // (32768 - 4096) * 2.0

// --- Tests ------------------------------------------------------------------

describe('P10 — local capacity accounting includes llama.cpp endpoints', () => {
  test('a request exceeding the Ollama budget is CLOUD when no llama.cpp endpoint can take it', async () => {
    // Muse at 16K -> 24,576 char budget. A 90,000-char request fits nowhere.
    const config = makeConfig(16384);
    const { target } = await buildChain(bigBody(90_000), 'MEDIUM', VAULT_DIRECT, config);
    expect(target).toBe('CLOUD');
  });

  test('a request exceeding the Ollama budget is LOCAL when a llama.cpp endpoint CAN take it', async () => {
    // Muse at 128K -> 253,952 char budget. The same 90,000-char request
    // is now locally serviceable. This is the assertion that fails if
    // the P10 fix is reverted.
    const config = makeConfig(131072);
    const { target, chain } = await buildChain(bigBody(90_000), 'MEDIUM', VAULT_DIRECT, config);

    expect(target).not.toBe('CLOUD');
    expect(chain.some(e => e.name.startsWith('llamacpp/'))).toBe(true);
  });

  test('the fix applies across the whole band that was leaking to cloud (DIRECT vault)', async () => {
    const config = makeConfig(131072);
    // Band C from the audit: exceeded every local budget under the old config.
    for (const chars of [57_345, 90_000, 134_721, 200_000]) {
      const { target } = await buildChain(bigBody(chars), 'MEDIUM', VAULT_DIRECT, config);
      expect({ chars, target }).toEqual({ chars, target: 'LOCAL' });
    }
  });

  test('the fix applies across the band on the ADJACENT vault path too', async () => {
    const config = makeConfig(131072);
    for (const chars of [57_345, 90_000, 134_721]) {
      const { target } = await buildChain(bigBody(chars), 'MEDIUM', VAULT_ADJACENT, config);
      expect({ chars, target }).toEqual({ chars, target: 'LOCAL+CTX' });
    }
  });

  test('requests that already fit Ollama are unaffected', async () => {
    const config = makeConfig(131072);
    for (const chars of [100, 5_000, 17_610, 50_000]) {
      const { target } = await buildChain(bigBody(chars), 'MEDIUM', VAULT_DIRECT, config);
      expect(target).toBe('LOCAL');
    }
  });

  test('genuinely unservable requests still go to cloud', async () => {
    // Beyond Muse's 128K budget AND beyond Ollama's.
    const config = makeConfig(131072);
    const { target } = await buildChain(bigBody(260_000), 'MEDIUM', VAULT_DIRECT, config);
    expect(target).toBe('CLOUD');
  });

  test('the llamacpp budget is what makes the difference, not the Ollama budget', async () => {
    const chars = 90_000;
    expect(chars).toBeGreaterThan(OLLAMA_BUDGET);

    const small = await buildChain(bigBody(chars), 'MEDIUM', VAULT_DIRECT, makeConfig(16384));
    const large = await buildChain(bigBody(chars), 'MEDIUM', VAULT_DIRECT, makeConfig(131072));

    expect(small.target).toBe('CLOUD');
    expect(large.target).not.toBe('CLOUD');
  });

  test('the ABSENT branch keeps its deliberate always-cloud behaviour for MEDIUM+', async () => {
    // Guard against a regression in the OTHER direction: ABSENT + MEDIUM with
    // no skill match means "we do not know this domain" and must stay cloud.
    // This is unrelated to P10 and must not be changed by it.
    const config = makeConfig(131072);
    const { target } = await buildChain(bigBody(90_000), 'MEDIUM', VAULT_ABSENT_NO_MATCH, config);
    expect(target).toBe('CLOUD');
  });
});

const VAULT_ABSENT_NO_MATCH: VaultSignal = { confidence: 'ABSENT', score: 0, chunks: [] };
