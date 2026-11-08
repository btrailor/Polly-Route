import { describe, test, expect } from '@jest/globals';
import {
  scoreContracts,
  findUnregisteredHandlers,
  findGlobalsInsteadOfArrays,
  CONTRACT_CHECKS,
  DEFAULT_ENABLED_CONTRACT_CHECKS,
} from '../src/embeddedContracts';

/**
 * Embedded / C STRUCTURAL CONTRACT checks.
 *
 * These are the two checks the stage definition names explicitly:
 *
 *   "declared a handler but never registered it"
 *   "used a global where the codebase uses a device array"
 *
 * They are STRUCTURALLY GROUNDED (they come from the codebase's real
 * dispatch patterns) but NOT YET CALIBRATED against model output, so they
 * ship OPT-IN. The symbol checks in embeddedConfidence.ts are the ones the
 * corpus supports; these are the ones the stage asks for.
 *
 * The negative controls matter as much as the positive ones: a check that
 * fires on the codebase's OWN correct code is worse than no check, because
 * it escalates answers that were right.
 */

// ─── Fixtures ────────────────────────────────────────────────────────────

/** The codebase's real event-dispatch pattern, with a handler registered. */
const REGISTERED_HANDLER = `
static void handle_Adc0(s32 data) { /* ... */ }

void assign_bees_event_handlers(void) {
  app_event_handlers[ kEventAdc0 ] = &handle_Adc0 ;
}
`;

/** The same, but the handler is never assigned into the table. */
const UNREGISTERED_HANDLER = `
static void handle_Adc0(s32 data) { /* ... */ }

void assign_bees_event_handlers(void) {
  app_event_handlers[ kEventAdc1 ] = &handle_Adc1 ;
}
`;

/** The dispatch table's declaration, as the codebase writes it. */
const HANDLER_TABLE = `
void (*app_event_handlers[kNumEventTypes])(s32 data) = { handler_Ignore };
`;

/** A per-device global, as the codebase writes them. */
const DEVICE_GLOBALS = `
monome_handler_t monome_grid_key_handler = &dummyHandler;
monome_handler_t monome_ring_enc_handler = &dummyHandler;
`;

/** A new per-device global where an array is used. */
const GLOBAL_INSTEAD_OF_ARRAY = `
void (*app_event_handlers[kNumEventTypes])(s32 data) = { handler_Ignore };
monome_handler_t monome_tilt_key_handler = &dummyHandler;
`;

// ─── They fire ───────────────────────────────────────────────────────────

describe('contract checks — they fire', () => {
  test('handler-not-registered: finds a handler that is defined but never assigned', () => {
    const found = findUnregisteredHandlers(UNREGISTERED_HANDLER);
    expect(found).toContain('handle_Adc0');
  });

  test('handler-not-registered: a registered handler is fine', () => {
    expect(findUnregisteredHandlers(REGISTERED_HANDLER)).toEqual([]);
  });

  test('global-instead-of-array: finds a new per-device global', () => {
    const found = findGlobalsInsteadOfArrays(GLOBAL_INSTEAD_OF_ARRAY);
    expect(found).toContain('monome_tilt_key_handler');
  });
});

// ─── They do not fire on the codebase's own correct code ────────────────

describe('contract checks — they do not fire on correct code', () => {
  test('the codebase\'s OWN per-device globals are not reported', () => {
    // This is the important negative control. The Aleph codebase really
    // does use `monome_grid_key_handler` as a global, and the pack's own
    // documentation describes it. A check that flagged those would
    // escalate every correct answer.
    const found = findGlobalsInsteadOfArrays(
      DEVICE_GLOBALS + HANDLER_TABLE,
      ['monome_grid_key_handler', 'monome_ring_enc_handler'],
    );
    expect(found).toEqual([]);
  });

  test('without the known-globals list, the known globals are still not flagged', () => {
    // The check must not fire on a global it was told about, but it must
    // also not fire merely because the codebase uses one -- it fires only
    // on a NEW one. Since the answer declares the globals and no array,
    // there is nothing to compare against, so nothing is reported.
    const found = findGlobalsInsteadOfArrays(DEVICE_GLOBALS);
    expect(found).toEqual([]);
  });

  test('a function that is not a handler is not reported', () => {
    const code = `
static void compute_thing(s32 data) { /* ... */ }
void op_max_init(void* mem) { /* ... */ }
`;
    expect(findUnregisteredHandlers(code)).toEqual([]);
  });

  test('a handler registered in the table is not reported even when the table is elsewhere', () => {
    const code = HANDLER_TABLE + `
static void handle_Adc0(s32 data) { }
void assign_bees_event_handlers(void) {
  app_event_handlers[ kEventAdc0 ] = &handle_Adc0 ;
}
`;
    expect(findUnregisteredHandlers(code)).toEqual([]);
  });
});

// ─── The scoring discipline ──────────────────────────────────────────────

describe('the contract checks score', () => {
  test('they are OFF by default -- they are not yet calibrated', () => {
    expect(DEFAULT_ENABLED_CONTRACT_CHECKS).toEqual([]);
    const signal = scoreContracts(UNREGISTERED_HANDLER);
    expect(signal.checks).toHaveLength(0);
    expect(signal.score).toBe(1.0);
  });

  test('an unregistered handler fails the check when enabled', () => {
    const signal = scoreContracts(UNREGISTERED_HANDLER, {
      enabledChecks: ['handler-not-registered'],
    });
    const check = signal.checks.find(c => c.name === 'contract-handler-not-registered')!;
    expect(check).toBeDefined();
    expect(check.passed).toBe(false);
    expect(check.detail).toContain('handle_Adc0');
  });

  test('a registered handler passes the check', () => {
    const signal = scoreContracts(REGISTERED_HANDLER, {
      enabledChecks: ['handler-not-registered'],
    });
    const check = signal.checks.find(c => c.name === 'contract-handler-not-registered')!;
    expect(check.passed).toBe(true);
  });

  test('a global-instead-of-array fails its check when enabled', () => {
    const signal = scoreContracts(GLOBAL_INSTEAD_OF_ARRAY, {
      enabledChecks: ['global-instead-of-array'],
    });
    const check = signal.checks.find(c => c.name === 'contract-global-instead-of-array')!;
    expect(check.passed).toBe(false);
    expect(check.detail).toContain('monome_tilt_key_handler');
  });

  test('a non-C answer is not judged at all', () => {
    const signal = scoreContracts('```js\nconst x = 1;\n```', {
      enabledChecks: ['handler-not-registered', 'global-instead-of-array'],
    });
    expect(signal.checks).toHaveLength(0);
    expect(signal.score).toBe(1.0);
  });

  test('the master switch disables them', () => {
    const signal = scoreContracts(UNREGISTERED_HANDLER, {
      enabled: false,
      enabledChecks: ['handler-not-registered'],
    });
    expect(signal.checks).toHaveLength(0);
  });

  test('every contract check declares its calibration state', () => {
    for (const [id, meta] of Object.entries(CONTRACT_CHECKS)) {
      expect(meta).toHaveProperty('frequency');
      expect(meta).toHaveProperty('weight');
      expect(meta).toHaveProperty('rationale');
      // None of these is calibrated yet, so none is on by default.
      expect(meta.frequency).toBeNull();
      expect(DEFAULT_ENABLED_CONTRACT_CHECKS).not.toContain(id);
    }
  });
});
