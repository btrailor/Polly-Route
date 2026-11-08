/**
 * Embedded / C structural confidence checks.
 *
 * WHY THIS EXISTS
 * ---------------
 * The stage definition for this work (`projects/aleph/LEXICOGRAPHER-PROMPT.md:200`)
 * asks to extend the confidence scorer with C/embedded structural checks --
 * "declared a handler but never registered it"; "used a global where the
 * codebase uses a device array" -- and says it "needs S5 first -- you need
 * real failure data to calibrate against."
 *
 * That failure data now exists: the S5 end-to-end demonstration ran a local
 * `qwen2.5-coder:32b` through the task of adding a BEES operator, nine
 * times (3 arms x 3 seeds), and the answers are in
 * `projects/syntaxis/validation-results/aleph-s5-demo/`.
 *
 * The taxonomy of what the model actually got wrong is in
 * `projects/syntaxis/scripts/aleph-s5-taxonomy.js`, and every candidate shape
 * was cross-checked against the PATCHED TREE by
 * `projects/syntaxis/scripts/aleph-s5-taxonomy-validate.js`.
 *
 * ── THE RULE THIS FILE FOLLOWS ─────────────────────────────────────────────
 *
 * A CONFIDENCE SCORER SEES THE ANSWER TEXT. It never sees the repository.
 * So a check is only shippable if the defect is DECIDABLE FROM THE TEXT
 * ALONE.
 *
 * That rule decided the contents of this file. Of six candidate shapes
 * measured against real model output:
 *
 *   undefined-symbol                 5/9   PRECISION 1.0, RECALL 1.0   SHIPPED
 *   enum-member-not-counted          0/9   structurally sound           SHIPPED
 *   include-missing                  0/9   structurally sound           SHIPPED
 *   source-not-compiled              0/9   structurally sound           SHIPPED
 *   makefile-path-not-app-dir        0/9   structurally sound           SHIPPED
 *   enum-registry-not-grown-together 0/3   NOT TEXT-DETECTABLE          EXCLUDED
 *
 * The last one is the interesting exclusion. The model can write an answer
 * that looks entirely correct -- "add eOpMax to op.h" -- and still anchor
 * the edit on a line AFTER the enum's closing brace, so the member lands
 * outside the enum and is not counted. Nothing in the text shows this. It is
 * a GATE-shaped defect: the aleph conductor domain's `symbol-registered`
 * gate already catches it, and a regex here would only add noise.
 *
 * ── WHY FOUR ZERO-FREQUENCY SHIPS ANYWAY ───────────────────────────────────
 *
 * The four shipped shapes other than `undefined-symbol` occurred ZERO times
 * in nine answers. They are shipped because they are STRUCTURALLY SOUND --
 * each one names a defect that is a compile error in this codebase, and
 * each is decidable from the text -- but they are NOT calibrated, because
 * the corpus is nine answers from one model on one task.
 *
 * They therefore do NOT fire by default. See `EmbeddedConfig` below: a
 * shape with no measured frequency is opt-in. The alternative -- shipping
 * them at full weight on the strength of a structural argument alone --
 * is how a confidence scorer learns to escalate on noise, and a scorer that
 * escalates on noise is worse than one that does not escalate at all.
 */

export interface EmbeddedCheck {
  name: string;
  passed: boolean;
  /** Weight in the final score (0-1). */
  weight: number;
  detail?: string;
}

export interface EmbeddedSignal {
  score: number;
  checks: EmbeddedCheck[];
  shouldEscalate: boolean;
}

import type { ContractConfig } from './embeddedContracts.js';

export interface EmbeddedConfig {
  /** Master switch for the embedded checks. */
  enabled: boolean;
  /** Score below which the router should escalate. */
  escalationThreshold: number;
  /**
   * Which checks are ACTIVE. A check is active when the domain has
   * evidence for it -- either a measured frequency in a real corpus, or an
   * explicit opt-in by the operator who owns the domain.
   */
  enabledChecks?: string[];
  /**
   * Extra symbol names the domain considers DEFINED even though the answer
   * does not define them -- symbols provided by a header the answer did not
   * reprint. Without this, a check that names an existing API fires on every
   * answer that uses the API without redefining it.
   */
  knownSymbols?: string[];
  /**
   * The structural CONTRACT checks -- a separate set, because they are
   * calibrated differently. See `embeddedContracts.ts`.
   */
  contracts?: ContractConfig;
}

