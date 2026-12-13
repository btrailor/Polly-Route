/**
 * Offline end-to-end verification of the I8 pass-through fix.
 *
 * Calls translateForLocal() (the real LOCAL dispatch path) with the tools
 * that were being stripped in production, and asserts they survive.
 *
 * Run against the COMPILED build:
 *   node scripts/verify-passThrough.js
 */

const { translateForLocal } = require('../dist/router.js');
const { loadModesConfig } = require('../dist/modes/loader.js');
const { applyModeToRequest } = require('../dist/modes/apply.js');

function makeTool(name) {
  return {
    type: 'function',
    function: {
      name,
      description: `${name} tool`,
      parameters: { type: 'object', properties: {} },
    },
  };
}

const MESSAGES = [
  { role: 'system', content: 'You are Polly. Create a progress card for substantial work.' },
  { role: 'user', content: 'Begin a 3-step plan for deploying a service.' },
];

const REQUEST_TOOLS = [
  makeTool('progress_card'),
  makeTool('update_plan'),
  makeTool('workboard_create'),
  makeTool('workboard_claim'),
  makeTool('workboard_read'),
  makeTool('read'),
  makeTool('exec'),
  makeTool('web_search'),
];

function check(label, actual, expectedPresent, expectedAbsent) {
  const present = expectedPresent.filter(n => actual.includes(n));
  const absent = expectedAbsent.filter(n => actual.includes(n));
  const ok = present.length === expectedPresent.length && absent.length === 0;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  console.log(`      dispatched: ${JSON.stringify(actual)}`);
  if (!ok) {
    console.log(`      expected present: ${JSON.stringify(expectedPresent)}`);
    console.log(`      expected absent:  ${JSON.stringify(expectedAbsent)}`);
  }
  return ok;
}

function main() {
  const body = {
    model: 'auto',
    messages: MESSAGES,
    tools: REQUEST_TOOLS,
    metadata: {},
  };

  // 1. Default mode — pass-through. Everything the caller sent must survive.
  const translated = translateForLocal(body, 'qwen3-coder:30b-ctx131k', 131072);
  const names = (translated.tools || []).map(t => t.function.name);
  let ok = check(
    'default mode: full pass-through (I8)',
    names,
    ['progress_card', 'update_plan', 'workboard_create', 'workboard_claim', 'workboard_read', 'read', 'exec', 'web_search'],
    [],
  );

  // 2. Ops mode denies web tools — they must be gone, the rest must survive.
  const modesConfig = loadModesConfig();
  const opsMode = modesConfig.modes['ops'];
  const applied = applyModeToRequest(opsMode, body, {});
  const translatedOps = translateForLocal(applied, 'qwen3-coder:30b-ctx131k', 131072);
  const opsNames = (translatedOps.tools || []).map(t => t.function.name);
  ok = check(
    'ops mode: web_search denied, everything else preserved',
    opsNames,
    ['progress_card', 'update_plan', 'workboard_create', 'read', 'exec'],
    ['web_search'],
  ) && ok;

  // 3. The system prompt must name the dispatched tools as available.
  const systemText = (translated.messages.find(m => m.role === 'system') || {}).content || '';
  const availableLine = systemText.split('Available tools:')[1]?.split('\n')[0] ?? '';
  const promptOk = availableLine.includes('progress_card') && availableLine.includes('workboard_create');
  console.log(`${promptOk ? 'PASS' : 'FAIL'}  system prompt names progress_card and workboard_create as available`);
  ok = promptOk && ok;

  console.log(ok ? '\nALL CHECKS PASSED' : '\nSOME CHECKS FAILED');
  process.exit(ok ? 0 : 1);
}

main();
