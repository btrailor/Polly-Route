import fs from 'fs';
import path from 'path';
import type { ConfidenceConfig } from './types.js';
import type { LlamacppEndpoint } from './llamacppDiagnostics.js';

/**
 * The confidence scorer's configuration is re-exported from the canonical
 * definition in `types.ts` rather than restated here.
 *
 * It was a SECOND, hand-maintained copy, and the two had already drifted:
 * this one was missing `hookScriptsDir` and `codemapDir`, both of which
 * the live config file uses. A duplicated interface is a latent bug -- the
 * copy that is not canonical silently stops describing what the config can
 * contain, and the drift is invisible until someone reads the TYPE
 * instead of the runtime.
 */
export type { ConfidenceConfig };

export interface OllamaModel {
  id: string;
  name: string;
  maxChars: number;
  weight: 'light' | 'medium' | 'heavy';
  /** Model context window in tokens, used for the real budget calculation. */
  contextTokens?: number;
  /** Per-model chars-per-token override. */
  charsPerToken?: number;
  /** Per-model output headroom override (tokens). */
  headroomTokens?: number;
  /** When false, this model is skipped for agentic tool-use requests. Defaults to true. */
  supportsToolUse?: boolean;
}

export interface ProviderConfig {
  baseUrl: string;
  apiKey?: string;
  defaultModel?: string;
  dailyRequestLimit?: number;  // max requests per 24h rolling window (free tier enforcement)
  maxRequestChars?: number;    // skip provider if request exceeds this size
  timeoutMs?: number;           // optional per-provider timeout override
}

/** Estimate of characters consumed per token when checking context fit. */
export const DEFAULT_CHARS_PER_TOKEN = 2.0;

/** Output token headroom: reserve this fraction of the context window for generation. */
export const CONTEXT_HEADROOM_TOKENS = 4096;

/** Compute the safe character budget for a local model or endpoint.
 *  Uses the configured charsPerToken (default 2.0) and reserves headroom for the response.
 */
export function maxCharsForContext(
  contextTokens: number,
  charsPerToken: number = DEFAULT_CHARS_PER_TOKEN,
  headroomTokens: number = CONTEXT_HEADROOM_TOKENS,
): number {
  const usableTokens = Math.max(0, contextTokens - headroomTokens);
  return Math.floor(usableTokens * charsPerToken);
}

export interface SkillCoverageConfig {
  /** Path to the skill index markdown file. */
  indexPath: string;
  /** Maximum time to spend probing the skill index (ms). */
  timeoutMs: number;
}

export interface ConductorConfig {
  /** Path to the conductor domains directory. */
  domainsDir: string;
  /** Maximum time to spend probing domain manifests (ms). */
  timeoutMs: number;
  /** Minimum match score to trigger conductor routing (0–1). */
  minScore: number;
}

export interface ReliabilityConfig {
  /** Master switch for the persona reliability feedback loop. */
  enabled: boolean;
  /** Number of days to look back when computing local success rate. */
  windowDays?: number;
  /** Success rate below which local routing is biased toward cloud. */
  minSuccessRate?: number;
  /** Minimum model_error attempts before cloud bias can activate. */
  minAttempts?: number;
  /** Days after which old reliability records are garbage collected. */
  gcDays?: number;
}

export interface Config {
  port: number;
  ollama: {
    baseUrl: string;
    models: OllamaModel[];
    timeoutMs?: number;
    modelTimeouts?: Record<string, number>;
    probeTimeoutMs?: number;
    /** Global chars-per-token override for all Ollama models. */
    charsPerToken?: number;
    /** Global output headroom override for all Ollama models. */
    headroomTokens?: number;
  };
  providers: {
    groq?: ProviderConfig;
    cerebras?: ProviderConfig;
    deepseek?: ProviderConfig;
    openrouter_free?: ProviderConfig;
    google?: ProviderConfig;
    mistral?: ProviderConfig;
    openrouter?: ProviderConfig;
    ollamapro?: ProviderConfig;
    // Direct API adapters (bypass OpenRouter/Ollama Pro intermediary)
    kimi?: ProviderConfig;
    glm?: ProviderConfig;
    qwen?: ProviderConfig;
  };
  qmd: {
    baseUrl: string;
    collection: string;
    timeoutMs: number;
    minScore: number;
    /**
     * Whether the QMD fallback probe is enabled. Defaults to true for
     * backward compatibility. Set false when no QMD daemon is deployed —
     * the probe then fails every time, adding latency and noise without
     * recovering any request.
     */
    enabled?: boolean;
  };
  knowledgeSkill?: {
    baseUrl: string;
    timeoutMs: number;
  };
  skillCoverage?: SkillCoverageConfig;
  conductor?: ConductorConfig;
  reliability?: ReliabilityConfig;
  confidence?: ConfidenceConfig;
  llamacpp?: {
    /** Global defaults applied to every endpoint. */
    charsPerToken?: number;
    headroomTokens?: number;
    endpoints: LlamacppEndpoint[];
  };
}

