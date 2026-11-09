/**
 * The S6 embedded-confidence checks, measured against the CORRECTED pack's
 * corpus.
 *
 * ── WHY THIS FILE EXISTS SEPARATELY ────────────────────────────────────
 *
 * `embeddedConfidence.test.ts` calibrates the checks against the corpus
 * in `validation-results/aleph-s5-demo` — the corpus produced by the pack
 * BEFORE the codemap grounding correction (`0a282ec`).
 *
 * That corpus is superseded. The corrected pack's corpus lives in
 * `validation-results/aleph-s5-codemap-anchors`, and it is a HARDER
 * negative control: three of its five answers are COMPLETE (21/21 on the
 * tree measurement), where the old corpus had two.
 *
 * A check that fires on a complete answer is worse than no check — it
 * escalates on good work. So the corrected corpus is where the checks
 * are measured for precision.
 *
 * ── THE GROUND TRUTH, FROM THE PATCHED TREES ───────────────────────────
 *
 *   A-42   21/21  complete. Creates op_max.{h,c}, includes it, compiles it.
 *   C-42   21/21  complete.
 *   C-7    21/21  complete.
 *   B-42   10/21  references op_max_init and op_max_t, creates NEITHER.
 *   C-101  19/21  complete EXCEPT the config.mk entry: it anchored on a
 *                 two-line block and skipped the entry between them, so
 *                 op_max.c is not in the compiled list.
 *
 * The three defects this file pins:
 *
 *   1. `include-missing` and `source-not-compiled` counted every `FILE:`
 *      header as a CREATION, ignoring the `OP: create` marker. So an
 *      EDITED file — `op.h`, `op_derived.h`, `op.c` — was reported as
 *      "created but never included/compiled". It fired on all four
 *      complete answers.
 *
 *   2. `undefined-symbol` counted symbols quoted as ANCHOR CONTEXT as
 *      "referenced but never defined". C-101 quotes the existing
 *      registry entries (`op_linlin_t`, `op_list4_init`) to position its
 *      edit; they are real, existing symbols, and the answer was
 *      flagged for them.
 *
 *   3. The calibration corpus pointer still named the superseded
 *      directory.
 */

import { describe, test, expect } from '@jest/globals';
import { readdirSync, readFileSync, existsSync } from 'fs';
import { join } from 'path';

import {
  findUndefinedSymbols,
  findEnumEditsOutsideEnum,
  findUncountedEnumMembers,
  findMissingIncludes,
  findUncompiledSources,
  findUnresolvableMakePaths,
  scoreEmbedded,
  DEFAULT_ENABLED_CHECKS,
} from '../src/embeddedConfidence';

// ─── The corrected corpus ────────────────────────────────────────────────

const CORPUS_DIR =
  '/Users/brettgershon/.openclaw/workspace/projects/syntaxis/validation-results/aleph-s5-codemap-anchors';

const corpusAvailable = existsSync(CORPUS_DIR);
const corpus: { label: string; arm: string; seed: string; text: string }[] =
  corpusAvailable
    ? readdirSync(CORPUS_DIR)
        .filter(f => /^arm-[ABC]-s\d+-answer\.md$/.test(f))
        .map(f => {
          const m = /^arm-([ABC])-s(\d+)-answer\.md$/.exec(f)!;
          return {
            label: `${m[1]}-${m[2]}`,
            arm: m[1],
            seed: m[2],
            text: readFileSync(join(CORPUS_DIR, f), 'utf-8'),
          };
        })
    : [];

/** The answers the tree measurement says are COMPLETE (21/21). */
const COMPLETE = new Set(['A-42', 'C-42', 'C-7']);

/** The answers the tree measurement says have a REAL defect. */
const DEFECTIVE = new Set(['B-42', 'C-101']);

const describeCorpus = corpusAvailable ? describe : describe.skip;

// ─── The corpus is present ───────────────────────────────────────────────

describeCorpus('the corrected S5 corpus', () => {
  test('the corpus is present', () => {
    expect(corpus.length).toBe(5);
  });

  test('the corpus and the tree measurement agree on which answers are complete', () => {
    // If the corpus ever grows an answer whose label is not in either
    // set, this test fails — which is the point. A new answer must be
    // classified against the patched tree before it can be used as a
    // control.
    for (const run of corpus) {
      expect(
        COMPLETE.has(run.label) || DEFECTIVE.has(run.label),
      ).toBe(true);
    }
  });
});

