import { describe, test, expect } from '@jest/globals';
import { classifyRequest, detectAgenticToolUse } from '../src/classifier';
import { RequestBody } from '../src/types';

function makeBody(overrides: Partial<RequestBody> = {}): RequestBody {
  return {
    model: 'auto',
    messages: [{ role: 'user', content: 'hi' }],
    ...overrides,
  };
}

describe('detectAgenticToolUse', () => {
  test('plain greeting is not agentic', () => {
    const body = makeBody({ messages: [{ role: 'user', content: 'hi' }] });
    expect(detectAgenticToolUse(body)).toBe(false);
  });

  test('detects the incident message: harden .gitignore and purge artifacts', () => {
    const body = makeBody({ messages: [{ role: 'user', content: 'harden .gitignore and purge artifacts' }] });
    expect(detectAgenticToolUse(body)).toBe(true);
  });

  test('detects git/build/deploy keywords', () => {
    expect(detectAgenticToolUse(makeBody({ messages: [{ role: 'user', content: 'commit and push the latest changes' }] }))).toBe(true);
    expect(detectAgenticToolUse(makeBody({ messages: [{ role: 'user', content: 'build the docker image and deploy' }] }))).toBe(true);
    expect(detectAgenticToolUse(makeBody({ messages: [{ role: 'user', content: 'run npm install' }] }))).toBe(true);
  });

  test('detects agentic tools', () => {
    const body = makeBody({
      tools: [
        { type: 'function', function: { name: 'exec', description: 'Run a shell command' } },
      ],
    });
    expect(detectAgenticToolUse(body)).toBe(true);
  });

  test('ignores protocol-only tools', () => {
    const body = makeBody({
      tools: [
        { type: 'function', function: { name: 'workboard_heartbeat', description: 'Keep the workboard alive' } },
        { type: 'function', function: { name: 'workboard_complete', description: 'Mark complete' } },
      ],
    });
    expect(detectAgenticToolUse(body)).toBe(false);
  });

  test('detects tool-heavy agent persona', () => {
    const body = makeBody({ metadata: { persona: 'code-architect' } });
    expect(detectAgenticToolUse(body)).toBe(true);
  });

  test('detects agent object name', () => {
    const body = makeBody({ agent: { name: 'infra-eng' } } as any);
    expect(detectAgenticToolUse(body)).toBe(true);
  });

  test('detects system prompt that instructs tool use', () => {
    const body = makeBody({
      messages: [
        { role: 'system', content: 'You are a coding agent. Use the exec tool to edit files.' },
        { role: 'user', content: 'help me refactor' },
      ],
    });
    expect(detectAgenticToolUse(body)).toBe(true);
  });
});

describe('classifyRequest', () => {
  test('returns complexity unchanged and agentic signal alongside', () => {
    const body = makeBody({ messages: [{ role: 'user', content: 'harden .gitignore and purge artifacts' }] });
    const result = classifyRequest(body);
    // The message is short but not matched by the existing LIGHT patterns,
    // so the existing LIGHT/MEDIUM/HEAVY logic is unchanged.
    expect(result.complexity).toBe('MEDIUM');
    expect(result.agenticToolUse).toBe(true);
  });

  test('non-agentic request has agenticToolUse false', () => {
    const body = makeBody({ messages: [{ role: 'user', content: 'explain quantum computing' }] });
    const result = classifyRequest(body);
    expect(result.agenticToolUse).toBe(false);
  });
});