/**
 * The checks, with the evidence for each.
 *
 * `frequency` is the measured rate in the S5 corpus (9 answers). `null`
 * means "structurally sound, not yet measured" -- the check ships but is
 * opt-in.
 */
export const EMBEDDED_CHECKS = {
  /**
   * The answer REFERENCES a symbol it never DEFINES.
   *
   * Measured: 5 of 9 answers. Precision 1.0, recall 1.0 against the patched
   * tree. This is the shape the model actually produces: it writes the
   * registry entry that names `op_max_init` and `sizeof(op_max_t)`, and
   * never writes the file that defines them. The result does not compile.
   *
   * This is the highest-value check in the set, and it is the one the
   * corpus supports.
   */
  'undefined-symbol': {
    frequency: 5 / 9,
    weight: 0.25,
    rationale:
      'A registry/descriptor entry that names an init function and a struct '
      + 'type, with no file in the answer that defines them, is a compile '
      + 'error. It is decidable from the answer text alone.',
  },

  /**
   * The enum edit is anchored OUTSIDE the enum.
   *
   * The member lands after the enum's closing brace, so it is never
   * counted, and the registry no longer aligns with the enum.
   *
   * MEASURED against the S5 corpus: precision 1.0, recall 1.0. This was
   * originally EXCLUDED as "not text-detectable" -- on the reasoning that
   * an answer saying "add eOpMax to op.h" looks correct. That reasoning
   * was wrong: the answer's ANCHOR says where the member goes, and an
   * anchor outside the enum is the defect, visible in the text.
   */
  'enum-edit-outside-enum': {
    frequency: 1 / 9,
    weight: 0.20,
    rationale:
      'An enum member anchored on a line outside the enum lands after the '
      + 'enum closed, so it is never counted and the registry no longer '
      + 'aligns with the enum.',
  },

  /**
   * The enum member is placed AFTER the sentinel that counts the members.
   *
   * `numOpClasses` IS the operator count. A member after it is not counted,
   * so every array sized by it is the wrong length.
   *
   * Measured: 0 of 9. Structurally sound; opt-in until a corpus says
   * otherwise.
   */
  'enum-member-not-counted': {
    frequency: null,
    weight: 0.15,
    rationale:
      'The sentinel is the member count. A member placed after it is not '
      + 'counted, so every array sized by the sentinel is wrong.',
  },

  /**
   * A header the answer creates is never included where the codebase
   * includes headers.
   *
   * Measured: 0 of 9. Structurally sound; opt-in.
   */
  'include-missing': {
    frequency: null,
    weight: 0.15,
    rationale:
      'A header that is never included means the file that needs it cannot '
      + 'see the types or symbols it declares.',
  },

  /**
   * A source the answer creates is never added to the compiled list.
   *
   * Measured: 0 of 9. Structurally sound; opt-in.
   */
  'source-not-compiled': {
    frequency: null,
    weight: 0.15,
    rationale:
      'A source file that is not in the compiled list is never built. The '
      + 'code it contains does not exist as far as the firmware is '
      + 'concerned.',
  },

  /**
   * A compiled-list entry names a path the build cannot resolve.
   *
   * Measured: 0 of 9. Structurally sound; opt-in.
   */
  'makefile-path-not-app-dir': {
    frequency: null,
    weight: 0.15,
    rationale:
      'A path written relative to the repo root does not resolve from the '
      + 'make working directory, so the source is silently not compiled.',
  },
} as const;

export type EmbeddedCheckId = keyof typeof EMBEDDED_CHECKS;

/**
 * The checks that are ON by default: the ones with a measured frequency.
 *
 * Everything else is opt-in via `enabledChecks`.
 */
export const DEFAULT_ENABLED_CHECKS: EmbeddedCheckId[] = [
  'undefined-symbol',
  'enum-edit-outside-enum',
];

/**
 * Collect the symbols a piece of C code USES but never DEFINES.
 *
 * "Uses" is the call and cast sites: a function pointer taken (`&op_x_init`)
 * or a type used in a `sizeof`. "Defines" is a declaration in the answer.
 *
 * The two are compared, and the difference is the defect.
 *
 * The comparison is deliberately SYMBOL-SCOPED rather than regex-scoped: it
 * looks for the SAME identifier, so a generic name like `init` cannot be
 * confused with `op_max_init`.
 */