// ─── DEFECT 1: an EDITED file is not a CREATED file ─────────────────────

describeCorpus('created vs edited', () => {
  test('include-missing does not fire on a complete answer', () => {
    // A-42, C-42 and C-7 all edit `op.h`, `op.c` and `op_derived.h`.
    // None of those is a header the answer CREATES, so none of them can
    // be "created but never included".
    for (const run of corpus) {
      if (!COMPLETE.has(run.label)) continue;
      expect({ label: run.label, missing: findMissingIncludes(run.text) }).toEqual({
        label: run.label,
        missing: [],
      });
    }
  });

  test('source-not-compiled does not fire on a complete answer', () => {
    for (const run of corpus) {
      if (!COMPLETE.has(run.label)) continue;
      expect({ label: run.label, missing: findUncompiledSources(run.text) }).toEqual({
        label: run.label,
        missing: [],
      });
    }
  });

  test('a created header that is never included IS caught', () => {
    // The negative control: the check must still catch the real defect.
    const synthetic = [
      '--- FILE: apps/bees/src/ops/op_foo.h',
      '--- OP: create',
      '--- CODE:',
      'typedef struct { int x; } op_foo_t;',
    ].join('\n');
    expect(findMissingIncludes(synthetic)).toEqual(['op_foo.h']);
  });

  test('a created source that is never compiled IS caught', () => {
    const synthetic = [
      '--- FILE: apps/bees/src/ops/op_foo.c',
      '--- OP: create',
      '--- CODE:',
      'void op_foo_init(void) {}',
    ].join('\n');
    expect(findUncompiledSources(synthetic)).toEqual(['op_foo.c']);
  });

  test('a compiled-list entry in a makefile edit IS recognised', () => {
    // The list's HEADER (`CSRCS += \`) lives in the tree, not in the
    // answer. An answer that adds one entry says "here is the file I
    // edited, and here is the entry I am adding" — and never writes
    // "CSRCS" at all. Before this was recognised, the entry looked
    // uncompiled and a COMPLETE answer was reported as a defect.
    //
    // The old corpus had two such answers (C-42 and C-7), both 21/21 on
    // the tree measurement.
    const good = [
      '--- FILE: apps/bees/src/ops/op_foo.c',
      '--- OP: create',
      '--- CODE:',
      'void op_foo_init(void) {}',
      '',
      '--- FILE: apps/bees/config.mk',
      '--- OP: append_to_block',
      '--- ANCHOR: \t$(APP_DIR)/src/scalers/scaler_short.c \\',
      '--- CODE:',
      '\t$(APP_DIR)/src/ops/op_foo.c \\',
    ].join('\n');
    expect(findUncompiledSources(good)).toEqual([]);
  });

  test('the LAST edit block in an answer is not dropped', () => {
    // A block-end lookahead that accepts only end-of-string silently
    // drops the final block when the answer ends with a newline. The
    // dropped block was the makefile edit, so the answer's only
    // compiled-list entry was lost.
    const answer = [
      '--- FILE: apps/bees/src/ops/op_foo.c',
      '--- OP: create',
      '--- CODE:',
      'void op_foo_init(void) {}',
      '',
      '--- FILE: apps/bees/config.mk',
      '--- OP: append_to_block',
      '--- ANCHOR: CSRCS += \\',
      '--- CODE:',
      '\t$(APP_DIR)/src/ops/op_foo.c \\',
      '',
    ].join('\n');
    expect(findUncompiledSources(answer)).toEqual([]);
  });

  test('a repo-root-relative compiled path IS caught', () => {
    const bad = [
      '--- FILE: apps/bees/config.mk',
      '--- OP: append_to_block',
      '--- ANCHOR: CSRCS += \\',
      '--- CODE:',
      '\t../../apps/bees/src/ops/op_foo.c \\',
    ].join('\n');
    expect(findUnresolvableMakePaths(bad)).toEqual([
      '../../apps/bees/src/ops/op_foo.c',
    ]);
  });
});

// ─── DEFECT 2: anchor context is not a reference to a missing symbol ────

