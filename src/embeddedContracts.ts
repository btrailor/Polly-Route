/**
 * Embedded / C STRUCTURAL CONTRACT checks.
 *
 * WHY THIS IS SEPARATE FROM `embeddedConfidence.ts`
 * -------------------------------------------------
 * `embeddedConfidence.ts` holds checks about SYMBOLS: does the answer
 * define what it references? This file holds checks about CONTRACTS: does
 * the answer respect a structural pattern the codebase uses?
 *
 * The separation is because the two kinds of check are calibrated
 * differently. The symbol check was calibrated against real model output
 * (the S5 corpus, 9 answers). The contract checks below are NOT: they
 * come from the stage definition, which names them explicitly:
 *
 *   "declared a handler but never registered it"
 *   "used a global where the codebase uses a device array"
 *
 * So they are STRUCTURALLY GROUNDED but NOT YET CALIBRATED, and they
 * ship OPT-IN for the same reason the zero-frequency symbol checks do: a
 * check with no measured evidence behind it is noise, and noise in a
 * confidence scorer means escalating on answers that were fine.
 *
 * ── The two patterns, stated exactly ──────────────────────────────────────
 *
 * 1. HANDLER-NOT-REGISTERED.
 *
 *    The event system dispatches through an array indexed by the event
 *    enum:
 *
 *        void (*app_event_handlers[kNumEventTypes])(s32 data) = { handler_Ignore };
 *
 *    A handler function that is DEFINED but never assigned into that
 *    array is unreachable: the event dispatches to `handler_Ignore`, and
 *    the handler never runs. The source compiles. This is the defect the
 *    Aleph pack's own DO NOT rules name:
 *
 *        "DO NOT add an event handler without registering it in
 *         app_event_handlers[] -- the handler table is indexed by enum
 *         and a NULL entry crashes on that event."
 *
 * 2. GLOBAL-INSTEAD-OF-ARRAY.
 *
 *    This codebase dispatches per DEVICE through an ARRAY indexed by the
 *    device kind -- the handler table above is the clearest example, and
 *    the monome focus machinery uses the same shape:
 *
 *        monome_handler_t monome_grid_key_handler;   // a global
 *        monome_handler_t monome_ring_enc_handler;   // a global
 *
 *    The hazard is a model that adds a THIRD device kind by adding a
 *    THIRD global, rather than indexing an array by device kind. The
 *    result is a dispatch path that misses the new device: the existing
 *    code branches on the device kind, and a new global is not part of
 *    that branch.
 *
 *    This one is deliberately CONSERVATIVE. Detecting "the model should
 *    have used an array" from text alone is a judgement, and a wrong
 *    judgement escalates a correct answer. So the check only fires on the
 *    unambiguous shape: the answer introduces a NEW global whose name
 *    follows the codebase's own per-device global convention AND the
 *    answer already contains the per-device array it should have used.
 */

export interface ContractCheck {
  name: string;
  passed: boolean;
  weight: number;
  detail?: string;
}

export interface ContractSignal {
  score: number;
  checks: ContractCheck[];
  shouldEscalate: boolean;
}

export interface ContractConfig {
  enabled: boolean;
  escalationThreshold: number;
  enabledChecks?: string[];
  /**
   * The names of the per-device globals the codebase already has. A
   * model that adds a new one is using a global where the codebase uses
   * an array.
   */
  knownDeviceGlobals?: string[];
}

export const DEFAULT_ENABLED_CONTRACT_CHECKS: string[] = [];

export const CONTRACT_CHECKS = {
  'handler-not-registered': {
    frequency: null,
    weight: 0.20,
    rationale:
      'A handler function that is defined but never assigned into the '
      + 'handler table is unreachable: the event dispatches to the default '
      + 'handler and the function never runs. The source still compiles.',
  },

  'global-instead-of-array': {
    frequency: null,
    weight: 0.15,
    rationale:
      'This codebase dispatches per device through an array indexed by '
      + 'device kind. A new per-device GLOBAL is not part of the branch '
      + 'that dispatches, so the new device is silently never dispatched.',
  },
} as const;

