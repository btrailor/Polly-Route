import type { EmbeddedConfig } from './embeddedConfidence.js';
import type http from 'http';

export interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ContentPart[];
  name?: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
}

export interface ContentPart {
  type: 'text';
  text: string;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface Tool {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters?: unknown;
  };
}

export interface RequestBody {
  model: string;
  messages: Message[];
  tools?: Tool[];
  tool_choice?: unknown;
  stream?: boolean;
  max_tokens?: number;
  temperature?: number;
  /** Chain-execution routing hints. Honoured only for local targets. */
  metadata?: RoutingMetadata;
  [key: string]: unknown;
}

export type Complexity = 'LIGHT' | 'MEDIUM' | 'HEAVY';
export type VaultConfidence = 'DIRECT' | 'ADJACENT' | 'ABSENT';

/**
 * Capability tier requested by a caller that wants a specific model class.
 *
 * This is the chain-execution contract (Syntaxis `Chain` tool). A chain step
 * declares a tier; the chain runner passes it to the router; the router
 * resolves it to a concrete local model instead of guessing from complexity.
 *
 * `none` means the step needs no model at all — a deterministic script step.
 * `cloud` opts into the cloud fallback chain (never selected implicitly).
 */
export type ModelTier = 'light' | 'medium' | 'heavy' | 'none' | 'cloud';

/**
 * Routing metadata attached to a request by a chain runner or an agent.
 *
 * `tier` pins the model class. `model` pins an exact model id and wins over
 * `tier`. `localOnly` strips the cloud fallback chain entirely, so a
 * local-tier failure surfaces as an error rather than silently escalating to
 * a cloud provider.
 */
export interface RoutingMetadata {
  /**
   * Marks this request as test traffic.
   *
   * When true, the request is EXCLUDED from the metrics log and from the
   * persona reliability window. Test suites deliberately probe failure paths
   * -- an unresolvable model, a forced-local request that exceeds every
   * budget -- and those synthetic failures must not be counted as evidence
   * about a persona's real-world reliability.
   *
   * Measured 2026-11-14: 124 of the 137 "errors" the router had recorded
   * over 30 days came from one Syntaxis test hitting the live router. That
   * is 89% of every recorded failure, and it was silently shaping the
   * reliability signal.
   */
  /** Persona identifier used for reliability tracking and agentic routing. */
  persona?: string;
  testTraffic?: boolean;
  /** Requested model class. */
  tier?: ModelTier;
  /** Exact model id (e.g. "qwen2.5:7b"). Overrides `tier`. */
  model?: string;
  /** When true, never fall through to a cloud provider. */
  localOnly?: boolean;
  /**
   * Chain identifier, for request-log attribution.
   *
   * NAMING: this is the Syntaxis "flow" identifier (renamed from chainId on
   * 2026-10-31, when the Syntaxis execution unit was renamed Chain -> Flow).
   * The wire field keeps its name on purpose: in the ROUTER, "chain" means
   * the PROVIDER FALLBACK chain -- ChainEntry is one attempt at one provider,
   * and RoutingPlan.chain is that list. Renaming the wire field would make
   * the router less clear, not more.
   *
   * The producer side lives in
   * ~/.openclaw/workspace/projects/syntaxis/conductor/flow_runner.py.
   */
  chainId?: string;
  /** Step identifier within the chain, for request-log attribution. */
  /** Syntaxis "flow" step id. See the note on chainId above. */
  chainStep?: string;
}

export interface VaultSignal {
  confidence: VaultConfidence;
  score: number;
  chunks: string[];
}

export interface SkillSignal {
  hasSkill: boolean;
  skillName?: string;
  procedure?: string;
  score?: number;
}

export interface ConductorAction {
  id: string;
  description: string;
  execute: string;
  params: Record<string, { type: string; required?: boolean; description?: string; default?: unknown }>;
  gates: string[];
}

