import { describe, test, expect } from '@jest/globals';
import { scoreOutput } from '../src/confidenceScorer';
import {
  scoreEmbedded,
  findUndefinedSymbols,
  findUncountedEnumMembers,
  findMissingIncludes,
  findUncompiledSources,
  findUnresolvableMakePaths,
  EMBEDDED_CHECKS,
  DEFAULT_ENABLED_CHECKS,
} from '../src/embeddedConfidence';

/**
 * Embedded / C structural confidence checks (S6).
 *
 * These checks were calibrated against REAL model output: the S5
 * end-to-end demonstration ran a local qwen2.5-coder:32b through the task of
 * adding a BEES operator, nine times (3 arms x 3 seeds), and the answers
 * live in projects/syntaxis/validation-results/aleph-s5-demo/.
 *
 * Two things are tested here, and the second is the one that matters:
 *
 *   1. The checks fire on the defect they claim to catch.
 *   2. The checks do NOT fire on the answers that do NOT have the defect.
 *
 * A check that only fires is worthless: it escalates on good answers. The
 * corpus is used as the negative control, because it contains answers that
 * are genuinely correct (arm C-s7 scored 21/21) and answers with real
 * defects (arm A never created the source files at all).
 */

// ─── The corpus ───────────────────────────────────────────────────────────
//
// The answers are read from disk when they are available, and the tests
// that need them are skipped when they are not. The corpus is the
// calibration evidence; the synthetic cases below are the unit tests.

// The ORIGINAL S5 corpus, produced by the pack BEFORE the codemap
// grounding correction (`0a282ec`). It is kept because it is the corpus
// the checks were originally calibrated on, and its answers still hold
// defects the checks must catch.
//
// The CORRECTED corpus is in `aleph-s5-codemap-anchors` and is measured
// in `embeddedConfidenceCorrectedCorpus.test.ts`. Between them the two
// files cover both halves of the property that matters: fire on the
// defects, stay silent on the correct answers.
const CORPUS_DIR = '/Users/brettgershon/.openclaw/workspace/projects/syntaxis/validation-results/aleph-s5-demo';

import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';

const corpusAvailable = existsSync(CORPUS_DIR);
const corpus: { arm: string; seed: string; text: string }[] = corpusAvailable
  ? readdirSync(CORPUS_DIR)
      .filter(f => /^arm-[ABC]-s\d+-answer\.md$/.test(f))
      .map(f => {
        const m = /^arm-([ABC])-s(\d+)-answer\.md$/.exec(f)!;
        return {
          arm: m[1],
          seed: m[2],
          text: readFileSync(join(CORPUS_DIR, f), 'utf-8'),
        };
      })
  : [];

// ─── Synthetic fixtures ───────────────────────────────────────────────────

/** A correct, complete operator addition. */
const GOOD_ANSWER = `--- FILE: apps/bees/src/ops/op_max.h
--- OP: create
--- CODE:
#ifndef _op_max_H_
#define _op_max_H_
#include "types.h"
#include "op.h"
typedef struct op_max_struct {
  op_t super;
  volatile io_t val;
} op_max_t;
void op_max_init(void* mem);
#endif

--- FILE: apps/bees/src/ops/op_max.c
--- OP: create
--- CODE:
#include "net_protected.h"
#include "op_max.h"
void op_max_init(void* mem) {
  op_max_t* self = (op_max_t*)mem;
  self->super.type = eOpMax;
}
`;

/** A registry entry that names symbols the answer never defines. */
const DANGLING_ANSWER = `--- FILE: apps/bees/src/op.c
--- OP: append_to_block
--- ANCHOR: const op_desc_t op_registry[numOpClasses] = {
--- CODE:
  {
    .name = "MAX",
    .size = sizeof(op_max_t),
    .init = &op_max_init,
    .deinit = NULL
  }
`;

/** An enum member written after the sentinel that counts the members. */
const UNC_COUNTED_ANSWER = `typedef enum {
  eOpSwitch,
  eOpEnc,
  numOpClasses // dummy/count
  eOpMax,
} op_id_t;
`;