/**
 * Default local model roster.
 *
 * The heavy tier deliberately points at the 32B coder rather than a 72B model.
 *
 * Why: on a 64 GB unified-memory Mac, qwen2.5:72b is ~47.4 GB on disk and
 * qwen2.5-coder:32b is ~19.9 GB. When both are resident the total (67.3 GB)
 * exceeds physical RAM, the Ollama runner dies with
 * `GGML_ASSERT([rsets->data count] == 0)`, and the router's fallback chain
 * silently hands the request to a cloud provider (ollamapro/kimi-k2.7-code).
 *
 * Superseded 2026-11-15 by Qwen3-Coder-30B-A3B: 18.6 GB on disk (1.3 GB
 * SMALLER than the dense 32B it replaces), 262,144 native context (run at
 * 131,072 -- see below), and only 3.3B of 30.5B parameters active per token
 * versus the dense 32B's 32B. Verified live 2026-11-15: correct answer,
 * non-thinking mode (empty thinking field).
 *
 * contextTokens is 131,072, not the native 262,144: this model's KV cache
 * is 52,224 B/token (48 layers, 4 KV heads), which is 1.8x Muse Glimmer's.
 * At 262,144 that is 13.69 GB of KV on top of 18.6 GB of weights = 32.3 GB
 * -- unsafe alongside Muse's 17 GB on a 64 GB machine. At 131,072 it is
 * 6.85 GB KV + 18.6 GB = 25.5 GB.
 *
 * The 131,072 is an OPERATING POINT chosen for the memory budget, not a
 * property of the model -- its native context is 262,144 (verified from
 * /api/show: qwen3moe.context_length). Raising it needs the KV math above
 * re-run against whatever else is resident. Do not "fix" it upward because
 * the native value is higher.
 *
 * qwen3:8b's native context is 40,960 (qwen3.context_length), not the
 * 32,768 its predecessor advertised.
 *
 * Duplicate ids are safe: OllamaAdapter.fits() and timeoutMsFor() both resolve
 * by model id, so a repeated id behaves like a distinct weight class entry.
 */
export const DEFAULT_OLLAMA_MODELS: OllamaModel[] = [
  { id: 'qwen3:8b',        name: 'Qwen3 8B',            maxChars:  28000, weight: 'light',  contextTokens: 40960 },
  { id: 'qwen3-coder:30b', name: 'Qwen3 Coder 30B-A3B', maxChars: 112000, weight: 'medium', contextTokens: 131072 },
  { id: 'qwen3-coder:30b', name: 'Qwen3 Coder 30B-A3B (heavy tier)', maxChars: 112000, weight: 'heavy', contextTokens: 131072 },
];

// Provider ids that share a single secret file. The map key is the provider id
// used in Config['providers']; the value is the secret filename base (without
// `_api_key` suffix). For example, `openrouter_free` resolves to `openrouter_api_key`.
const PROVIDER_SECRET_ALIASES: Record<string, string> = {
  openrouter_free: 'openrouter',
};

// Map provider ids to the env var that holds their API key fallback.
// Secrets live in ~/.openclaw/secrets/<provider>_api_key and are injected
// into the environment by the OpenClaw service or launchd.
const PROVIDER_ENV_KEYS: Record<string, string> = {
  groq: 'GROQ_API_KEY',
  cerebras: 'CEREBRAS_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  openrouter_free: 'OPENROUTER_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  google: 'GOOGLE_API_KEY',
  mistral: 'MISTRAL_API_KEY',
  ollamapro: 'OLLAMAPRO_API_KEY',
  // Direct API keys (bypass OpenRouter/Ollama Pro intermediary)
  kimi: 'KIMI_API_KEY',
  glm: 'GLM_API_KEY',
  qwen: 'QWEN_API_KEY',
};