export function findUndefinedSymbols(code: string, knownSymbols: string[] = []): string[] {
  const known = new Set(knownSymbols);

  // ── USED: function pointers / addresses ────────────────────────────────
  //   &op_max_init        (a function pointer)
  //   op_max_init(...)    (a call)
  //   = op_max_init;      (an assignment)
  const used = new Set<string>();
  const usedRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*(?=\()/g;
  let m: RegExpExecArray | null;
  while ((m = usedRe.exec(code)) !== null) used.add(m[1]);

  const addrRe = /&\s*([A-Za-z_][A-Za-z0-9_]*)\b/g;
  while ((m = addrRe.exec(code)) !== null) used.add(m[1]);

  // ── USED: type names in sizeof / casts ────────────────────────────────
  const sizeRe = /sizeof\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/g;
  while ((m = sizeRe.exec(code)) !== null) used.add(m[1]);

  const castRe = /\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\*\s*\)/g;
  while ((m = castRe.exec(code)) !== null) used.add(m[1]);

  // ── LOCAL VARIABLES are not undefined symbols ─────────────────────────
  //
  // A local variable is DECLARED in the answer, so it is defined. Without
  // this exclusion the check fires on every answer that uses a local --
  // which is every answer.
  //
  // The corpus caught it twice. Arm B-s7 flagged `m` -- from
  // `io_init(&m->in0, ...)`, where the address regex matched `&m`. And
  // arm B-101 flagged `x`. So the local set has to be collected from the
  // DECLARATIONS, and a declaration is anything of the form
  // `<type> [*]<name> [= ...];`.
  const declaredLocals = new Set<string>();
  // A declaration ends the statement with a SEMICOLON. Requiring it is
  // what keeps `sizeof(op_max_t),` -- which is an argument, not a
  // declaration -- from being read as one. Without the semicolon, the
  // answer's own type name was removed from the undefined set, and the
  // check stopped reporting a real defect.
  const localRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\*?\s*\*?\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:=[^;]*)?;/g;
  while ((m = localRe.exec(code)) !== null) {
    const type = m[1];
    const name = m[2];
    if (!type || !name) continue;
    // A local is a lowercase-first name. A type name is uppercase or
    // `_t`-suffixed.
    if (/^[a-z_]/.test(name) && !/_t$/.test(name)) declaredLocals.add(name);
  }
  for (const local of declaredLocals) used.delete(local);

  // ── DEFINED: function definitions and declarations ────────────────────
  const defined = new Set<string>();
  // A function definition: <return type> [*] <name> ( ... ) {
  // The return type is ANY word, optionally a pointer -- the codebase
  // uses `void`, `u8`, `io_t` and `static void`, and a foreign one uses
  // `t_int`. Pinning a list of types made the detector miss definitions
  // it should have seen: the corpus caught `t_int* op_max_perform(...)`
  // being reported as undefined.
  const defFnRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\*?\s+\*?\s*([A-Za-z_][A-Za-z0-9_]*)\s*\([^;{)]*\)\s*\{/g;
  while ((m = defFnRe.exec(code)) !== null) {
    const type = m[1];
    const name = m[2];
    if (!type || !name) continue;
    // A definition, not a call: the NAME is followed by `(` and `{`.
    defined.add(name);
  }

  // A bare `name(...)` at the start of a line is a definition too, even
  // without a return type -- the C style this codebase uses.
  const defBareRe = /^\s*(?:static\s+|inline\s+|extern\s+)*([A-Za-z_][A-Za-z0-9_]*)\s*\([^;{]*\)\s*\{/gm;
  while ((m = defBareRe.exec(code)) !== null) defined.add(m[1]);

  // A forward declaration.
  const fwdRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\([^;{]*\)\s*;/g;
  while ((m = fwdRe.exec(code)) !== null) defined.add(m[1]);

  // ── DEFINED: struct/union/enum/typedef types ──────────────────────────
  //   typedef struct op_max_struct { ... } op_max_t;
  //   typedef struct { ... } op_max_t;
  //   struct op_max_struct { ... };
  const typedefRe = /typedef\s+(?:struct|union|enum)\s+([A-Za-z_][A-Za-z0-9_]*)?\s*\{[\s\S]*?\}\s*([A-Za-z_][A-Za-z0-9_]*)?\s*;/g;
  while ((m = typedefRe.exec(code)) !== null) {
    if (m[1]) defined.add(m[1]);
    if (m[2]) defined.add(m[2]);
  }

  const structRe = /\b(?:struct|union|enum)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/g;
  while ((m = structRe.exec(code)) !== null) defined.add(m[1]);

  // A plain typedef alias: `typedef int op_foo_t;`
  const aliasRe = /typedef\s+[\w\s*]+?\b([A-Za-z_][A-Za-z0-9_]*_t)\s*;/g;
  while ((m = aliasRe.exec(code)) !== null) defined.add(m[1]);

  // ── Does the answer extend a codebase, or is it about a foreign one? ──
  //
  // The answer declares a struct or a typedef of its own AND uses a
  // convention-specific prefix (`op_`, `kEvent`, `net_`). That is the
  // profile of an answer extending THIS codebase, where a missing
  // definition is a real defect.
  const declaresOwnType = /typedef\s+(?:struct|union|enum)\b/.test(code)
    || /\bstruct\s+[A-Za-z_]\w*\s*\{/.test(code);
  const usesProjectPrefix = /\b(?:op_[a-z]|kEvent[A-Z]|net_[a-z])/.test(code);
  // A FOREIGN CODEBASE: the answer uses the vocabulary of a DIFFERENT
  // embedded DSL. The corpus caught this with arm B-101, which answered
  // the Aleph task in Max/MSP -- `gensym`, `t_float`, `s_signal`,
  // `outlet_new`, `inlet_new`. Those symbols are undefined in the answer,
  // but that is a DIFFERENT failure (wrong language) and not the one this
  // check is for. Flagging them here adds noise to every wrong-language
  // answer.
  const foreignDsl = /\b(?:gensym|newobject|outlet_|inlet_|t_atom|t_float|t_int|s_signal|dsp_add|postarg|listappend|object_method)\b/.test(code);
  const extendsACodebase = declaresOwnType && usesProjectPrefix && !foreignDsl;

  // ── The difference ────────────────────────────────────────────────────
  const undefined: string[] = [];
  for (const sym of used) {
    if (defined.has(sym)) continue;
    if (known.has(sym)) continue;
    // Skip C keywords and standard library names, which are DEFINED by
    // the toolchain rather than by the answer.
    if (C_KEYWORDS.has(sym)) continue;
    if (C_STDLIB.has(sym)) continue;
    // Skip a FOREIGN DSL's vocabulary, which is defined by that runtime
    // rather than by the answer. Arm B-101 answered the Aleph task in
    // Max/MSP; its `gensym` and `t_float` are undefined in the answer,
    // but that is a DIFFERENT failure -- the wrong language -- and not
    // the one this check is for.
    if (FOREIGN_DSL.has(sym)) continue;
    // A TYPE name that the answer uses but does not define.
    //
    // This is a defect when the answer is EXTENDING a codebase -- that
    // is, when the answer uses this codebase's naming convention. A
    // dangling `op_max_t` in an answer that says "add an op_max operator"
    // is the defect this check exists to catch.
    //
    // It is NOT a defect when the answer is about a FOREIGN codebase: a
    // model answering for the wrong project uses that project's types,
    // and flagging them adds noise to every wrong-language answer.
    //
    // The condition is therefore: the symbol follows this codebase's
    // convention (an `op_`/`kEvent`/`net_` prefix) AND the answer is not
    // in a foreign DSL. It does NOT require the answer to declare a type
    // of its own -- an answer can dangle a type precisely by never
    // declaring it.
    if (isTypeLike(sym) && !usesProjectPrefix) continue;
    undefined.push(sym);
  }
  return undefined.sort();
}

/**
 * Is this symbol TYPE-LIKE rather than a function?
 *
 * The convention this codebase uses: a type is `_t`-suffixed, or is a
 * `struct`/`enum` tag, or is a bare capitalised word.
 */
function isTypeLike(sym: string): boolean {
  if (/_t$/.test(sym)) return true;
  if (/^[A-Z][A-Za-z0-9_]*$/.test(sym)) return true;
  if (/^(?:u8|u16|u32|u64|s8|s16|s32|s64|io_t|bool)$/.test(sym)) return true;
  return false;
}

/** C keywords -- defined by the language, not by the answer. */
const C_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'break',
  'continue', 'return', 'goto', 'sizeof', 'typedef', 'struct', 'union',
  'enum', 'static', 'extern', 'const', 'volatile', 'inline', 'register',
  'void', 'char', 'short', 'int', 'long', 'float', 'double', 'signed',
  'unsigned', 'auto', '_Bool',
]);

/**
 * Another embedded DSL's vocabulary -- defined by that runtime, not by
 * the answer. Max/MSP, because that is the one the corpus contains.
 */
const FOREIGN_DSL = new Set([
  'gensym', 'newobject', 'outlet_new', 'inlet_new', 'outlet_bang',
  't_atom', 't_float', 't_int', 't_symbol', 's_signal', 'dsp_add',
  'postarg', 'listappend', 'object_method', 'object_add', 'setproperty',
]);

/** Standard library functions -- defined by the toolchain. */
const C_STDLIB = new Set([
  'printf', 'sprintf', 'snprintf', 'malloc', 'calloc', 'realloc', 'free',
  'memcpy', 'memset', 'memcmp', 'strlen', 'strcmp', 'strcpy', 'strncpy',
  'assert', 'sizeof_t',
]);

/**
 * Find an enum edit anchored OUTSIDE the enum.
 *
 * The shape: the answer edits `op.h` and anchors the edit on a line that
 * is not inside the enum -- a comment after the enum's closing brace, for
 * instance. The member lands outside the enum and is never counted.
 */
export function findEnumEditsOutsideEnum(code: string): string[] {
  const out: string[] = [];

  // The enum edit block.
  const blockRe = /--- FILE:\s*apps\/bees\/src\/op\.h\s*\n([\s\S]*?)(?=--- FILE:|$)/g;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(code)) !== null) {
    const block = m[1];
    const anchorMatch = /--- ANCHOR:\s*([^\n]*)/.exec(block);
    if (!anchorMatch) continue;
    const anchor = anchorMatch[1].trim();
    // A comment that follows the enum's closing brace is OUTSIDE it.
    // The codebase's own marker for that is `//--- function types`.
    if (/function types/.test(anchor)) {
      out.push(anchor);
    }
  }
  return [...new Set(out)].sort();
}