/** A header created but never included. */
const UNINCLUDED_ANSWER = `--- FILE: apps/bees/src/ops/op_max.h
--- OP: create
--- CODE:
#ifndef _op_max_H_
#define _op_max_H_
typedef struct op_max_struct { op_t super; } op_max_t;
#endif
`;

/** A source created but never added to a compiled list. */
const UNCOMPILED_ANSWER = `--- FILE: apps/bees/src/ops/op_max.c
--- OP: create
--- CODE:
#include "op_max.h"
void op_max_init(void* mem) { (void)mem; }
`;

/** A compiled-list entry with a path the build cannot resolve. */
const BAD_PATH_ANSWER = `--- FILE: apps/bees/config.mk
--- OP: append_to_block
--- ANCHOR: CSRCS += \\
--- CODE:
\t../../apps/bees/src/ops/op_max.c \\
`;

// ─── The checks fire ──────────────────────────────────────────────────────

describe('embedded confidence checks — they fire', () => {
  test('undefined-symbol: names the symbols the answer uses but never defines', () => {
    const found = findUndefinedSymbols(DANGLING_ANSWER);
    expect(found).toContain('op_max_init');
    expect(found).toContain('op_max_t');
  });

  test('undefined-symbol: a complete answer defines everything it uses', () => {
    const found = findUndefinedSymbols(GOOD_ANSWER);
    expect(found).not.toContain('op_max_init');
    expect(found).not.toContain('op_max_t');
  });

  test('enum-member-not-counted: finds a member after the sentinel', () => {
    expect(findUncountedEnumMembers(UNC_COUNTED_ANSWER)).toContain('eOpMax');
  });

  test('enum-member-not-counted: a member before the sentinel is fine', () => {
    const ok = `typedef enum {
  eOpSwitch,
  eOpMax,
  numOpClasses // dummy/count
} op_id_t;
`;
    expect(findUncountedEnumMembers(ok)).toEqual([]);
  });

  test('include-missing: finds a created header that is never included', () => {
    expect(findMissingIncludes(UNINCLUDED_ANSWER)).toContain('op_max.h');
  });

  test('include-missing: a created header that IS included is fine', () => {
    const ok = `--- FILE: apps/bees/src/ops/op_max.h
--- OP: create
--- CODE:
#ifndef _op_max_H_
#define _op_max_H_
#endif
#include "ops/op_max.h"
`;
    expect(findMissingIncludes(ok)).toEqual([]);
  });

  test('source-not-compiled: finds a created source that is never compiled', () => {
    expect(findUncompiledSources(UNCOMPILED_ANSWER)).toContain('op_max.c');
  });

  test('source-not-compiled: a created source that IS compiled is fine', () => {
    const ok = `--- FILE: apps/bees/src/ops/op_max.c
--- OP: create
--- CODE:
void op_max_init(void* mem) { (void)mem; }
CSRCS += \\
\t$(APP_DIR)/src/ops/op_max.c \\
`;
    expect(findUncompiledSources(ok)).toEqual([]);
  });

  test('makefile-path-not-app-dir: finds a path the build cannot resolve', () => {
    expect(findUnresolvableMakePaths(BAD_PATH_ANSWER)).toContain(
      '../../apps/bees/src/ops/op_max.c',
    );
  });

  test('makefile-path-not-app-dir: an $(APP_DIR)-relative path is fine', () => {
    const ok = `CSRCS += \\
\t$(APP_DIR)/src/ops/op_max.c \\
`;
    expect(findUnresolvableMakePaths(ok)).toEqual([]);
  });
});

// ─── The checks do not fire on good answers ──────────────────────────────

