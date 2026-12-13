/**
 * protocolToolPreservation.test.ts
 *
 * Regression test for Defect A: protocol tools (workboard_heartbeat,
 * workboard_complete, workboard_block) stripped by LOCAL contract translation.
 *
 * The Workboard plugin dispatches worker runs with toolsAlsoAllow for these
 * three tools, and the launcher prompt instructs the worker to call them.
 * translateForLocal() reduced the tool surface to DEFAULT_LOCAL_SURFACE,
 * which does NOT include any workboard_* tool — so the worker protocol
 * became uncallable and the turn aborted after 3 identical tool failures.
 *
 * This test calls translateForLocal() directly — the exact function that
 * the LOCAL dispatch path uses — so it exercises the real surface-building
 * logic and would fail if the protocol tools were dropped again.
 */

import { describe, test, expect } from '@jest/globals';
import { translateForLocal } from '../src/router.js';
import { DEFAULT_LOCAL_SURFACE } from '../src/contractTranslation.js';
import type { Message, Tool } from '../src/types.js';

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

function makeTool(name: string, description = ''): Tool {
  return {
    type: 'function',
    function: {
      name,
      description,
      parameters: { type: 'object', properties: {}, required: [] },
    },
  };
}

// Tools a Workboard worker run would receive:
// - protocol tools (workboard_*) that the launcher prompt requires
// - default-surface tools (read, exec)
// - non-protocol extras (message, web_search) that should still be stripped
const WORKBOARD_TOOLS: Tool[] = [
  makeTool('workboard_heartbeat', 'Send heartbeat to workboard'),
  makeTool('workboard_complete', 'Complete workboard card'),
  makeTool('workboard_block', 'Block workboard card'),
  makeTool('read', 'Read file'),
  makeTool('exec', 'Execute command'),
  makeTool('message', 'Send message'),
  makeTool('web_search', 'Search the web'),
];

const PROTOCOL_TOOL_NAMES = [
  'workboard_heartbeat',
  'workboard_complete',
  'workboard_block',
];

const SYSTEM_PROMPT: string = [
  '# SOUL.md — Workboard Worker',
  '',
  'You are a workboard worker. You must call workboard_heartbeat periodically',
  'to keep your card alive, and call workboard_complete when done.',
].join('\n');

const MESSAGES: Message[] = [
  { role: 'system', content: SYSTEM_PROMPT },
  { role: 'user', content: 'Process this card' },
];

const REQUEST_BODY = {
  model: 'auto',
  messages: MESSAGES,
  tools: WORKBOARD_TOOLS,
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Protocol tool preservation on LOCAL path (Defect A)', () => {
  // Call the REAL translateForLocal — the same function the LOCAL dispatch
  // path calls. This exercises the surface-building logic in router.ts,
  // not just the pure contractTranslate function.
  const translated = translateForLocal(REQUEST_BODY, 'qwen2.5-coder:32b', 32768);

  test('workboard_heartbeat is preserved in translated tools', () => {
    const keptNames = translated.tools!.map(t => t.function.name);
    expect(keptNames).toContain('workboard_heartbeat');
  });

  test('workboard_complete is preserved in translated tools', () => {
    const keptNames = translated.tools!.map(t => t.function.name);
    expect(keptNames).toContain('workboard_complete');
  });

  test('workboard_block is preserved in translated tools', () => {
    const keptNames = translated.tools!.map(t => t.function.name);
    expect(keptNames).toContain('workboard_block');
  });

  test('non-protocol extras (message, web_search) are now PRESERVED', () => {
    const keptNames = translated.tools!.map(t => t.function.name);
    // These tools should now be preserved due to pass-through semantics
    expect(keptNames).toContain('message');
    expect(keptNames).toContain('web_search');
  });

  test('system prompt lists workboard_* as available, not as unavailable', () => {
    const systemContent = (translated.messages.find(m => m.role === 'system')?.content ?? '') as string;
    const markerIdx = systemContent.indexOf('<!-- polly:local-tools -->');
    expect(markerIdx).toBeGreaterThan(-1);
    const afterMarker = systemContent.slice(markerIdx);

    // The protocol tools must appear in the "Available tools" line
    expect(afterMarker).toContain('workboard_heartbeat');
    expect(afterMarker).toContain('workboard_complete');
    expect(afterMarker).toContain('workboard_block');

    // The "NOT available" sentence must NOT name any workboard_* tool.
    const notAvailMatch = afterMarker.match(/The following tools are NOT available[^.]*\./);
    if (notAvailMatch) {
      const notAvailSentence = notAvailMatch[0];
      for (const name of PROTOCOL_TOOL_NAMES) {
        expect(notAvailSentence).not.toContain(name);
      }
    }
  });

  test('guard: would fail if protocol tools were dropped (simulating pre-fix)', () => {
    // Build a surface WITHOUT protocol tools — the pre-fix behavior.
    // DEFAULT_LOCAL_SURFACE already includes exec, so this matches exactly
    // what the old code produced.
    const preFixSurface = [...DEFAULT_LOCAL_SURFACE];
    const preFixResult = {
      tools: WORKBOARD_TOOLS.filter(t =>
        preFixSurface.includes(t.function.name)
      ),
    };

    // Confirm the pre-fix behavior actually drops the protocol tools
    const preFixNames = preFixResult.tools.map(t => t.function.name);
    for (const name of PROTOCOL_TOOL_NAMES) {
      expect(preFixNames).not.toContain(name);
    }

    // Now confirm the fixed behavior keeps them — this is the real guard.
    // If translateForLocal() ever regresses and drops protocol tools again,
    // this assertion fails.
    const fixedNames = translated.tools!.map(t => t.function.name);
    for (const name of PROTOCOL_TOOL_NAMES) {
      expect(fixedNames).toContain(name);
    }
  });
});
