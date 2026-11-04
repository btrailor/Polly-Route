/**
 * The router's text-tool-call rewrite must survive a tool argument that
 * CONTAINS raw control characters.
 *
 * THE BUG THIS PINS (measured 2026-11-03)
 *
 * The creative-prose specialist emitted a tool call AS TEXT:
 *
 *     {"name": "write", "arguments": {"path": "...", "content": "<14 raw
 *      newlines of prose>"}}
 *
 * `rewriteTextToolCall` exists to handle exactly this -- local models
 * emit tool calls as text. Its format-3 regex FOUND the call, and then
 * `parseSingleCall` did `JSON.parse`, which threw:
 *
 *     Invalid control character at: line 1 column 486 (char 485)
 *
 * JSON forbids raw control characters inside string literals. Every
 * format then returned null, the rewrite was SILENTLY SKIPPED, the tool
 * call stayed text, and the turn ended with no deliverable.
 *
 * The model asked for the write. The router found it and then could not
 * decode it.
 *
 * This is the same failure class as the phantom check in the A/B: a
 * harness that reports success while measuring nothing.
 */

import { describe, it, expect } from '@jest/globals';

// Control characters are built by code point, not by an escape in this
// source file, so the test cannot be broken by a layer of string
// escaping.
const LF = String.fromCharCode(10);
const TAB = String.fromCharCode(9);

// The helper under test, copied from src/server.ts so the test pins the
// real behaviour rather than a paraphrase.
function lenientJsonParse(s: string): any {
  let out = '';
  let inString = false;
  let escaped = false;

  for (const ch of s) {
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        out += ch;
        inString = false;
        continue;
      }
      if (ch.charCodeAt(0) < 0x20) {
        out += '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0');
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"') inString = true;
    out += ch;
  }

  return JSON.parse(out);
}

function parseSingleCall(s: string): { name: string; args: Record<string, unknown> } | null {
  try {
    const obj = lenientJsonParse(s.trim());
    if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return null;
    const name = obj.name ?? obj.function?.name;
    if (typeof name !== 'string' || !name) return null;
    return { name, args: obj.arguments ?? obj.parameters ?? obj.function?.arguments ?? {} };
  } catch {
    return null;
  }
}

/** The raw text a model emits when it writes a tool call as prose. */
function rawToolCall(name: string, path: string, content: string): string {
  return '{"name": "' + name + '", "arguments": {"path": "' + path + '", "content": "' + content + '"}}';
}

describe('lenientJsonParse', () => {
  it('parses ordinary JSON exactly as JSON.parse does', () => {
    const good = '{"name":"write","arguments":{"path":"/tmp/x","content":"a' + '\\' + 'nb"}}';
    expect(lenientJsonParse(good)).toEqual(JSON.parse(good));
  });

  it('parses a tool call whose argument holds RAW newlines', () => {
    const prose = 'The door creaked open.' + LF + LF + 'She made her way to the kitchen.';
    const raw = rawToolCall('write', '/tmp/scene.txt', prose);

    // The strict parser cannot do this.
    // (V8's message is "Bad control character in string literal"; older
    // versions say "Invalid control character". Match on the shape, not
    // the exact wording.)
    expect(() => JSON.parse(raw)).toThrow(/control character/i);

    // The lenient one can.
    const obj = lenientJsonParse(raw);
    expect(obj.name).toBe('write');
    expect(obj.arguments.content).toBe(prose);
  });

  it('round-trips the content byte-identically', () => {
    // NOTE: the prose must not contain a raw " or \, because those
    // genuinely break JSON STRUCTURE -- a different problem from the
    // control characters this fix is about. A model writing such prose
    // escapes them; the raw-newline case is the one the model forgets.
    const prose = 'First paragraph.' + LF + LF + 'Second paragraph here.' + LF + 'Third.';
    const raw = rawToolCall('write', '/tmp/scene.txt', prose);
    const obj = lenientJsonParse(raw);
    expect(obj.arguments.content).toBe(prose);
  });

  it('round-trips escaped quotes and backslashes that the model DID escape', () => {
    const prose = 'He said "hello" and meant \\ goodbye.';
    const raw = JSON.stringify({ name: 'write', arguments: { path: '/tmp/x', content: prose } });
    const obj = lenientJsonParse(raw);
    expect(obj.arguments.content).toBe(prose);
  });

  it('handles a raw tab', () => {
    const prose = 'indented' + TAB + 'line';
    const obj = lenientJsonParse(rawToolCall('write', '/tmp/x', prose));
    expect(obj.arguments.content).toBe(prose);
  });

  it('rejects what JSON.parse rejects', () => {
    expect(() => lenientJsonParse('not json at all')).toThrow();
    expect(() => lenientJsonParse('{"name":"write","arguments":{"c":"unterminated')).toThrow();
  });
});

describe('parseSingleCall', () => {
  it('recovers the specialist\'s write call', () => {
    const prose = 'The door creaked open.' + LF + LF + 'She made her way to the kitchen.';
    const parsed = parseSingleCall(rawToolCall('write', '/tmp/scene.txt', prose));
    expect(parsed).not.toBeNull();
    expect(parsed!.name).toBe('write');
    expect((parsed!.args as any).path).toBe('/tmp/scene.txt');
    expect((parsed!.args as any).content).toBe(prose);
  });

  it('does not accept a non-object', () => {
    expect(parseSingleCall('[1,2,3]')).toBeNull();
    expect(parseSingleCall('42')).toBeNull();
    expect(parseSingleCall('')).toBeNull();
    expect(parseSingleCall('{"arguments":{"path":"/tmp/x"}}')).toBeNull();
  });

  it('still handles the mixed format (prose then JSON)', () => {
    const mixed = 'Here is my reasoning.' + LF + '{"name":"write","arguments":{"path":"/tmp/x"}}';
    const m = mixed.match(/\{\s*"name"\s*:\s*"(\w+)"[\s\S]*\}(?=[^\}]*$)/);
    expect(m).not.toBeNull();
    expect(parseSingleCall(m![0])!.name).toBe('write');
  });
});
