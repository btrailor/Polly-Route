import { describe, test, expect } from '@jest/globals';
import { loadConfig } from '../src/config';

describe('the live config files load', () => {
  test('config.json', () => {
    process.env.POLLY_ROUTER_CONFIG = '/Users/brettgershon/.openclaw/workspace/polly-router/config.json';
    const cfg = loadConfig();
    console.log('codemapDir:', cfg.confidence?.codemapDir);
    expect(cfg.confidence?.codemapDir).toBeDefined();
  });
  test('polly-router.config.json', () => {
    process.env.POLLY_ROUTER_CONFIG = '/Users/brettgershon/.openclaw/workspace/polly-router/polly-router.config.json';
    const cfg = loadConfig();
    console.log('codemapDir:', cfg.confidence?.codemapDir);
    expect(cfg.confidence?.codemapDir).toBeDefined();
  });
});
