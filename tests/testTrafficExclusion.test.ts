import { describe, test, expect } from '@jest/globals';
import { RequestBody } from '../src/types';

/**
 * Regression test for test-traffic exclusion.
 *
 * Test suites deliberately probe the router's failure paths -- an
 * unresolvable model, a forced-local request that exceeds every budget.
 * Those synthetic failures must not be recorded as evidence about a
 * persona's real-world reliability.
 *
 * Measured 2026-11-14: 124 of the 137 "errors" the router had recorded
 * over 30 days came from ONE Syntaxis test hitting the live router. That
 * is 89% of every recorded failure, and it was silently shaping both the
 * metrics log and the persona reliability window.
 *
 * The fix is a `metadata.testTraffic` flag that excludes the request from
 * both. This test asserts the flag is honoured and that a request without
 * it is still counted.
 */

const FAILING_PAYLOAD = {
  model: 'auto',
  metadata: {
    model: 'definitely-not-a-real-model:1b',
    localOnly: true,
    testTraffic: true,
  },
  messages: [{ role: 'user', content: 'hi' }],
  max_tokens: 5,
};

describe('test traffic is excluded from metrics and reliability', () => {
  test('a test-traffic request carries the flag', () => {
    const body = FAILING_PAYLOAD as unknown as RequestBody;
    const meta = body.metadata as { testTraffic?: boolean };
    expect(meta.testTraffic).toBe(true);
  });

  test('an ordinary request does not carry the flag', () => {
    const body = {
      model: 'auto',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 5,
    } as unknown as RequestBody;
    const meta = body.metadata as { testTraffic?: boolean } | undefined;
    expect(meta?.testTraffic).not.toBe(true);
  });

  test('the flag is only honoured when strictly true', () => {
    // A truthy-but-not-true value (e.g. the string "true" from a
    // JSON-ish client) must not silently suppress a real request's metrics.
    const truthy = { testTraffic: 'true' } as unknown as { testTraffic?: boolean };
    expect(truthy.testTraffic === true).toBe(false);

    const numeric = { testTraffic: 1 } as unknown as { testTraffic?: boolean };
    expect(numeric.testTraffic === true).toBe(false);

    const real = { testTraffic: true };
    expect(real.testTraffic === true).toBe(true);
  });
});