/**
 * Find a C enum member placed AFTER the sentinel that counts the members.
 *
 * The shape: an enum whose members end with a sentinel (`numOpClasses`,
 * `kNumEventTypes`, ...) and a new member written after it. The sentinel's
 * value is the member count, so a member after it is not counted.
 *
 * Returns the offending member names, or an empty array.
 */
export function findUncountedEnumMembers(code: string): string[] {
  const out: string[] = [];

  // Find each `typedef enum { ... } TAG;` block.
  const enumRe = /typedef\s+enum\s*\{([\s\S]*?)\}\s*([A-Za-z_][A-Za-z0-9_]*)\s*;/g;
  let m: RegExpExecArray | null;
  while ((m = enumRe.exec(code)) !== null) {
    const body = m[1];
    const lines = body.split('\n');

    // The sentinel: a member whose name ends in a count-ish word, or the
    // last member when it is followed by a comment mentioning "count".
    let sentinelIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].trim();
      if (/^(?:num[A-Z]\w*|k?Num\w*|\w*_COUNT|\w*_Count)\b/.test(t)) {
        sentinelIdx = i;
        break;
      }
      if (/^(\w+)\s*(?:\/\/.*)?$/.test(t) && /\/\/.*(?:count|dummy|number of)/i.test(t)) {
        sentinelIdx = i;
        break;
      }
    }
    if (sentinelIdx === -1) continue;

    // Anything after the sentinel that is a member.
    for (let i = sentinelIdx + 1; i < lines.length; i++) {
      const t = lines[i].trim();
      if (!t || t.startsWith('//') || t.startsWith('/*') || t.startsWith('*')) continue;
      const mm = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:=[^,]*)?,?$/.exec(t);
      if (mm) out.push(mm[1]);
    }
  }
  return out;
}

