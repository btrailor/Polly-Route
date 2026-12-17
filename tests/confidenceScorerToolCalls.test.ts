import { describe, test, expect } from '@jest/globals';
import {
  scoreResponse,
  extractToolCalls,
  scoreToolCalls,
} from '../src/confidenceScorer';

/**
 * Tool-call scoring.
 *
 * WHY THIS EXISTS
 *
 * Before this, `extractAssistantContent` read only `message.content`,
 * so a response made of tool calls looked identical to an empty
 * response -- and `scoreResponse` scored "no content" as a PERFECT 1.0
 * with tier "high".
 *
 * Measured 2026-12-17 on the live router log:
 *   1,049 of 1,395 confidence scores (75%) were no-content
 *   and every one of them scored exactly 1.0
 *
 * muse-glimmer-30b was no-content 84% of the time, and it serves 68%
 * of all routing decisions.
 *
 * The score could not tell a correct tool call from an empty response
 * from a REFUSED tool call. All three looked perfect.
 */

function toolCallBody(
  name: string,
  args: string,
  opts: { content?: string } = {},
): string {
  return JSON.stringify({
    choices: [
      {
        message: {
          role: 'assistant',
          content: opts.content ?? '',
          tool_calls: [{ id: '1', type: 'function', function: { name, arguments: args } }],
        },
      },
    ],
  });
}

describe('extractToolCalls', () => {
  test('extracts name and arguments', () => {
    const calls = extractToolCalls(toolCallBody('read', '{"path":"a.md"}'));
    expect(calls).toHaveLength(1);
    expect(calls[0].name).toBe('read');
    expect(calls[0].args).toEqual({ path: 'a.md' });
  });

  test('returns an empty array for a body with no tool calls', () => {
    const body = JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'hi' } }] });
    expect(extractToolCalls(body)).toEqual([]);
  });

  test('returns an empty array for an unparseable body', () => {
    expect(extractToolCalls('not json')).toEqual([]);
  });

  test('handles a non-object arguments payload', () => {
    const body = JSON.stringify({
      choices: [{ message: { role: 'assistant', content: '', tool_calls: [
        { id: '1', type: 'function', function: { name: 'f', arguments: '[1,2,3]' } },
      ] } }],
    });
    const calls = extractToolCalls(body);
    expect(calls).toHaveLength(1);
    // An array is not an arguments object.
    expect(calls[0].args).toBeNull();
  });
});

describe('scoreToolCalls', () => {
  test('a well-formed call scores high', () => {
    const s = scoreResponse(toolCallBody('read', '{"path":"a.md"}'), { enabled: true });
    expect(s.tier).toBe('high');
    expect(s.score).toBe(1);
    expect(s.checks.map(c => c.name)).toEqual([
      'tool-name-present',
      'tool-args-json',
      'tool-args-populated',
    ]);
    expect(s.checks.every(c => c.passed)).toBe(true);
  });

  test('empty arguments score medium, not perfect', () => {
    // This is the failure the router's own skill warns about: the model
    // emits the right function name but does not populate the arguments.
    const s = scoreResponse(toolCallBody('read', '{}'), { enabled: true });
    expect(s.score).toBeLessThan(1);
    const populated = s.checks.find(c => c.name === 'tool-args-populated');
    expect(populated?.passed).toBe(false);
  });

  test('malformed argument JSON scores low and escalates', () => {
    const s = scoreResponse(toolCallBody('read', '{path: a.md}'), { enabled: true });
    expect(s.tier).toBe('low');
    expect(s.shouldEscalate).toBe(true);
  });

  test('a call with no function name fails the name check', () => {
    const s = scoreResponse(toolCallBody('', '{"a":1}'), { enabled: true });
    const named = s.checks.find(c => c.name === 'tool-name-present');
    expect(named?.passed).toBe(false);
  });
});

describe('scoreResponse distinguishes tool calls from empty responses', () => {
  test('a tool call is not scored as no-content', () => {
    const s = scoreResponse(toolCallBody('read', '{"path":"a.md"}'), { enabled: true });
    expect(s.checks.some(c => c.name === 'no-content')).toBe(false);
    expect(s.checks.some(c => c.name.startsWith('tool-'))).toBe(true);
  });

  test('a truly empty response is still no-content', () => {
    const body = JSON.stringify({ choices: [{ message: { role: 'assistant', content: '' } }] });
    const s = scoreResponse(body, { enabled: true });
    expect(s.checks).toHaveLength(1);
    expect(s.checks[0].name).toBe('no-content');
  });

  test('a tool call with prose is scored on the prose, not the tool', () => {
    const body = toolCallBody('read', '{"path":"a.md"}', { content: 'Reading the file now.' });
    const s = scoreResponse(body, { enabled: true });
    expect(s.checks.some(c => c.name === 'no-content')).toBe(false);
    expect(s.checks.some(c => c.name === 'prose-substantive')).toBe(true);
  });

  test('multiple tool calls are all considered', () => {
    const body = JSON.stringify({
      choices: [{ message: { role: 'assistant', content: '', tool_calls: [
        { id: '1', type: 'function', function: { name: 'read', arguments: '{"path":"a.md"}' } },
        { id: '2', type: 'function', function: { name: 'read', arguments: '{}' } },
      ] } }],
    });
    const s = scoreResponse(body, { enabled: true });
    const populated = s.checks.find(c => c.name === 'tool-args-populated');
    expect(populated?.passed).toBe(false);
    expect(populated?.detail).toContain('1/2');
  });
});