// Resolve a provider API key from, in order:
// 1. The config JSON value
// 2. A matching environment variable
// 3. A secret file under ~/.openclaw/secrets/
const SECRETS_DIR = path.join(process.env.HOME || '.', '.openclaw', 'secrets');

function readSecretFile(secretName: string): string | undefined {
  const filePath = path.join(SECRETS_DIR, secretName);
  try {
    if (!fs.existsSync(filePath)) return undefined;
    const content = fs.readFileSync(filePath, 'utf-8').trim();
    return content || undefined;
  } catch {
    return undefined;
  }
}

function resolveProviderApiKeys(providers: Config['providers']): Config['providers'] {
  const resolved: Config['providers'] = {};
  for (const [id, cfg] of Object.entries(providers ?? {})) {
    if (!cfg) continue;
    const envKey = PROVIDER_ENV_KEYS[id];
    const secretBase = PROVIDER_SECRET_ALIASES[id] ?? id;
    const secretName = `${secretBase}_api_key`;
    const apiKey =
      cfg.apiKey?.trim()
      || (envKey ? process.env[envKey]?.trim() : undefined)
      || readSecretFile(secretName);
    resolved[id as keyof Config['providers']] = { ...cfg, apiKey };
  }
  return resolved;
}

/** True when a provider block exists in config and a non-empty API key resolved. */
export function providerIsConfigured(cfg?: ProviderConfig): boolean {
  return !!(cfg && cfg.apiKey && cfg.apiKey.length > 0);
}

export function loadConfig(): Config {
  const configPath = process.env.POLLY_ROUTER_CONFIG
    || path.join(__dirname, '..', 'polly-router.config.json');

  let raw: Partial<Config> = {};
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  } catch (e) {
    console.warn('[polly-route] Config not found, using defaults:', (e as Error).message);
  }

  return {
    port: Number(process.env.POLLY_ROUTER_PORT) || 4200,
    ollama: {
      baseUrl: raw.ollama?.baseUrl ?? 'http://127.0.0.1:11434',
      models: raw.ollama?.models ?? DEFAULT_OLLAMA_MODELS,
      timeoutMs: raw.ollama?.timeoutMs,
      modelTimeouts: raw.ollama?.modelTimeouts,
      probeTimeoutMs: raw.ollama?.probeTimeoutMs,
      charsPerToken: raw.ollama?.charsPerToken,
    },
    providers: resolveProviderApiKeys(raw.providers ?? {}),
    qmd: {
      baseUrl: raw.qmd?.baseUrl ?? 'http://localhost:8181',
      collection: raw.qmd?.collection ?? 'vault',
      timeoutMs: raw.qmd?.timeoutMs ?? 500,
      minScore: raw.qmd?.minScore ?? 0.89,
      enabled: raw.qmd?.enabled ?? true,
    },
    knowledgeSkill: raw.knowledgeSkill ?? {
      baseUrl: 'http://localhost:4201',
      timeoutMs: 2000,
    },
    skillCoverage: raw.skillCoverage ?? {
      indexPath: path.join(process.env.HOME || '.', '.openclaw', 'workspace', 'skills', 'available-skills', 'SKILL.md'),
      timeoutMs: 1000,
    },
    conductor: (() => {
      const cfg = raw.conductor;
      if (!cfg) return {
        domainsDir: path.join(process.env.HOME || '.', '.openclaw', 'workspace', 'projects', 'syntaxis', 'conductor', 'domains'),
        timeoutMs: 2000,
        minScore: 0.35,
      };
      // Expand ~ in domainsDir if present
      let domainsDir = cfg.domainsDir;
      if (domainsDir.startsWith('~/')) {
        domainsDir = path.join(process.env.HOME || '.', domainsDir.slice(2));
      }
      return { ...cfg, domainsDir };
    })(),
    reliability: raw.reliability,
    confidence: raw.confidence,
    llamacpp: (() => {
      if (!raw.llamacpp) return undefined;
      return {
        endpoints: raw.llamacpp.endpoints ?? [],
      };
    })(),
  };
}