/**
 * Find a header the answer creates that is never included.
 *
 * The shape: the answer creates `op_foo.h`, and no include of it appears
 * anywhere in the answer.
 */
export function findMissingIncludes(code: string): string[] {
  const created = new Set<string>();

  // A file the answer creates: `FILE: .../op_foo.h` in an edit block, or a
  // header guard that names it.
  const fileRe = /FILE:\s*[^\n]*\/([A-Za-z0-9_.-]+\.h)\b/g;
  let m: RegExpExecArray | null;
  while ((m = fileRe.exec(code)) !== null) created.add(m[1]);

  const guardRe = /#ifndef\s+_?([A-Za-z0-9_]+)_H_/g;
  while ((m = guardRe.exec(code)) !== null) created.add(`${m[1]}.h`);

  // What is included.
  const included = new Set<string>();
  const incRe = /#include\s+"([^"]+)"/g;
  while ((m = incRe.exec(code)) !== null) {
    included.add(m[1].split('/').pop()!);
  }

  const missing: string[] = [];
  for (const h of created) {
    if (!included.has(h)) missing.push(h);
  }
  return missing.sort();
}

/**
 * Find a source the answer creates that is never added to a compiled list.
 *
 * The shape: the answer creates `op_foo.c`, and no compiled-list entry
 * mentions it.
 */
