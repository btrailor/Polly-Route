/**
 * toolCallValidation.test.ts
 *
 * Tests for the returned-tool-call validation that the LOCAL dispatch path
 * uses to catch a model calling a tool that was never dispatched to it.
 *
 * This is the safety net for the original defect: the router used to strip
 * tools from the request while OpenClaw's own system prompt still told the
 * model to use them, so the model emitted calls that could not execute.
 */

import { describe, test, expect } from '@jest/globals';
import {
  validateToolCalls,
  stripUnknownToolCalls,
  extractToolCallNames,
} from '../src/toolCallValidation.js';

interface TestTool {
  type: 'function';
  function: { name: string; description: string; parameters: object };
}

function makeTool(name: string): TestTool {
  return {
    type: 'function',
    function: { name, description: `${name} tool`, parameters: { type: 'object', properties: {} } },
  };
}

const DISPATCHED = [makeTool('progress_card'), makeTool('update_plan'), makeTool('read')];

function makeResponse(toolNames: string[], content = ''): string {
  return JSON.stringify({
    id: 'chatcmpl-test',
    object: 'chat.completion',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content,
          tool_calls: toolNames.map((name, i) => ({
            id: `call_${i}`,
            index: i,
            type: 'function',
            function: { name, arguments: '{}' },
          })),
        },
        finish_reason: 'tool_calls',
      },
    ],
  });
}

describe('extractToolCallNames', () => {
  test('extracts names from a structured tool call response', () => {
    const names = extractToolCallNames(makeResponse(['progress_card', 'update_plan']));
    expect(names).toEqual(['progress_card', 'update_plan']);
  });

  test('returns an empty array for a body that is not JSON', () => {
    expect(extractToolCallNames('not json at all')).toEqual([]);
  });

  test('returns an empty array for a response with no tool calls', () => {
    const body = JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'hi' } }] });
    expect(extractToolCallNames(body)).toEqual([]);
  });
});

describe('validateToolCalls', () => {
  test('reports no unknown tools when every call is dispatched', () => {
    const result = validateToolCalls(makeResponse(['progress_card', 'update_plan']), DISPATCHED);
    expect(result.unknownToolNames).toEqual([]);
    expect(result.totalToolCalls).toBe(2);
    expect(result.validToolCalls).toBe(2);
  });

  test('detects a call to a tool that was not dispatched', () => {
    // The original defect: the model asks for progress_card but the router
    // never dispatched it.
    const result = validateToolCalls(makeResponse(['progress_card', 'update_plan']), [
      makeTool('update_plan'),
    ]);
    expect(result.unknownToolNames).toEqual(['progress_card']);
    expect(result.totalToolCalls).toBe(2);
    expect(result.validToolCalls).toBe(1);
  });

  test('treats an empty dispatched surface as everything being unknown', () => {
    const result = validateToolCalls(makeResponse(['progress_card']), []);
    expect(result.unknownToolNames).toEqual(['progress_card']);
  });

  test('treats an undefined dispatched surface as everything being unknown', () => {
    const result = validateToolCalls(makeResponse(['progress_card']), undefined);
    expect(result.unknownToolNames).toEqual(['progress_card']);
  });
});

describe('stripUnknownToolCalls', () => {
  test('leaves the body byte-identical when every call is dispatched', () => {
    const body = makeResponse(['progress_card', 'update_plan']);
    const result = stripUnknownToolCalls(body, DISPATCHED);
    expect(result.body).toBe(body);
    expect(result.removed).toEqual([]);
  });

  test('removes the unexecutable call and keeps the executable one', () => {
    const body = makeResponse(['progress_card', 'update_plan']);
    const result = stripUnknownToolCalls(body, [makeTool('update_plan')]);
    expect(result.removed).toEqual(['progress_card']);

    const names = extractToolCallNames(result.body);
    expect(names).toEqual(['update_plan']);
  });

  test('removes the tool_calls array entirely when nothing is executable', () => {
    const body = makeResponse(['progress_card']);
    const result = stripUnknownToolCalls(body, [makeTool('update_plan')]);
    expect(result.removed).toEqual(['progress_card']);

    const parsed = JSON.parse(result.body);
    expect(parsed.choices[0].message.tool_calls).toBeUndefined();
    expect(extractToolCallNames(result.body)).toEqual([]);
  });

  test('preserves the message content when stripping tool calls', () => {
    const body = makeResponse(['progress_card'], 'I was going to create a card.');
    const result = stripUnknownToolCalls(body, [makeTool('update_plan')]);
    const parsed = JSON.parse(result.body);
    expect(parsed.choices[0].message.content).toBe('I was going to create a card.');
  });

  test('returns the body unchanged when it is not parseable', () => {
    const body = 'garbage';
    const result = stripUnknownToolCalls(body, DISPATCHED);
    expect(result.body).toBe(body);
    expect(result.removed).toEqual([]);
  });

  test('a response with no tool calls is left untouched', () => {
    const body = JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'hi' } }] });
    const result = stripUnknownToolCalls(body, DISPATCHED);
    expect(result.body).toBe(body);
    expect(result.removed).toEqual([]);
  });
});