export interface ConductorSignal {
  /** True when a conductor domain matches the user's request. */
  matched: boolean;
  /** Domain id (e.g. "loom"). */
  domainId?: string;
  /** Domain description from manifest. */
  domainDescription?: string;
  /** System prompt extra from manifest. */
  systemPrompt?: string;
  /** All actions from the matched domain manifest. */
  actions?: ConductorAction[];
  /** Best-matching action id (e.g. "generate_scene"). */
  matchedActionId?: string;
  /** Match score (0–1). */
  score?: number;
  /** Pre-built context block to inject into the request. */
  contextBlock?: string;
}

export type RoutingTarget = 'LOCAL' | 'LOCAL+CTX' | 'CLOUD';

export interface ChainEntry {
  name: string;
  fn: (body: RequestBody) => Promise<http.IncomingMessage>;
  /**
   * The body this entry intends to dispatch, before any server-side contract
   * translation.
   *
   * The server needs this because the router's body carries the injected
   * vault/skill/conductor context, while the server's own `body` does not.
   * Translating the server's copy would drop that context; translating the
   * router's copy keeps it. Before this field existed, the server translated
   * its own body and the chain entry discarded the result -- so contract
   * translation never reached the local model.
   */
  requestBody?: RequestBody;
}

export interface RoutingPlan {
  target: RoutingTarget;
  chain: ChainEntry[];
  /** Whether confidence scoring is enabled for this routing plan. */
  confidenceEnabled?: boolean;
}

// ─── Confidence scoring: structural signal for router escalation ────────────

/**
 * Structural confidence signal produced by inspecting model output.
 *
 * The router uses this to decide whether a local model's response is
 * trustworthy enough to return, or whether it should be escalated to
 * a larger model in the fallback chain.
 */
export interface ConfidenceSignal {
  /** Overall confidence score in [0, 1]. */
  score: number;
  /** Human-readable label for the score tier. */
  tier: 'high' | 'medium' | 'low';
  /** Individual checks that contributed to the score. */
  checks: ConfidenceCheck[];
  /** True when the score is below the escalation threshold. */
  shouldEscalate: boolean;
}

export interface ConfidenceCheck {
  name: string;
  passed: boolean;
  /** Weight of this check in the final score (0–1). */
  weight: number;
  /** Short human-readable detail. */
  detail?: string;
}

/**
 * Configuration for the confidence scorer.
 */
export interface ConfidenceConfig {
  /** Master switch. When false, scoring is skipped and high confidence is returned. */
  enabled: boolean;
  /**
   * Embedded / C structural checks. When set, the scorer also runs the
   * embedded checks and folds their result into the score.
   *
   * These are SEPARATE from the main checks because they are calibrated
   * against a specific domain's real model output, and a check that has
   * no evidence behind it is noise. See `src/embeddedConfidence.ts`.
   */
  embedded?: EmbeddedConfig;
  /** Score below which the router should escalate to the next provider. */
  escalationThreshold: number;
  /** Known imports / modules that are valid in the target codebase. */
  knownImports?: string[];
  /** Known API call signatures (e.g. function names) that are valid. */
  knownApiCalls?: string[];
  /** Known type names that are valid in the target codebase. */
  knownTypes?: string[];
  /** Directory containing pre-validation hook scripts. If set and exists, the scorer runs hooks against code blocks in the output. */
  hookScriptsDir?: string;
  /** Directory containing cached codemap .md files (e.g. ~/.openclaw/codemaps/). If set, the scorer parses export surfaces, type index, and dependency graph sections to augment knownImports/knownTypes/knownApiCalls. */
  codemapDir?: string;
}

export interface RoutingDecision {
  complexity: Complexity;
  vault: VaultConfidence;
  vaultScore: number;
  skill?: SkillSignal;
  target: RoutingTarget;
  chain: string[];
}

export interface RequestLogEntry {
  ts: string;
  provider: string;
  complexity: Complexity;
  vault: VaultConfidence;
  skill?: boolean;
  skillName?: string;
  conductor?: boolean;
  conductorDomain?: string;
  ms: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  error?: string;
}