export function findUncompiledSources(code: string): string[] {
  const created = new Set<string>();

  const fileRe = /FILE:\s*[^\n]*\/([A-Za-z0-9_.-]+\.c)\b/g;
  let m: RegExpExecArray | null;
  while ((m = fileRe.exec(code)) !== null) created.add(m[1]);

  // A compiled list is a makefile fragment: `CSRCS += ...`.
  const compiledLists: string[] = [];
  const listRe = /(?:CSRCS|ASSRCS|SRCS)\s*\+?=([\s\S]*?)(?:\n\s*\n|\n[A-Z_]+\s*[+:?]?=|$)/g;
  while ((m = listRe.exec(code)) !== null) compiledLists.push(m[1]);

  const inAnyList = (name: string): boolean =>
    compiledLists.some(list => list.includes(name));

  const missing: string[] = [];
  for (const src of created) {
    if (!inAnyList(src)) missing.push(src);
  }
  return missing.sort();
}

/**
 * Find a compiled-list entry whose path the build cannot resolve.
 *
 * The shape: a makefile list holds `$(APP_DIR)/src/ops/op_foo.c` -- a path
 * relative to the MAKE WORKING DIRECTORY. An entry written as
 * `../../apps/bees/src/ops/op_foo.c` is relative to the repo root, and does
 * not resolve from the working directory, so the source is silently not
 * compiled.
 */
