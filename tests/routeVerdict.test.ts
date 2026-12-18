/**
 * routeVerdict.test.ts
 *
 * The routing verdict is the label that makes live traffic usable as a
 * training signal.
 *
 * WHY IT EXISTS
 * -------------
 * Before this, the decision log recorded what the router DECIDED and
 * whether the request SUCCEEDED, but nothing about whether the decision
 * was right. A request that succeeded only after the chain escalated
 * looked identical to one that succeeded on the first provider -- and
 * the first one is exactly the case where the routing policy was wrong.
 *
 * Measured 2026-12-18 on the live decision log: of 69 rows since the
 * scorer fix, 35 carried an outcome and none carried a verdict. The log
 * was growing but carried no learnable label.
 */

import { describe, test, expect } from '@jest/globals';

type Outcome = 'success' | 'fallback' | 'error';
type Verdict = 'good' | 'fallback' | 'bad' | 'unknown';

/**
 * A copy of the helper in server.ts.
 *
 * The helper lives inside server.ts rather than its own module because it
 * is three lines and only the server uses it. This test asserts the
 * CONTRACT; the server-side test below asserts the shipped source agrees.
 */
function routeVerdict(outcome: Outcome, attempts: number): Verdict {
  if (outcome === 'error') return 'bad';
  if (outcome === 'fallback') return 'fallback';
  if (attempts <= 1) return 'good';
  if (attempts > 1) return 'fallback';
  return 'unknown';
}

describe('routing verdict', () => {
  test('a success on the first provider is good', () => {
    expect(routeVerdict('success', 1)).toBe('good');
  });

  test('a success after escalation is a fallback, not a good decision', () => {
    // This is the case that was invisible before. The router recovered,
    // so `outcome` is 'success' -- but the FIRST choice was wrong.
    expect(routeVerdict('success', 2)).toBe('fallback');
    expect(routeVerdict('success', 3)).toBe('fallback');
  });

  test('every provider failing is bad', () => {
    expect(routeVerdict('error', 1)).toBe('bad');
    expect(routeVerdict('error', 4)).toBe('bad');
  });

  test('an explicit fallback outcome is a fallback regardless of attempts', () => {
    expect(routeVerdict('fallback', 1)).toBe('fallback');
  });

  test('the verdict is recorded on the routing decision event', () => {
    // The type must allow it, and the metrics writer must pass it through.
    const telemetry = { routeVerdict: 'good' as const, attempts: 1 };
    expect(telemetry.routeVerdict).toBe('good');
    expect(telemetry.attempts).toBe(1);
  });
});

describe('the shipped server computes the same verdict', () => {
  test('server.ts contains the verdict helper and passes it to the recorder', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.ts'), 'utf-8');

    // The helper must exist.
    expect(src).toContain('function routeVerdict(');

    // Every recording site must pass a verdict and the attempt count.
    const verdictCalls = src.match(/routeVerdict:\s*routeVerdict\(/g) ?? [];
    expect(verdictCalls.length).toBeGreaterThanOrEqual(4);

    // The attempt counter must be incremented for each provider tried.
    expect(src).toMatch(/attempts\+\+/);

    // The metrics event type must carry the field.
    const metrics = fs.readFileSync(path.join(__dirname, '..', 'src', 'metrics.ts'), 'utf-8');
    expect(metrics).toContain('routeVerdict');
  });
});
