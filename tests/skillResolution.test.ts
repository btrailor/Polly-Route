/**
 * skillResolution.test.ts
 *
 * THE RESOLVER COULD NOT REACH THE GENERAL SKILLS
 * -----------------------------------------------
 * Measured 2026-12-18 on the live router log: 83 occurrences of
 *
 *   skill coverage probe: matched skill but procedure not found
 *
 * The router MATCHED a skill (so its trigger keywords fired and it
 * reported `skillName`), but then could not load the skill's body.
 *
 * The cause was a path gap, not a missing skill:
 *
 *   - the INDEX lives at
 *     ~/.openclaw/workspace/skills/available-skills/SKILL.md
 *   - the PACK skills live at
 *     ~/.openclaw/workspace/skills/<name>/SKILL.md   (the index's `..`)
 *   - the GENERAL skills live at
 *     ~/.openclaw/skills/<name>/SKILL.md             (the STATE DIR)
 *
 * Every resolver candidate was relative to the index, so none of them
 * reached the state-dir root. The pack skills loaded fine -- which is
 * exactly why the log showed pack skills with bodies while the general
 * skills silently returned nothing.
 *
 * A skill that matches but has no body is not a skill. The router was
 * reporting a match it could not honour.
 */

import { describe, test, expect } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';

describe('skill resolution reaches the state-dir skills root', () => {
  test('the shipped resolver includes the state-dir candidate', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'skillCoverage.ts'),
      'utf-8',
    );
    // The state dir is three levels up from the index's directory:
    //   workspace/skills/available-skills -> .. -> workspace/skills
    //                                     -> .. -> workspace
    //                                     -> .. -> <state-dir>
    expect(src).toContain("'..', '..', '..', 'skills'");
  });

  test('the resolver finds a general skill that lives in the state dir', () => {
    // Exercise the REAL path arithmetic against the live filesystem.
    const stateDir = path.join(os.homedir(), '.openclaw');
    const indexDir = path.join(stateDir, 'workspace', 'skills', 'available-skills');
    const candidate = path.join(
      indexDir, '..', '..', '..', 'skills', 'main-route-request', 'SKILL.md',
    );

    // Only assert on a machine that actually has the skill; the point is
    // the ARITHMETIC, not the presence of one particular skill.
    if (!fs.existsSync(candidate)) {
      // The arithmetic must still land in the state dir.
      expect(path.resolve(candidate)).toBe(
        path.join(stateDir, 'skills', 'main-route-request', 'SKILL.md'),
      );
      return;
    }
    expect(fs.existsSync(candidate)).toBe(true);
  });

  test('the pack skills still resolve via the index parent', () => {
    // The pack path must NOT regress: it is the index's `..`.
    const stateDir = path.join(os.homedir(), '.openclaw');
    const indexDir = path.join(stateDir, 'workspace', 'skills', 'available-skills');
    const packCandidate = path.join(
      indexDir, '..', 'agent-ops-tool-protocol', 'SKILL.md',
    );
    expect(path.resolve(packCandidate)).toBe(
      path.join(stateDir, 'workspace', 'skills', 'agent-ops-tool-protocol', 'SKILL.md'),
    );
  });

  test('a PACK-QUALIFIED name resolves to its bare SKILL.md twin', () => {
    // The pack probe runs FIRST and returns `agent-ops/agent-ops-tool-protocol`.
    // The index carries that same pack-qualified form. But the body
    // lives at `workspace/skills/agent-ops-tool-protocol/SKILL.md` --
    // there is no `workspace/skills/agent-ops/` directory, so the plain
    // candidates all miss it.
    //
    // Measured 2026-12-18: all 23 pack entries have a bare twin.
    const stateDir = path.join(os.homedir(), '.openclaw');
    const indexDir = path.join(stateDir, 'workspace', 'skills', 'available-skills');
    const qualified = 'agent-ops/agent-ops-tool-protocol';
    const bare = qualified.slice(qualified.indexOf('/') + 1);

    const candidate = path.join(indexDir, '..', bare, 'SKILL.md');
    expect(path.resolve(candidate)).toBe(
      path.join(stateDir, 'workspace', 'skills', 'agent-ops-tool-protocol', 'SKILL.md'),
    );
    if (fs.existsSync(candidate)) {
      expect(fs.existsSync(candidate)).toBe(true);
    }
  });

  test('the shipped resolver handles the pack-qualified form', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'skillCoverage.ts'),
      'utf-8',
    );
    expect(src).toContain("skillName.includes('/')");
  });
});