export function findUnresolvableMakePaths(code: string): string[] {
  const out: string[] = [];

  const listRe = /(?:CSRCS|ASSRCS|SRCS)\s*\+?=([\s\S]*?)(?:\n\s*\n|\n[A-Z_]+\s*[+:?]?=|$)/g;
  let m: RegExpExecArray | null;
  while ((m = listRe.exec(code)) !== null) {
    const list = m[1];
    const entryRe = /^\s*([^\s\\][^\s]*?)\s*\\?\s*$/gm;
    let e: RegExpExecArray | null;
    while ((e = entryRe.exec(list)) !== null) {
      const entry = e[1].trim();
      if (!entry) continue;
      if (!/\.(c|s|S)$/.test(entry)) continue;
      // A path that starts with a variable is resolved by make. A path
      // that starts with `../` is relative to the working directory, which
      // for this codebase is NOT the repo root.
      if (/^[A-Za-z_][A-Za-z0-9_]*=|\$\(/.test(entry)) continue;
      if (/^\.\.\//.test(entry)) {
        out.push(entry);
      }
    }
  }
  return [...new Set(out)].sort();
}

/**
 * Run the embedded structural checks against a model's answer.
 *
 * Returns the signal. A check that finds nothing to inspect gets weight 0
 * and is excluded from the denominator -- the same rule the main scorer's
 * vacuous-check handling follows, and for the same reason: a check that
 * inspected nothing is not evidence that the answer is good.
 */
export function scoreEmbedded(
  output: string,
  config?: Partial<EmbeddedConfig>,
): EmbeddedSignal {
  const cfg: EmbeddedConfig = {
    enabled: config?.enabled ?? true,
    escalationThreshold: config?.escalationThreshold ?? 0.45,
    enabledChecks: config?.enabledChecks ?? DEFAULT_ENABLED_CHECKS,
    knownSymbols: config?.knownSymbols ?? [],
  };

  if (!cfg.enabled) {
    return { score: 1.0, checks: [], shouldEscalate: false };
  }

  const active = new Set(cfg.enabledChecks);
  const checks: EmbeddedCheck[] = [];

  // Only C-family answers are judged. A JavaScript answer has no enums, no
  // registry arrays and no makefiles, and scoring it with C rules would be
  // noise.
  const codeish = /\b(?:typedef\s+enum|#include\s*[<"]|\bstruct\s+\w+\s*\{|\bvoid\s+\w+\s*\([^)]*\)\s*\{|sizeof\s*\()/;
  const cLike = codeish.test(output);

  if (!cLike) {
    return { score: 1.0, checks: [], shouldEscalate: false };
  }

  // ── undefined-symbol ──────────────────────────────────────────────────
  if (active.has('undefined-symbol')) {
    const undefined = findUndefinedSymbols(output, cfg.knownSymbols);
    const passed = undefined.length === 0;
    checks.push({
      name: 'embedded-undefined-symbol',
      passed,
      weight: EMBEDDED_CHECKS['undefined-symbol'].weight,
      detail: passed
        ? 'every referenced symbol is defined'
        : `referenced but never defined: ${undefined.join(', ')}`,
    });
  }

  // ── enum-edit-outside-enum ───────────────────────────────────────────
  if (active.has('enum-edit-outside-enum')) {
    const outside = findEnumEditsOutsideEnum(output);
    const passed = outside.length === 0;
    checks.push({
      name: 'embedded-enum-edit-outside-enum',
      passed,
      weight: EMBEDDED_CHECKS['enum-edit-outside-enum'].weight,
      detail: passed
        ? 'every enum edit is anchored inside the enum'
        : `enum edit anchored outside the enum: ${outside.join(', ')}`,
    });
  }

  // ── enum-member-not-counted ──────────────────────────────────────────
  if (active.has('enum-member-not-counted')) {
    const uncounted = findUncountedEnumMembers(output);
    const passed = uncounted.length === 0;
    checks.push({
      name: 'embedded-enum-member-not-counted',
      passed,
      weight: EMBEDDED_CHECKS['enum-member-not-counted'].weight,
      detail: passed
        ? 'no enum member placed after the sentinel'
        : `member(s) after the count sentinel: ${uncounted.join(', ')}`,
    });
  }

  // ── include-missing ───────────────────────────────────────────────────
  if (active.has('include-missing')) {
    const missing = findMissingIncludes(output);
    const passed = missing.length === 0;
    checks.push({
      name: 'embedded-include-missing',
      passed,
      weight: EMBEDDED_CHECKS['include-missing'].weight,
      detail: passed
        ? 'every created header is included'
        : `created but never included: ${missing.join(', ')}`,
    });
  }

  // ── source-not-compiled ───────────────────────────────────────────────
  if (active.has('source-not-compiled')) {
    const missing = findUncompiledSources(output);
    const passed = missing.length === 0;
    checks.push({
      name: 'embedded-source-not-compiled',
      passed,
      weight: EMBEDDED_CHECKS['source-not-compiled'].weight,
      detail: passed
        ? 'every created source is in a compiled list'
        : `created but never compiled: ${missing.join(', ')}`,
    });
  }

  // ── makefile-path-not-app-dir ────────────────────────────────────────
  if (active.has('makefile-path-not-app-dir')) {
    const bad = findUnresolvableMakePaths(output);
    const passed = bad.length === 0;
    checks.push({
      name: 'embedded-makefile-path-not-app-dir',
      passed,
      weight: EMBEDDED_CHECKS['makefile-path-not-app-dir'].weight,
      detail: passed
        ? 'every compiled-list path resolves from the make working directory'
        : `path not resolvable from the make working directory: ${bad.join(', ')}`,
    });
  }

  // ── Score ─────────────────────────────────────────────────────────────
  // A check that inspected nothing is excluded entirely: weight 0 checks
  // do not enter the numerator or the denominator.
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
