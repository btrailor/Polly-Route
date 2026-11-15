import { describe, test, expect } from '@jest/globals';
import { loadConfig } from '../src/config';
import { scoreOutput } from '../src/confidenceScorer';
import { writeFileSync } from 'fs';

test('the embedded block survives the real config loader', () => {
  writeFileSync('/tmp/cfgprobe.json', JSON.stringify({
    providers: [],
    confidence: {
      enabled: true,
      escalationThreshold: 0.45,
      embedded: {
        enabled: true,
        escalationThreshold: 0.45,
        enabledChecks: ['undefined-symbol'],
        contracts: {
          enabled: true,
          escalationThreshold: 0.45,
          enabledChecks: ['handler-not-registered'],
        },
      },
    },
  }));
  process.env.POLLY_ROUTER_CONFIG = '/tmp/cfgprobe.json';
  const cfg = loadConfig();
  console.log('SURVIVED:', JSON.stringify(cfg.confidence?.embedded));

  // A C answer with an UNREGISTERED handler: a real handler definition
  // and no assignment into the dispatch table.
  const c = '```c\n' +
    'void (*app_event_handlers[kNumEventTypes])(s32 data) = { handler_Ignore };\n' +
    'static void handle_Adc0(s32 data) { /* ... */ }\n' +
    '```';
  const signal = scoreOutput(c, cfg.confidence);
  const names = signal.checks.map(x => x.name).filter(n => n.startsWith('embedded-') || n.startsWith('contract-'));
  console.log('NAMES:', names.join(', '));
  console.log('SCORE:', signal.score);
  console.log('CONTRACT DETAIL:', signal.checks.find(x => x.name === 'contract-handler-not-registered')?.detail);
  expect(names).toContain('embedded-undefined-symbol');
  expect(names).toContain('contract-handler-not-registered');
});
