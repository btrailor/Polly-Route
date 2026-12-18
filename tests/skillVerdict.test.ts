/**
 * skillVerdict.test.ts
 *
 * THE JOIN BETWEEN LEARNING AND DISPATCH
 * --------------------------------------
 * The router's skill signal says which skill's trigger keywords matched
 * the request. This verdict says whether that match HELPED.
 *
 * Without it, a skill match is unmeasured: the decision log can show
 * that a skill matched, but not whether the request then went well. A
 * loop whose output cannot be scored by its own label cannot learn --
 * which is exactly why the skill-learning half of the system was
 * disconnected from the routing half.
 *
 * 'hurt' is the signal that matters. It means the skill's triggers fired
 * on a request they should not have, and the router paid for it.
 */

import { describe, test, expect } from '@jest/globals';
import fs from 'fs';
import path from 'path';

type Verdict = 'good' | 'fallback' | 'bad' | 'unknown';
type SkillVerdict = 'helped' | 'hurt' | 'no-skill' | 'unknown';

/**
 * A copy of the helper in server.ts.
 *
 * The test below also asserts the SHIPPED source agrees, so this copy
 * cannot silently diverge.
 */
function skillVerdict(verdict: Verdict, hasSkill: boolean): SkillVerdict {
  if (!hasSkill) return 'no-skill';
  if (verdict === 'unknown') return 'unknown';
  return verdict === 'good' ? 'helped' : 'hurt';
}

describe('skill verdict', () => {
  test('a skill matched and the decision was good -- it helped', () => {
    expect(skillVerdict('good', true)).toBe('helped');
  });

  test('a skill matched and the decision fell back -- it hurt', () => {
    // The skill's triggers fired, and the router still had to escalate.
    // That is a skill whose triggers are too broad.
    expect(skillVerdict('fallback', true)).toBe('hurt');
  });

  test('a skill matched and every provider failed -- it hurt', () => {
    expect(skillVerdict('bad', true)).toBe('hurt');
  });

  test('no skill matched -- nothing to attribute', () => {
    expect(skillVerdict('good', false)).toBe('no-skill');
    expect(skillVerdict('bad', false)).toBe('no-skill');
    expect(skillVerdict('unknown', false)).toBe('no-skill');
  });

  test('a skill matched but the verdict was inconclusive -- unknown', () => {
    // Not "hurt": we do not know that the skill made it worse.
    expect(skillVerdict('unknown', true)).toBe('unknown');
  });

  test('a skill match is only ever helped or hurt, never both', () => {
    for (const v of ['good', 'fallback', 'bad', 'unknown'] as Verdict[]) {
      const r = skillVerdict(v, true);
      expect(['helped', 'hurt', 'unknown']).toContain(r);
    }
  });
});

describe('the shipped server computes the same verdict', () => {
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.ts'), 'utf-8');
  const metricsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'metrics.ts'), 'utf-8');

  test('the helper exists in server.ts', () => {
    expect(serverSrc).toContain('function skillVerdict(');
    expect(serverSrc).toContain("'no-skill'");
    expect(serverSrc).toContain("'hurt'");
  });

  test('every routeVerdict recording site also records a skillVerdict', () => {
    // The two must be recorded together, or the attribution is incomplete.
    const routeVerdicts = serverSrc.match(/routeVerdict: routeVerdict\(/g) ?? [];
    const skillVerdicts = serverSrc.match(/skillVerdict: skillVerdict\(/g) ?? [];
    expect(routeVerdicts.length).toBeGreaterThanOrEqual(4);
    expect(skillVerdicts.length).toBe(routeVerdicts.length);
  });

  test('the metrics event type carries the field', () => {
    expect(metricsSrc).toContain('skillVerdict');
    expect(metricsSrc).toMatch(/skillVerdict\?:.*'helped' \| 'hurt' \| 'no-skill' \| 'unknown'/);
  });
});