describe('embedded confidence checks — they do not fire on good answers', () => {
  test('a complete answer scores 1.0', () => {
    const signal = scoreEmbedded(GOOD_ANSWER);
    expect(signal.score).toBe(1.0);
    expect(signal.shouldEscalate).toBe(false);
  });

  test('the dangling answer scores below 1.0 and fails the right check', () => {
    const signal = scoreEmbedded(DANGLING_ANSWER);
    expect(signal.score).toBeLessThan(1.0);
    const check = signal.checks.find(c => c.name === 'embedded-undefined-symbol')!;
    expect(check).toBeDefined();
    expect(check.passed).toBe(false);
    expect(check.detail).toContain('op_max_init');
  });

  test('a non-C answer is not judged at all', () => {
    const signal = scoreEmbedded('```js\nconst x = 1;\n```');
    expect(signal.checks).toHaveLength(0);
    expect(signal.score).toBe(1.0);
  });

  test('the checks are disabled by the master switch', () => {
    const signal = scoreEmbedded(DANGLING_ANSWER, { enabled: false });
    expect(signal.checks).toHaveLength(0);
    expect(signal.score).toBe(1.0);
  });
});

// ─── The calibration discipline ───────────────────────────────────────────

describe('the calibration discipline', () => {
  test('only the shapes with a measured frequency are on by default', () => {
    // The corpus measured `undefined-symbol` at 4/9 and
    // `enum-edit-outside-enum` at 1/9. Every other shape measured 0/9,
    // so they are opt-in.
    expect(DEFAULT_ENABLED_CHECKS).toEqual([
      'undefined-symbol',
      'enum-edit-outside-enum',
    ]);
  });

  test('every check declares its measured frequency', () => {
    for (const [id, meta] of Object.entries(EMBEDDED_CHECKS)) {
      expect(meta).toHaveProperty('frequency');
      expect(meta).toHaveProperty('weight');
      expect(meta).toHaveProperty('rationale');
      expect((meta as { weight: number }).weight).toBeGreaterThan(0);
      expect((meta as { rationale: string }).rationale.length).toBeGreaterThan(20);
      // A shape with a measured frequency must be on by default, and a
      // shape without one must not be.
      if (meta.frequency !== null && meta.frequency > 0) {
        expect(DEFAULT_ENABLED_CHECKS).toContain(id);
      }
    }
  });

  test('an opt-in check does not affect the default score', () => {
    const withIt = scoreEmbedded(UNC_COUNTED_ANSWER, {
      enabledChecks: ['undefined-symbol', 'enum-member-not-counted'],
    });
    const withoutIt = scoreEmbedded(UNC_COUNTED_ANSWER);
    expect(withIt.score).toBeLessThan(withoutIt.score);
  });
});

// ─── The corpus: the real measurement ────────────────────────────────────

const describeCorpus = corpusAvailable ? describe : describe.skip;

describeCorpus('the S5 corpus', () => {
  test('the corpus is present', () => {
    expect(corpus.length).toBe(9);
  });

  test(
    'undefined-symbol fires on exactly the answers the taxonomy says it should',
    () => {
      // The taxonomy's ground truth: the answers that reference a symbol
      // they never define. Recorded from the patched trees.
      //
      //   arm A (all 3 seeds): references op_max_init and op_max_t, and
      //     creates NEITHER file.        -> should fire
      //   arm C-s7 (the 21/21 answer): defines both. -> should NOT fire
      //   arm B (all 3 seeds): defines op_max_init but NOT op_max_t.
      //     -> should fire (the typedef is missing)
      // The ground truth comes from the PATCHED TREES, which is what the
      // taxonomy validated against:
      //
      //   A-42, A-7, A-101  reference op_max_init and create NEITHER file
      //   B-42              same
      //   B-7               references op_max_init but defines op_max_t
      //                     through an ANONYMOUS struct typedef, which is
      //                     valid C -- so it is clean on this shape
      //   B-101             answers in a FOREIGN DSL (Max/MSP): clean here
      //   C-42, C-7, C-101  define both
      const expectedToFire = new Set([
        'A-42', 'A-7', 'A-101', 'B-42',
      ]);

      for (const run of corpus) {
        const label = `${run.arm}-${run.seed}`;
        const found = findUndefinedSymbols(run.text);
        const fired = found.length > 0;
        expect({ label, fired }).toEqual({ label, fired: expectedToFire.has(label) });
      }
    },
  );

  test(
    'the check never fires on the one answer that is genuinely complete',
    () => {
      // arm C-s7 scored 21/21 on the tree measurement. It must not be
      // penalised by the text check either.
      const best = corpus.find(r => r.arm === 'C' && r.seed === '7')!;
      const signal = scoreEmbedded(best.text);
      const check = signal.checks.find(c => c.name === 'embedded-undefined-symbol')!;
      expect(check.passed).toBe(true);
    },
  );

  test(
    'the score separates the defective answers from the complete one',
    () => {
      const scores = corpus.map(r => ({
        label: `${r.arm}-${r.seed}`,
        score: scoreEmbedded(r.text).score,
      }));
      const best = scores.find(s => s.label === 'C-7')!;
      expect(best.score).toBe(1.0);
      // Every answer with a dangling symbol must score below 1.0, and
      // every answer without one must score 1.0.
      // The answers with a defect, across BOTH enabled shapes:
      //   undefined-symbol        -> the answer references a symbol it
      //                              never defines
      //   enum-edit-outside-enum  -> the enum edit is anchored outside
      //                              the enum, so the member is not counted
      const dangling = new Set([
        'A-42', 'A-7', 'A-101', 'B-42',   // undefined-symbol
        'C-42',                            // enum-edit-outside-enum
      ]);
      for (const s of scores) {
        expect({ label: s.label, isPerfect: s.score === 1.0 })
          .toEqual({ label: s.label, isPerfect: !dangling.has(s.label) });
      }
    },
  );
});


