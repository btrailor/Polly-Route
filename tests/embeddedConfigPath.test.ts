import { describe, test, expect, afterEach } from '@jest/globals';
import { loadConfig } from '../src/config';
import { scoreOutput } from '../src/confidenceScorer';
import { writeFileSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * The embedded checks must be REACHABLE from the router's config.
 *
 * The unit tests in embeddedConfidence.test.ts and
 * embeddedContracts.test.ts call the checkers directly. That proves the
 * checks work; it does NOT prove the router can be told to use them.
 *
 * This test closes that gap, and it found a real bug: `src/config.ts`
 * carried a SECOND, hand-maintained copy of the `ConfidenceConfig`
 * interface, and the two had already drifted -- the config.ts copy was
 * missing `hookScriptsDir` and `codemapDir`, both of which the live
 * config file uses. The loader passes the object through at runtime, so
 * the drift was invisible until someone read the TYPE instead of the
 * runtime.
 *
 * `config.ts` now re-exports the canonical interface from `types.ts`.
 */

const CFG_PATH = join(tmpdir(), 'polly-router-embedded-config-probe.json');

function writeConfig(confidence: unknown) {
  writeFileSync(
    CFG_PATH,
    JSON.stringify({
      providers: [],
      confidence,
    }),
    'utf-8',
  );
  process.env.POLLY_ROUTER_CONFIG = CFG_PATH;
}

describe('the embedded checks are reachable from the router config', () => {
  afterEach(() => {
    try { unlinkSync(CFG_PATH); } catch { /* already gone */ }
    delete process.env.POLLY_ROUTER_CONFIG;
  });

  test('the embedded block survives the real config loader', () => {
    writeConfig({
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
    });
    const cfg = loadConfig();
    expect(cfg.confidence?.embedded).toBeDefined();
    expect(cfg.confidence?.embedded?.enabledChecks).toEqual(['undefined-symbol']);
    expect(cfg.confidence?.embedded?.contracts?.enabledChecks).toEqual([
      'handler-not-registered',
    ]);
  });

  test('a configured embedded check reaches the scorer and fires', () => {
    writeConfig({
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
    });
    const cfg = loadConfig();

    // A C answer with a dangling symbol AND an unregistered handler.
    const answer = '```c\n' +
      'void (*app_event_handlers[kNumEventTypes])(s32 data) = { handler_Ignore };\n' +
      'static void handle_Adc0(s32 data) { /* ... */ }\n' +
      '```';

    const signal = scoreOutput(answer, cfg.confidence);
    const names = signal.checks.map(c => c.name);
    expect(names).toContain('embedded-undefined-symbol');
    expect(names).toContain('contract-handler-not-registered');

    const contract = signal.checks.find(c => c.name === 'contract-handler-not-registered')!;
    expect(contract.passed).toBe(false);
    expect(contract.detail).toContain('handle_Adc0');
  });

  test('an UNCONFIGURED embedded block leaves the score untouched', () => {
    writeConfig({ enabled: true, escalationThreshold: 0.45 });
    const cfg = loadConfig();
    expect(cfg.confidence?.embedded).toBeUndefined();

    const answer = '```c\n  { .size = sizeof(op_max_t), .init = &op_max_init }\n```';
    const withCfg = scoreOutput(answer, cfg.confidence);
    const withoutCfg = scoreOutput(answer);
    expect(withCfg.score).toBe(withoutCfg.score);
    expect(withCfg.checks.find(c => c.name === 'embedded-undefined-symbol')).toBeUndefined();
  });

  test('the config interface is the canonical one, not a drifted copy', () => {
    // `hookScriptsDir` and `codemapDir` are in the canonical interface in
    // types.ts but were MISSING from the copy in config.ts -- and the live
    // config file uses both. If the copy comes back, this fails.
    //
    // The drift was LIVE, not theoretical: both shipped config files set
    // `codemapDir`, which the copy's declared type did not include.
    writeConfig({
      enabled: true,
      escalationThreshold: 0.45,
      hookScriptsDir: '/tmp/hooks',
      codemapDir: '/tmp/codemaps',
    });
    const cfg = loadConfig();
    expect(cfg.confidence?.hookScriptsDir).toBe('/tmp/hooks');
    expect(cfg.confidence?.codemapDir).toBe('/tmp/codemaps');
  });
});