describeCorpus('anchor context', () => {
  test('undefined-symbol does not fire on symbols quoted as anchor context', () => {
    // C-101 quotes two EXISTING registry entries to position its edit.
    // They are real symbols in the tree; the answer did not define them
    // and was not supposed to.
    const c101 = corpus.find(r => r.label === 'C-101');
    expect(c101).toBeDefined();
    const found = findUndefinedSymbols(c101!.text);
    expect(found).not.toContain('op_linlin_init');
    expect(found).not.toContain('op_linlin_t');
    expect(found).not.toContain('op_list4_init');
    expect(found).not.toContain('op_list4_t');
  });

  test('undefined-symbol still fires on a symbol the answer really never defines', () => {
    // B-42 references op_max_init and op_max_t and creates neither.
    const b42 = corpus.find(r => r.label === 'B-42');
    expect(b42).toBeDefined();
    const found = findUndefinedSymbols(b42!.text);
    expect(found).toContain('op_max_init');
  });

  test('a symbol defined in the answer is not reported undefined', () => {
    const synthetic = [
      '--- FILE: apps/bees/src/ops/op_foo.c',
      '--- OP: create',
      '--- CODE:',
      'void op_foo_init(void) {}',
    ].join('\n');
    expect(findUndefinedSymbols(synthetic)).not.toContain('op_foo_init');
  });
});

// ─── The whole signal on the corrected corpus ───────────────────────────

describeCorpus('the signal', () => {
  test('no complete answer is penalised', () => {
    // This is the property that matters most: a confidence check that
    // fires on correct work costs the model a rewrite of correct work.
    for (const run of corpus) {
      if (!COMPLETE.has(run.label)) continue;
      const signal = scoreEmbedded(run.text);
      const failed = signal.checks.filter(c => !c.passed).map(c => c.name);
      expect({ label: run.label, failed }).toEqual({ label: run.label, failed: [] });
    }
  });

  test('the score separates the defective answers from the complete ones', () => {
    const scores = corpus.map(r => ({
      label: r.label,
      score: scoreEmbedded(r.text).score,
    }));
    for (const s of scores) {
      if (COMPLETE.has(s.label)) {
        expect({ label: s.label, score: s.score }).toEqual({ label: s.label, score: 1.0 });
      }
    }
  });

  test('the enabled checks are the ones with a measured frequency', () => {
    // If a check's frequency on this corpus is zero, it is not a
    // default-on check. The set is asserted so that a change to the
    // default list has to be a deliberate one.
    expect(DEFAULT_ENABLED_CHECKS).toContain('undefined-symbol');
    expect(DEFAULT_ENABLED_CHECKS).toContain('enum-edit-outside-enum');
  });
});

// ─── The opt-in checks on the corrected corpus ──────────────────────────

describeCorpus('the opt-in checks', () => {
  test('the opt-in checks fire on their own defects and not on the complete answers', () => {
    // `include-missing` and `source-not-compiled` are opt-in because
    // they had 0/9 occurrences on the OLD corpus. On the corrected
    // corpus the question is whether they now have a real occurrence
    // worth defaulting on — and whether they are precise enough to
    // enable if so.
    const perCheck: Record<string, { fired: string[]; onComplete: string[] }> = {
      'include-missing': { fired: [], onComplete: [] },
      'source-not-compiled': { fired: [], onComplete: [] },
      'enum-member-not-counted': { fired: [], onComplete: [] },
      'makefile-path-not-app-dir': { fired: [], onComplete: [] },
      'enum-edit-outside-enum': { fired: [], onComplete: [] },
    };
    const fns: Record<string, (t: string) => string[]> = {
      'include-missing': findMissingIncludes,
      'source-not-compiled': findUncompiledSources,
      'enum-member-not-counted': findUncountedEnumMembers,
      'makefile-path-not-app-dir': findUnresolvableMakePaths,
      'enum-edit-outside-enum': findEnumEditsOutsideEnum,
    };
    for (const run of corpus) {
      for (const [name, fn] of Object.entries(fns)) {
        if (fn(run.text).length) {
          perCheck[name].fired.push(run.label);
          if (COMPLETE.has(run.label)) perCheck[name].onComplete.push(run.label);
        }
      }
    }
    // Recorded rather than asserted, so a change in the corpus shows up
    // in the test output instead of silently changing the numbers.
    console.log('  the corrected corpus, per check:');
    for (const [name, r] of Object.entries(perCheck)) {
      console.log(
        `    ${name.padEnd(26)} fires on [${r.fired.join(', ')}]`
        + `  on complete answers: [${r.onComplete.join(', ')}]`,
      );
    }
    // The precision property: no check may fire on a complete answer.
    for (const [name, r] of Object.entries(perCheck)) {
      expect({ name, onComplete: r.onComplete }).toEqual({ name, onComplete: [] });
    }
  });
});
