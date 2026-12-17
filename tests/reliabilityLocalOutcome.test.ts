/**
 * Regression tests for the local reliability accounting defect.
 *
 * DEFECT: `recordLocalSuccess()` was called whenever a local provider
 * returned HTTP 200 with a body, regardless of whether the body was
 * actually usable. Three cases were counted as successes:
 *
 *   A — HTTP 200 but ALL tool calls were stripped as unknown.
 *   B — HTTP 200 with an empty / no-content body.
 *   C — HTTP 200 but the response was discarded on low confidence and
 *       the chain escalated.
 *
 * These tests verify that:
 *   - Each case is now recorded as NOT a success (unusable_response).
 *   - A normal local completion is still recorded as exactly one success.
 *   - Exactly one reliability entry is written per local attempt (no
 *     double-count).
 */
import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import os from 'os';
import {
  ReliabilityEntry,
  recordReliability,
  recordLocalSuccess,
  recordLocalOutcome,
  reliabilityWindow,
  getReliabilityPath,
} from '../src/reliability';
import { classifyLocalOutcome } from '../src/localOutcome';
import { Config } from '../src/config';

// ─── Test config ─────────────────────────────────────────────────────────────

const baseConfig: Config = {
  port: 4200,
  ollama: { baseUrl: 'http://127.0.0.1:11434', models: [] },
  providers: {},
  qmd: { baseUrl: 'http://localhost:8181', collection: 'vault', timeoutMs: 500, minScore: 0.89 },
  reliability: {
    enabled: true,
    windowDays: 7,
    minAttempts: 3,
    minSuccessRate: 0.6,
    gcDays: 30,
  },
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

describe('reliability local outcome accounting', () => {
  let tmpDir: string;
  let reliabilityPath: string;
  let originalPath: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polly-reliability-outcome-'));
    reliabilityPath = path.join(tmpDir, 'persona-reliability.jsonl');
    originalPath = process.env.POLLY_RELIABILITY_PATH;
    process.env.POLLY_RELIABILITY_PATH = reliabilityPath;
  });

  afterEach(() => {
    if (originalPath === undefined) delete process.env.POLLY_RELIABILITY_PATH;
    else process.env.POLLY_RELIABILITY_PATH = originalPath;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  function readEntries(): ReliabilityEntry[] {
    if (!fs.existsSync(reliabilityPath)) return [];
    return fs.readFileSync(reliabilityPath, 'utf-8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map(l => JSON.parse(l));
  }

  function countEntriesForProvider(provider: string): number {
    return readEntries().filter(e => e.provider === provider).length;
  }

  // ─── Case A: all tool calls stripped as unknown ──────────────────────────

  test('Case A — all tool calls stripped -> recorded as NOT a success', () => {
    const provider = 'ollama/qwen3-coder:30b';
    // Simulate: tool-call validation stripped all calls, nothing remains.
    recordLocalOutcome('unusable_response', {
      ts: new Date().toISOString(),
      persona: 'code-architect',
      task_type: 'coding',
      provider,
    }, baseConfig);

    const entries = readEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].success).toBe(false);
    expect(entries[0].failure_class).toBe('unusable_response');
  });

  test('Case A — classifyLocalOutcome returns unusable_response when strippedAllTools is true', () => {
    // Even if the body has content, when all tool calls were stripped,
    // the attempt is unusable.
    const rawBody = JSON.stringify({
      choices: [{
        message: {
          content: null,
          tool_calls: [], // all were stripped
        },
      }],
    });
    expect(classifyLocalOutcome(rawBody, true)).toBe('unusable_response');
  });

  // ─── Case B: empty / no-content body ─────────────────────────────────────

  test('Case B — empty body -> recorded as NOT a success', () => {
    const provider = 'ollama/qwen3-coder:30b';
    recordLocalOutcome('unusable_response', {
      ts: new Date().toISOString(),
      persona: 'code-architect',
      task_type: 'coding',
      provider,
    }, baseConfig);

    const entries = readEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].success).toBe(false);
    expect(entries[0].failure_class).toBe('unusable_response');
  });

  test('Case B — classifyLocalOutcome returns unusable_response for empty content and no tool calls', () => {
    const rawBody = JSON.stringify({
      choices: [{
        message: {
          content: '',
          tool_calls: [],
        },
      }],
    });
    expect(classifyLocalOutcome(rawBody, false)).toBe('unusable_response');
  });

  test('Case B — classifyLocalOutcome returns unusable_response for null content and no tool calls', () => {
    const rawBody = JSON.stringify({
      choices: [{
        message: {
          content: null,
        },
      }],
    });
    expect(classifyLocalOutcome(rawBody, false)).toBe('unusable_response');
  });

  test('Case B — classifyLocalOutcome returns unusable_response for whitespace-only content', () => {
    const rawBody = JSON.stringify({
      choices: [{
        message: {
          content: '   \n  \t  ',
        },
      }],
    });
    expect(classifyLocalOutcome(rawBody, false)).toBe('unusable_response');
  });

  test('Case B — classifyLocalOutcome returns unusable_response for unparseable body', () => {
    expect(classifyLocalOutcome('this is not json', false)).toBe('unusable_response');
  });

  // ─── Case C: discarded on low confidence ─────────────────────────────────

  test('Case C — discarded low-confidence response -> provider does NOT get a success', () => {
    const provider = 'llamacpp/muse-glimmer-30b';
    // When confidence is low and the chain escalates, the discarded provider
    // must be recorded as unusable_response, not success.
    recordLocalOutcome('unusable_response', {
      ts: new Date().toISOString(),
      persona: 'code-architect',
      task_type: 'coding',
      provider,
    }, baseConfig);

    const entries = readEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].success).toBe(false);
    expect(entries[0].failure_class).toBe('unusable_response');

    // The provider must not appear as having a success in the window.
    const w = reliabilityWindow('code-architect', 'coding', baseConfig);
    expect(w.successes).toBe(0);
    expect(w.attempts).toBe(1);
    expect(w.success_rate).toBe(0);
  });

  // ─── Normal success still works ──────────────────────────────────────────

  test('normal local completion -> recorded as exactly one success', () => {
    const provider = 'ollama/qwen3-coder:30b';
    recordLocalOutcome('success', {
      ts: new Date().toISOString(),
      persona: 'code-architect',
      task_type: 'coding',
      provider,
    }, baseConfig);

    const entries = readEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].success).toBe(true);
    expect(entries[0].failure_class).toBe('success');
  });

  test('classifyLocalOutcome returns success for response with content', () => {
    const rawBody = JSON.stringify({
      choices: [{
        message: {
          content: 'Here is the answer to your question.',
        },
      }],
    });
    expect(classifyLocalOutcome(rawBody, false)).toBe('success');
  });

  test('classifyLocalOutcome returns success for response with tool calls', () => {
    const rawBody = JSON.stringify({
      choices: [{
        message: {
          content: null,
          tool_calls: [{
            id: 'call_1',
            type: 'function',
            function: { name: 'read', arguments: '{}' },
          }],
        },
      }],
    });
    expect(classifyLocalOutcome(rawBody, false)).toBe('success');
  });

  test('classifyLocalOutcome returns success for response with content AND tool calls', () => {
    const rawBody = JSON.stringify({
      choices: [{
        message: {
          content: 'Let me read that file for you.',
          tool_calls: [{
            id: 'call_1',
            type: 'function',
            function: { name: 'read', arguments: '{}' },
          }],
        },
      }],
    });
    expect(classifyLocalOutcome(rawBody, false)).toBe('success');
  });

  // ─── No double-count ─────────────────────────────────────────────────────

  test('exactly one reliability entry per local attempt (no double-count)', () => {
    const provider = 'ollama/qwen3-coder:30b';

    // Simulate a single local attempt: one recordLocalOutcome call.
    recordLocalOutcome('success', {
      ts: new Date().toISOString(),
      persona: 'code-architect',
      task_type: 'coding',
      provider,
    }, baseConfig);

    expect(countEntriesForProvider(provider)).toBe(1);
  });

  test('exactly one entry when outcome is unusable (no double-count)', () => {
    const provider = 'llamacpp/muse-glimmer-30b';

    recordLocalOutcome('unusable_response', {
      ts: new Date().toISOString(),
      persona: 'code-architect',
      task_type: 'coding',
      provider,
    }, baseConfig);

    expect(countEntriesForProvider(provider)).toBe(1);
  });

  test('recordLocalSuccess still works (backward compat) and writes exactly one entry', () => {
    const provider = 'ollama/qwen2.5-coder:32b';

    recordLocalSuccess({
      ts: new Date().toISOString(),
      persona: 'code-architect',
      task_type: 'coding',
      provider,
    }, baseConfig);

    expect(countEntriesForProvider(provider)).toBe(1);
    const entries = readEntries();
    expect(entries[0].success).toBe(true);
    expect(entries[0].failure_class).toBe('success');
  });

  // ─── Unusable_response counts against success rate ───────────────────────

  test('unusable_response is counted in the reliability window (lowers success rate)', () => {
    const provider = 'ollama/qwen3-coder:30b';
    const now = new Date().toISOString();

    // 2 successes + 1 unusable_response = 66.7% success rate
    recordLocalOutcome('success', { ts: now, persona: 'test-persona', task_type: 'coding', provider }, baseConfig);
    recordLocalOutcome('success', { ts: now, persona: 'test-persona', task_type: 'coding', provider }, baseConfig);
    recordLocalOutcome('unusable_response', { ts: now, persona: 'test-persona', task_type: 'coding', provider }, baseConfig);

    const w = reliabilityWindow('test-persona', 'coding', baseConfig);
    expect(w.attempts).toBe(3);
    expect(w.successes).toBe(2);
    expect(w.success_rate).toBeCloseTo(2 / 3);
  });

  test('unusable_response triggers cloud_bias when below threshold', () => {
    const provider = 'ollama/qwen3-coder:30b';
    const now = new Date().toISOString();

    // 1 success + 2 unusable = 33% < 60% threshold, 3 attempts >= minAttempts
    recordLocalOutcome('success', { ts: now, persona: 'test-persona', task_type: 'coding', provider }, baseConfig);
    recordLocalOutcome('unusable_response', { ts: now, persona: 'test-persona', task_type: 'coding', provider }, baseConfig);
    recordLocalOutcome('unusable_response', { ts: now, persona: 'test-persona', task_type: 'coding', provider }, baseConfig);

    const w = reliabilityWindow('test-persona', 'coding', baseConfig);
    expect(w.attempts).toBe(3);
    expect(w.success_rate).toBeCloseTo(1 / 3);
    expect(w.cloud_bias).toBe(true);
  });

  // ─── Error outcome ───────────────────────────────────────────────────────

  test('error outcome is recorded as model_error', () => {
    const provider = 'ollama/qwen3-coder:30b';

    recordLocalOutcome('error', {
      ts: new Date().toISOString(),
      persona: 'code-architect',
      task_type: 'coding',
      provider,
    }, baseConfig);

    const entries = readEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].success).toBe(false);
    expect(entries[0].failure_class).toBe('model_error');
  });

  // ─── Multiple providers, correct accounting ──────────────────────────────

  test('multiple providers in a chain each get at most one entry', () => {
    const now = new Date().toISOString();
    const provider1 = 'ollama/qwen3-coder:30b';
    const provider2 = 'copilot';

    // Provider 1: unusable (low confidence escalated)
    recordLocalOutcome('unusable_response', { ts: now, persona: 'p', task_type: 'coding', provider: provider1 }, baseConfig);
    // Provider 2: success
    recordLocalOutcome('success', { ts: now, persona: 'p', task_type: 'coding', provider: provider2 }, baseConfig);

    const entries = readEntries();
    expect(entries).toHaveLength(2);
    expect(countEntriesForProvider(provider1)).toBe(1);
    expect(countEntriesForProvider(provider2)).toBe(1);
  });
});