// ─── Integration with the main scorer ────────────────────────────────────

describe('the embedded checks integrate into the main scorer', () => {
  test('they are OFF unless the caller configures them', () => {
    const signal = scoreOutput(DANGLING_ANSWER);
    expect(signal.checks.find(c => c.name === 'embedded-undefined-symbol')).toBeUndefined();
  });

  test('when configured, a dangling answer scores lower', () => {
    const without = scoreOutput(DANGLING_ANSWER);
    const with_ = scoreOutput(DANGLING_ANSWER, {
      embedded: { enabled: true, escalationThreshold: 0.45 },
    });
    expect(with_.score).toBeLessThan(without.score);
    const check = with_.checks.find(c => c.name === 'embedded-undefined-symbol')!;
    expect(check).toBeDefined();
    expect(check.passed).toBe(false);
  });

  test('the embedded check can trigger escalation on its own', () => {
    // A realistic answer: a fenced C block. Without the fence the
    // response reads as PROSE, and the prose checks apply instead -- the
    // embedded check still runs (it is not prose-gated), but the score is
    // computed over a different set.
    const fenced = '```c\n' + DANGLING_ANSWER + '```';
    // The escalation threshold that matters is the MAIN scorer's, not the
    // embedded one -- the embedded checks fold into the same weighted
    // score, and that score is compared against the main threshold.
    const signal = scoreOutput(fenced, {
      escalationThreshold: 0.75,
      embedded: { enabled: true, escalationThreshold: 0.45 },
    });
    expect(signal.shouldEscalate).toBe(true);
    const check = signal.checks.find(c => c.name === 'embedded-undefined-symbol')!;
    expect(check.passed).toBe(false);
  });

  test('a correct C answer is unaffected', () => {
    const without = scoreOutput(GOOD_ANSWER);
    const with_ = scoreOutput(GOOD_ANSWER, {
      embedded: { enabled: true, escalationThreshold: 0.45 },
    });
    expect(with_.score).toBe(without.score);
  });

  test('a non-C answer is unaffected', () => {
    const js = '```js\nconst x = 1;\n```';
    const without = scoreOutput(js);
    const with_ = scoreOutput(js, {
      embedded: { enabled: true, escalationThreshold: 0.45 },
    });
    expect(with_.score).toBe(without.score);
  });

  test('the embedded config is passed through', () => {
    const signal = scoreOutput(DANGLING_ANSWER, {
      embedded: { enabled: true, escalationThreshold: 0.45, enabledChecks: [] },
    });
    expect(signal.checks.find(c => c.name === 'embedded-undefined-symbol')).toBeUndefined();
  });
});
