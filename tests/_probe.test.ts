import { describe, test } from '@jest/globals';
import { scoreOutput } from '../src/confidenceScorer';
describe('p', () => {
  test('p', () => {
    const fenced = '```c\n' + '  {\n    .name = "MAX",\n    .size = sizeof(op_max_t),\n    .init = &op_max_init,\n    .deinit = NULL\n  }\n' + '```';
    const s = scoreOutput(fenced, { embedded: { enabled: true, escalationThreshold: 0.99 } });
    console.log('SCORE', s.score, 'ESCALATE', s.shouldEscalate);
    for (const c of s.checks) console.log('  ', c.name, c.passed, c.weight, c.detail);
  });
});