export type ContractCheckId = keyof typeof CONTRACT_CHECKS;

/**
 * The handler table pattern: an array of function pointers indexed by an
 * enum, plus the assignment site.
 *
 * `void (*app_event_handlers[kNumEventTypes])(s32 data) = { handler_Ignore };`
 */
const HANDLER_TABLE_RE =
  /void\s*\(\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*([A-Za-z0-9_]+)\s*\]\s*\)\s*\(/g;

/**
 * A handler-table assignment: `app_event_handlers[ kEventFoo ] = &handle_Foo ;`
 */
const HANDLER_ASSIGN_RE =
  /([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*([A-Za-z0-9_]+)\s*\]\s*=\s*&?\s*([A-Za-z_][A-Za-z0-9_]*)/g;

/**
 * A handler DEFINITION: `static void handle_Adc0(s32 data) { ... }`
 */
const HANDLER_DEF_RE =
  /(?:static\s+|inline\s+|extern\s+)*void\s+([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)\s*\{/g;

/**
 * Find a handler function that is defined but never registered.
 *
 * The shape: a function whose name follows the codebase's handler
 * convention (`handle_*`, `*_handler`, `*_handler_t`) and which is never
 * assigned into a handler table.
 *
 * The convention matters: without it, EVERY function in the answer that
 * is not called would be reported, and the check would fire on
 * everything. The convention is what makes it specific to handlers.
 */
export function findUnregisteredHandlers(code: string): string[] {
  // The tables this codebase dispatches through.
  const tables = new Set<string>();
  let m: RegExpExecArray | null;
  const tableRe = new RegExp(HANDLER_TABLE_RE.source, 'g');
  while ((m = tableRe.exec(code)) !== null) tables.add(m[1]);

  // Everything assigned into any indexed table.
  const assigned = new Set<string>();
  const assignRe = new RegExp(HANDLER_ASSIGN_RE.source, 'g');
  while ((m = assignRe.exec(code)) !== null) {
    assigned.add(m[3]);
    // `table[idx] = &handler` and `table[idx] = handler` both count.
    assigned.add(m[3].replace(/^&/, ''));
  }

  // The handler definitions.
  const defined: string[] = [];
  const defRe = new RegExp(HANDLER_DEF_RE.source, 'g');
  while ((m = defRe.exec(code)) !== null) defined.push(m[1]);

  // A handler is one the codebase would dispatch through a table.
  const isHandlerName = (n: string): boolean =>
    /^handle_/.test(n) || /_handler$/.test(n) || /^.*_handler_\w+$/.test(n);

  const unregistered = defined.filter(
    n => isHandlerName(n) && !assigned.has(n) && !tables.has(n),
  );
  return [...new Set(unregistered)].sort();
}

/**
 * Find a per-device GLOBAL where the codebase uses an array.
 *
 * The shape: the answer declares a NEW global whose name follows the
 * codebase's per-device global convention (`<device>_<kind>_handler`),
 * while the answer ALSO contains the per-device array that a new device
 * kind should have been added to.
 *
 * Without the second condition, the check would fire on the codebase's
 * OWN globals -- which are correct, and which the Aleph pack explicitly
 * documents. The condition is what makes this a defect check rather than
 * a style check.
 */
export function findGlobalsInsteadOfArrays(
  code: string,
  knownDeviceGlobals: string[] = [],
): string[] {
  const known = new Set(knownDeviceGlobals);

  // The per-device globals the answer declares.
  const globals = new Set<string>();
  const globalRe =
    /^\s*(?:static\s+)?(?:const\s+)?[A-Za-z_][A-Za-z0-9_]*\s*\*?\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:=[^;]*)?;/gm;
  let m: RegExpExecArray | null;
  while ((m = globalRe.exec(code)) !== null) globals.add(m[1]);

  // The per-device ARRAY the answer uses. The shape is a declared array
  // indexed by a device-kind enum.
  const arrays = new Set<string>();
  const arrayRe =
    /[A-Za-z_][A-Za-z0-9_]*\s*\(\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*[A-Za-z0-9_]+\s*\]\s*\)/g;
  while ((m = arrayRe.exec(code)) !== null) arrays.add(m[1]);

  if (arrays.size === 0) return [];

  // A global is device-shaped when it names a device and a kind. The
  // codebase's own are three-segment (`monome_grid_key_handler`) or
  // four-segment (`monome_tilt_key_handler`) -- the shape is
  // `<device>_<kind>_handler`, with an optional extra segment.
  const deviceGlobal = /^[a-z][a-z0-9]*(_[a-z][a-z0-9]*)+_handler$/;

  const offenders: string[] = [];
  for (const g of globals) {
    if (known.has(g)) continue;
    if (!deviceGlobal.test(g)) continue;
    // It must not be one of the arrays the answer already uses.
    if (arrays.has(g)) continue;
    offenders.push(g);
  }
  return offenders.sort();
}

/**
 * Run the contract checks against a model's answer.
 *
 * Same shape as `scoreEmbedded`: a check that found nothing to inspect is
 * excluded from the denominator rather than passing vacuously.
 */
export function scoreContracts(
  output: string,
  config?: Partial<ContractConfig>,
): ContractSignal {
  const cfg: ContractConfig = {
    enabled: config?.enabled ?? true,
    escalationThreshold: config?.escalationThreshold ?? 0.45,
    enabledChecks: config?.enabledChecks ?? DEFAULT_ENABLED_CONTRACT_CHECKS,
    knownDeviceGlobals: config?.knownDeviceGlobals ?? [],
  };

  if (!cfg.enabled) {
    return { score: 1.0, checks: [], shouldEscalate: false };
  }

  const active = new Set(cfg.enabledChecks);
  const checks: ContractCheck[] = [];

  // Only C-family answers are judged.
  //
  // The C markers here are deliberately BROADER than the ones in
  // embeddedConfidence.ts, because the contract patterns are C declarations
  // that do not need a typedef or a struct: a handler table declaration
  // (`void (*app_event_handlers[kNumEventTypes])(s32 data) = {...}`) is
  // recognisably C on its own. Without the broader markers the check
  // never ran on the very answers it was written for.
  // NOTE: the function-pointer-array alternative starts with `\(` and
  // NOT `\b\(` -- there is no word boundary between a space and an
  // opening parenthesis, so the boundary made the alternative
  // unreachable.
  const cLike = /(?:typedef\s+enum|#include\s*[<"]|\bstruct\s+\w+\s*\{|\bvoid\s+\w+\s*\([^)]*\)\s*\{|\(\s*\*\s*\w+\s*\[|\bstatic\s+void\s+\w+\s*\()/;
  if (!cLike.test(output)) {
    return { score: 1.0, checks: [], shouldEscalate: false };
  }

  if (active.has('handler-not-registered')) {
    const unregistered = findUnregisteredHandlers(output);
    const passed = unregistered.length === 0;
    checks.push({
      name: 'contract-handler-not-registered',
      passed,
      weight: CONTRACT_CHECKS['handler-not-registered'].weight,
      detail: passed
        ? 'every handler is registered in a dispatch table'
        : `defined but never registered: ${unregistered.join(', ')}`,
    });
  }

  if (active.has('global-instead-of-array')) {
    const globals = findGlobalsInsteadOfArrays(output, cfg.knownDeviceGlobals);
    const passed = globals.length === 0;
    checks.push({
      name: 'contract-global-instead-of-array',
      passed,
      weight: CONTRACT_CHECKS['global-instead-of-array'].weight,
      detail: passed
        ? 'no per-device global where an array is used'
        : `per-device global(s) where the codebase uses an array: ${globals.join(', ')}`,
    });
  }

  const effective = checks.filter(c => c.weight > 0);
  const totalWeight = effective.reduce((s, c) => s + c.weight, 0);
  const passedWeight = effective.filter(c => c.passed).reduce((s, c) => s + c.weight, 0);
  const score = totalWeight > 0 ? passedWeight / totalWeight : 1.0;

  return {
    score: Math.round(score * 100) / 100,
    checks,
    shouldEscalate: score < cfg.escalationThreshold,
  };
}
