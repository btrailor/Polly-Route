import { describe, test, expect, jest } from '@jest/globals';
import { RequestBody, VaultSignal } from '../src/types';
import { Config, OllamaModel } from '../src/config';
import { buildChain, decideTarget } from '../src/router';

// ─── Test config: only a small Ollama model and two llama.cpp endpoints ─────
//
// The small Ollama model cannot hold the request, so routing depends on the
// llama.cpp endpoints. One endpoint is a weak tool-caller (muse-glimmer),
// the other is believed capable of agentic tool use.

const TEST_MODELS: OllamaModel[] = [
  { id: 'qwen3:8b', name: 'Qwen3 8B', maxChars: 28000, weight: 'light', contextTokens: 40960 },
];

const TEST_CONFIG: Config = {
  port: 4200,
  ollama: { baseUrl: 'http://127.0.0.1:11434', models: TEST_MODELS },
  providers: {
    groq: { baseUrl: 'https://api.groq.com/openai/v1', apiKey: 'test-groq', defaultModel: 'llama-3.3-70b-versatile' },
    google: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKey: 'test-google', defaultModel: 'gemini-2.5-flash' },
  },
  qmd: { baseUrl: 'http://localhost:8181', collection: 'vault', timeoutMs: 500, minScore: 0.89, enabled: false },
  llamacpp: {
    endpoints: [
      {
        baseUrl: 'http://127.0.0.1:4211',
        model: 'muse-glimmer-30b',
        minCtx: 131072,
        nCtx: 131072,
        supportsToolUse: false,
        timeoutMs: 300000,
      },
      {
        baseUrl: 'http://127.0.0.1:8001',
        model: 'tool-capable-local',
        minCtx: 65536,
        nCtx: 65536,
        supportsToolUse: true,
        timeoutMs: 300000,
      },
    ],
  },
};

// Only the weak endpoint can hold a 150k-char request; the capable endpoint
// has a ~122k budget, and the Ollama light model has a 28k budget.
const AGENTIC_BODY: RequestBody = {
  model: 'auto',
  messages: [
    { role: 'system', content: 'You are a coding agent with access to tools.' },
    { role: 'user', content: 'harden .gitignore and purge artifacts ' + 'x'.repeat(150000) },
  ],
  tools: [
    { type: 'function', function: { name: 'exec', description: 'Run a shell command' } },
  ],
};

jest.mock('../src/providers/ollama', () => {
  const actual = jest.requireActual('../src/providers/ollama') as any;
  return {
    ...actual,
    OllamaAdapter: class MockOllama extends actual.OllamaAdapter {
      async isAvailable() { return true; }
    },
  };
});

jest.mock('../src/providers/copilot', () => ({
  copilotAdapter: () => async () => { throw new Error('copilot not dispatched in tests'); },
}));

function names(chain: { name: string }[]) {
  return chain.map(e => e.name);
}

function makeVault(confidence: VaultSignal['confidence'], score = 0.9): VaultSignal {
  return { confidence, score, chunks: confidence !== 'ABSENT' ? ['vault chunk'] : [] };
}

describe('decideTarget with agenticToolUse', () => {
  test('agentic request escalates to CLOUD when context does not fit a capable local model', () => {
    expect(decideTarget('HEAVY', makeVault('DIRECT'), false, { hasSkill: false }, false, true)).toBe('CLOUD');
  });

  test('agentic request still routes LOCAL when a capable local model fits', () => {
    expect(decideTarget('HEAVY', makeVault('DIRECT'), true, { hasSkill: false }, false, true)).toBe('LOCAL');
  });
});

describe('buildChain agentic tool-use routing', () => {
  test('non-agentic request routes to the weak local endpoint when it fits', async () => {
    const nonAgentic: RequestBody = {
      ...AGENTIC_BODY,
      tools: undefined,
      messages: [
        { role: 'user', content: 'x'.repeat(150000) },
      ],
    };
    const { target, chain } = await buildChain(nonAgentic, 'HEAVY', makeVault('DIRECT'), TEST_CONFIG);
    expect(target).toBe('LOCAL');
    expect(names(chain)).toContain('llamacpp/muse-glimmer-30b');
  });

  test('agentic request skips the weak endpoint and escalates to CLOUD', async () => {
    const { target, chain } = await buildChain(AGENTIC_BODY, 'HEAVY', makeVault('DIRECT'), TEST_CONFIG, { hasSkill: false }, 'code-architect', 'coding', undefined, { matched: false }, true);
    expect(target).toBe('CLOUD');
    expect(names(chain)).not.toContain('llamacpp/muse-glimmer-30b');
    expect(names(chain)).toContain('google');
  });

  test('agentic request uses a capable local endpoint when one fits', async () => {
    // A 40k-char request fits the capable 65k endpoint but not the weak-only
    // decision path. Both endpoints fit size-wise; only the capable one should
    // be used when agentic.
    const smallAgentic: RequestBody = {
      model: 'auto',
      messages: [
        { role: 'system', content: 'You are a coding agent.' },
        { role: 'user', content: 'harden .gitignore ' + 'x'.repeat(40000) },
      ],
      tools: [{ type: 'function', function: { name: 'exec', description: 'Run a shell command' } }],
    };
    const { target, chain } = await buildChain(smallAgentic, 'HEAVY', makeVault('DIRECT'), TEST_CONFIG, { hasSkill: false }, 'code-architect', 'coding', undefined, { matched: false }, true);
    expect(target).toBe('LOCAL');
    expect(names(chain)).toContain('llamacpp/tool-capable-local');
    expect(names(chain)).not.toContain('llamacpp/muse-glimmer-30b');
  });
});
