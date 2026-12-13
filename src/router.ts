import http from 'http';
import { RequestBody, Complexity, VaultSignal, SkillSignal, ConductorSignal, RoutingTarget, RoutingPlan, ChainEntry, ModelTier, RoutingMetadata, Tool } from './types.js';
import { Config, ProviderConfig, providerIsConfigured, OllamaModel } from './config.js';
import { OllamaAdapter } from './providers/ollama.js';
import { groqAdapter, cerebrasAdapter, deepseekAdapter, openrouterFreeAdapter, googleAdapter, mistralAdapter, openrouterAdapter, ollamaProAdapter } from './providers/cloud.js';
import { kimiAdapter } from './providers/kimi.js';
import { glmAdapter } from './providers/glm.js';
import { qwenAdapter } from './providers/qwen.js';
import { copilotAdapter } from './providers/copilot.js';
import { LlamacppAdapter } from './providers/llamacpp.js';
import { injectVaultContextMerged, estimateChars } from './injector.js';
import { isProviderAvailable } from './budget.js';
import { adjustTargetByReliability } from './reliability.js';
import { contractTranslate, DEFAULT_LOCAL_SURFACE } from './contractTranslation.js';
import { assertSurfaceCoverage } from './surfaceCoverage.js';
import { maxCharsForContext } from './config.js';
import { reliabilityGuardActive } from './reliabilityGuard.js';

/**
 * Tools that a caller explicitly granted to a subagent run via
 * `toolsAlsoAllow`, and which the launcher's prompt then requires the worker
 * to call. Stripping these on the LOCAL path makes the worker protocol
 * uncallable and aborts the turn after 3 identical tool failures.
 * Keep them even though they are absent from DEFAULT_LOCAL_SURFACE.
 *
 * Under pass-through semantics, these tools survive automatically,
 * so this constant is now only used for mode-deny logic (to know what to ADD back).
 */
const PROTOCOL_TOOL_NAMES = [
  'workboard_heartbeat',
  'workboard_complete',
  'workboard_block',
];

function log(msg: string, meta?: object) {
  const s = meta ? ' ' + JSON.stringify(meta) : '';
  console.log(`[${new Date().toISOString()}] ${msg}${s}`);
}

/**
 * Frontier-gate coverage-vs-complexity matrix.
 *
 * LOCAL      → Ollama local models, request body unchanged.
 * LOCAL+CTX  → Ollama local models with vault context injected.
 * CLOUD      → Free cloud first (Groq/Cerebras/Google/Mistral/OpenRouter),
 *              paid cloud last (Copilot/OpenRouter).
 *
 * The matrix degrades a LOCAL/LOCAL+CTX cell to CLOUD when the request
 * (plus any injected context) does not fit in a local model appropriate to
 * the complexity class.
 */
export function decideTarget(
  complexity: Complexity,
  vault: VaultSignal,
  contextFits: boolean,
  skill: SkillSignal = { hasSkill: false },
  explicitCloud = false,
  agenticToolUse = false,
): RoutingTarget {
  // Skill coverage can fill a vault gap: if we have a matching skill we treat
  // ABSENT knowledge as ADJACENT, because the skill procedure provides enough
  // structured context for a local model to attempt the task.
  const effectiveVault: VaultSignal['confidence'] =
    vault.confidence === 'ABSENT' && skill.hasSkill ? 'ADJACENT' : vault.confidence;

  // Explicit caller intent for the cloud tier outranks the inferred vault
  // signal.
  //
  // The vault probe is a semantic heuristic: measured on 2026-10-29, a
  // nonsense query ("zzz definitely not in vault qqq") scored 0.855 and
  // classified as DIRECT, so the probe returned DIRECT for every request and
  // the CLOUD branch was unreachable in practice. When a caller explicitly
  // asks for the cloud tier, that intent must win over a heuristic that
  // cannot currently tell "in the vault" from "not in the vault".
  //
  // This mirrors the precedence already used for model-over-tier.
  if (explicitCloud) return 'CLOUD';

  // Agentic tool-use requests that do not fit a capable local model are
  // escalated to CLOUD by the contextFits signal (pickLocalModel already
  // excluded weak tool-calling models). This avoids dispatching multi-step
  // tool work to models like Muse Glimmer that cannot reliably call tools.
  void agenticToolUse;

  switch (effectiveVault) {
    case 'DIRECT':
      return contextFits ? 'LOCAL' : 'CLOUD';
    case 'ADJACENT':
      if (complexity === 'LIGHT') return contextFits ? 'LOCAL' : 'CLOUD';
      if (complexity === 'MEDIUM') return contextFits ? 'LOCAL+CTX' : 'CLOUD';
      return 'CLOUD';
    case 'ABSENT':
    default:
      if (complexity === 'LIGHT') return contextFits ? 'LOCAL' : 'CLOUD';
      return 'CLOUD';
  }
}

function pickLocalModel(
  ollama: OllamaAdapter,
  llamacppAdapters: LlamacppAdapter[],
  complexity: Complexity,
  dispatchBody: RequestBody,
  agenticToolUse = false,
): ReturnType<OllamaAdapter['pickModel']> | { llamacpp: true } | null {
  const chars = estimateChars(dispatchBody.messages);
  // Use the same real budget helper that the size guard uses. Do NOT apply
  // an extra multiplier here; pickModel already reserves output headroom via
  // maxCharsForContext. Adding 1.2x here created Defect 2: pickModel selected a
  // model that the guard then rejected, stranding requests on cloud.
  const ollamaFitRaw =
    complexity === 'LIGHT'  ? ollama.pickModel(chars) :
    complexity === 'MEDIUM' ? ollama.pickModel(chars, 'medium') :
                              ollama.pickModel(chars, 'heavy');

  // For agentic tool-use work, drop local models that are known to be weak
  // at reliable multi-step tool calling (e.g. Muse Glimmer). This keeps the
  // LOCAL-vs-CLOUD decision honest: a request that only fits a weak model is
  // treated as not fitting locally.
  const ollamaFit = (agenticToolUse && ollamaFitRaw?.supportsToolUse === false)
    ? null
    : ollamaFitRaw;

  // The LOCAL-vs-CLOUD decision must consider EVERY local endpoint, not just
  // Ollama. Measured 2026-11-14 over 6,190 logged routing decisions:
  // requests fitting the Ollama budget went to cloud 2.2% of the time;
  // requests exceeding it went to cloud 77.1% of the time. But Muse Glimmer
  // had served 1,474 completions against the Ollama 32B's 1,087 -- it is the
  // primary local engine in practice -- while its guaranteed n_ctx never
  // entered this decision, because llamacpp endpoints were only consulted
  // later when the chain was BUILT (llamacpp-skip-size), long after the
  // target had already been chosen.
  const capableLlamacpp = agenticToolUse
    ? llamacppAdapters.filter(a => a.supportsToolUse())
    : llamacppAdapters;
  const llamacppFit = capableLlamacpp.some(a => {
    const max = a.maxChars();
    return max === 0 || chars <= max;
  });

  if (ollamaFit) return ollamaFit;
  if (llamacppFit) return { llamacpp: true };
  return null;
}

/**
 * Resolve a requested capability tier to a concrete local weight class.
 *
 * The chain-execution contract: a chain step declares `tier`, and the router
 * honours it instead of guessing from complexity. Returns the minimum weight
 * class to select within, or null when the tier means "no local model".
 */
function tierToWeight(tier: ModelTier): 'light' | 'medium' | 'heavy' | null {
  if (tier === 'light') return 'light';
  if (tier === 'medium') return 'medium';
  if (tier === 'heavy') return 'heavy';
  return null; // 'none' and 'cloud' select no local weight class
}

/**
 * Find an exact model id among the registered Ollama models or the configured
 * llama.cpp endpoints.
 *
 * An unresolvable id must NOT silently resolve to a different model -- a chain
 * step that asked for a specific model must not be served another one.
 */
function resolveExactModel(
  modelId: string,
  ollamaModels: OllamaModel[],
  llamacppEndpoints: { model: string }[],
): { ollama: OllamaModel | null; llamacpp: { model: string } | null } {
  return {
    ollama: ollamaModels.find(m => m.id === modelId) ?? null,
    llamacpp: llamacppEndpoints.find(e => e.model === modelId) ?? null,
  };
}

/**
 * Build a local-only chain: every local endpoint that fits, no cloud.
 *
 * Used when `metadata.localOnly` is set but the routing target resolved to
 * CLOUD (for example because the caller also asked for the cloud tier). The
 * constraint wins.
 */
function buildLocalOnlyChain(
  ollama: OllamaAdapter,
  llamacppAdapters: LlamacppAdapter[],
  localBody: RequestBody,
  agenticToolUse = false,
): ChainEntry[] {
  const out: ChainEntry[] = [];
  const localChars = estimateChars(localBody.messages);

  for (const adapter of llamacppAdapters) {
    if (agenticToolUse && !adapter.supportsToolUse()) {
      log('llamacpp-skip-tool-use', { provider: adapter.name, reason: 'agentic request, weak tool caller' });
      continue;
    }
    const maxChars = adapter.maxChars();
    if (maxChars > 0 && localChars > maxChars) continue;
    const translatedLlc = translateForLocal(localBody, adapter.modelId);
    out.push({
      name: adapter.name,
      fn: () => adapter.dispatch(translatedLlc),
      requestBody: translatedLlc,
    });
  }

  const model = ollama.pickModel(localChars);
  if (model && !(agenticToolUse && model.supportsToolUse === false)) {
    const localChars2 = localChars;
    if (ollama.fits(model, localChars2)) {
      const translatedOllama = translateForLocal(localBody, model.id, model.contextTokens);
      out.push({
        name: `ollama/${model.id}`,
        fn: () => ollama.dispatch(model, translatedOllama),
        requestBody: translatedOllama,
      });
    }
  }
  return out;
}

/**
 * Translate a request for a LOCAL model: reduce the tool surface to what the
 * local model can actually use, and rewrite the system prompt to match.
 *
 * This lives in the ROUTER, not the server, because only the router has BOTH
 * the captured body (which carries the injected vault chunks, skill procedure
 * and conductor context) AND the target model id.
 *
 * The server used to do this translation on its own body -- which lacks the
 * injected context -- and the result was then DISCARDED, because the chain
 * entries dispatch their own captured body and ignore the argument. Measured
 * 2026-10-29: a request with 40 tools sent 2,237 tokens of tool definitions
 * to the local model, where translation would have reduced 40 tools to the
 * ~9 in DEFAULT_LOCAL_SURFACE.
 *
 * NEW SEMANTICS:
 * - PASS-THROUGH AS THE DEFAULT (I8)
 * - The caller's original tool list is preserved, minus any tools denied by mode policy
 * - This is the only point where the router strips tools for the LOCAL path
 * - The router must NOT re-derive a tool allowlist from its own hardcoded list
 */
export function translateForLocal(
  body: RequestBody,
  modelId: string,
  contextTokens?: number,
): RequestBody {
  const tokens = contextTokens ?? ({
    'qwen2.5:7b': 32768,
    'qwen2.5-coder:32b': 32768,
    'qwen2.5:72b': 32768,
  }[modelId] ?? 8192);
  const maxChars = maxCharsForContext(tokens);

  // NEW: Pass through the tools as provided by the caller, minus any denied by mode policy.
  // Mode policy already computed this set in `applyModeToRequest` before routing.
  const toolNames = (body.tools ?? []).map((t: any) => t.function?.name).filter(Boolean);
  
  // The router must NOT re-derive a tool allowlist from its own hardcoded list.
  // Instead, it preserves the original tools and lets `contractTranslate` do
  // the work of stripping only what mode policy explicitly denied.

  const translated = contractTranslate(
    body.messages ?? [],
    body.tools ?? [],
    { localSurface: toolNames, maxTokens: Math.floor(maxChars / 4), model: modelId },
  );
  
  log('contract-translation', {
    model: modelId,
    removedTools: translated.removedTools.length,
    compressed: translated.compressed,
    estimatedTokens: translated.estimatedTokens,
    // Note: in pass-through mode, `keptProtocolTools` is not applicable
    // because the protocol tools were already preserved by the caller.
  });

  // I8 — Surface coverage. Every tool the caller carried must survive to the
  // dispatched body. `body` here is the caller's body AFTER applyModeToRequest
  // has already removed mode-denied tools, so a denied tool is absent from the
  // original set entirely and never counts as "lost".
  //
  // This is the tripwire that would have caught the original defect: before
  // the pass-through fix, `progress_card` was dropped here every time and
  // nothing reported it. A violation is logged, not acted on — pass-through
  // means the lost set is always empty, and if it is not, the strip that
  // caused it needs to be found.
  enforceI8(body.tools ?? [], translated.tools, []);

  return { ...body, messages: translated.messages, tools: translated.tools };
}

/**
 * I8 enforcement: check that all non-denied tools from the original request
 * survived to the dispatched body.
 *
 * Logged, never acted on: the pass-through contract guarantees the lost set
 * is empty, so a non-empty set means a tool was stripped somewhere upstream
 * and needs to be found rather than silently repaired here.
 */
export function enforceI8(
  originalTools: Tool[],
  dispatchedTools: Tool[],
  deniedTools: string[]
): void {
  const lost = assertSurfaceCoverage(originalTools, dispatchedTools, deniedTools);
  if (lost.size > 0) {
    log('surface-coverage-violation', {
      lostTools: Array.from(lost),
      originalCount: originalTools.length,
      dispatchedCount: dispatchedTools.length,
    });
  }
}


export async function buildChain(
  body: RequestBody,
  complexity: Complexity,
  vault: VaultSignal,
  config: Config,
  skill: SkillSignal = { hasSkill: false },
  persona?: string,
  taskType?: string,
  forcedTarget?: RoutingTarget,
  conductor: ConductorSignal = { matched: false },
  agenticToolUse = false,
): Promise<RoutingPlan> {
  const ollama = new OllamaAdapter(config.ollama.models, config.ollama.baseUrl, config.ollama);
  const ollamaOk = await ollama.isAvailable();
  const requestChars = estimateChars(body.messages);

  // Build llamacpp adapters for any configured llama-server endpoints.
  // llama-server guarantees n_ctx (unlike Ollama's unknown num_ctx), so we
  // prefer it when available. Each endpoint is a separate local dispatch target.
  //
  // Built HERE, before the target is chosen, because the LOCAL-vs-CLOUD
  // decision needs these budgets. Previously they were constructed after
  // decideTarget() had already run, so a llama.cpp endpoint's guaranteed
  // context never influenced whether a request could be served locally.
  const llamacppAdapters = (config.llamacpp?.endpoints ?? []).map(ep => new LlamacppAdapter(ep, config.llamacpp));

  // Build a unified context list: vault chunks first, then the matching skill
  // procedure if the skill index covered the request domain, then conductor
  // domain context if a conductor manifest matched the request.
  const contextChunks: string[] = [
    ...(vault.confidence !== 'ABSENT' ? vault.chunks : []),
    ...(skill.hasSkill && skill.procedure ? [`Skill procedure: ${skill.skillName ?? 'unknown'}\n${skill.procedure}`] : []),
    ...(conductor.matched && conductor.contextBlock ? [conductor.contextBlock] : []),
  ];

  // Merge vault context into the request's existing system message rather
  // than appending a second one. Some local backends (colibri, port 8000)
  // accept exactly ONE system message and require it first — appending a
  // second made every vault-carrying request fail with
  // 400 "System message must be at the beginning." See injectVaultContextMerged.
  const enriched = contextChunks.length
    ? injectVaultContextMerged(body, contextChunks)
    : body;

  // Decide the frontier-gate target. Fit checks use the actual model class
  // (light / medium / heavy) that would be dispatched for the complexity.
  let target: RoutingTarget;
  let localBody: RequestBody;

  // Explicit caller intent for the cloud tier outranks the inferred vault
  // signal. See the `explicitCloud` note below.
  // `localOnly` is a HARD constraint ("never leave this machine"), so it
  // overrides even an explicit `tier: 'cloud'`. Without this, the two hints
  // contradict each other and the chain would silently reach the cloud.
  const explicitCloud = body.metadata?.tier === 'cloud'
    && body.metadata?.localOnly !== true;
  if (vault.confidence === 'DIRECT') {
    // Inject the built context on the LOCAL path.
    //
    // This branch used `localBody = body` while `cloudBody` used `enriched`,
    // so the cheap local path -- the one that needs the context most --
    // received LESS context than the paid one. Measured 2026-10-29: a norns
    // request built 3,643 chars (pack procedure + vault excerpts + conductor
    // manifest) and the local model received 58 chars, just the bare user
    // message. The pack probe fired, built a procedure, and that procedure
    // was discarded.
    //
    // The rule now matches the ADJACENT and ABSENT branches: LIGHT keeps
    // the bare body (simple task, save the tokens), MEDIUM and above get
    // the enriched body. Vault confidence decides the TIER; it should not
    // decide whether the retrieved context is used.
    const useEnriched = contextChunks.length > 0 && complexity !== 'LIGHT';
    const dispatchBody = useEnriched ? enriched : body;
    const fits = (ollamaOk || llamacppAdapters.length > 0) && pickLocalModel(ollama, llamacppAdapters, complexity, dispatchBody, agenticToolUse) !== null;
    target = decideTarget(complexity, vault, fits, skill, explicitCloud, agenticToolUse);
    localBody = dispatchBody;
  } else if (vault.confidence === 'ADJACENT') {
    if (complexity === 'LIGHT') {
      const fits = (ollamaOk || llamacppAdapters.length > 0) && pickLocalModel(ollama, llamacppAdapters, complexity, body, agenticToolUse) !== null;
      target = decideTarget(complexity, vault, fits, skill, explicitCloud, agenticToolUse);
      localBody = body;
    } else if (complexity === 'MEDIUM') {
      const fits = (ollamaOk || llamacppAdapters.length > 0) && pickLocalModel(ollama, llamacppAdapters, complexity, enriched, agenticToolUse) !== null;
      target = decideTarget(complexity, vault, fits, skill, explicitCloud, agenticToolUse);
      localBody = enriched;
    } else {
      target = 'CLOUD';
      localBody = enriched;
    }
  } else { // ABSENT
    if (skill.hasSkill) {
      // Skill coverage fills the vault gap: route like ADJACENT using the
      // skill procedure as injected context.
      if (complexity === 'LIGHT') {
        const fits = (ollamaOk || llamacppAdapters.length > 0) && pickLocalModel(ollama, llamacppAdapters, complexity, body, agenticToolUse) !== null;
        target = decideTarget(complexity, vault, fits, skill, explicitCloud, agenticToolUse);
        localBody = body;
      } else if (complexity === 'MEDIUM') {
        const fits = (ollamaOk || llamacppAdapters.length > 0) && pickLocalModel(ollama, llamacppAdapters, complexity, enriched, agenticToolUse) !== null;
        target = decideTarget(complexity, vault, fits, skill, explicitCloud, agenticToolUse);
        localBody = enriched;
      } else {
        target = 'CLOUD';
        localBody = enriched;
      }
    } else {
      if (complexity === 'LIGHT') {
        const fits = (ollamaOk || llamacppAdapters.length > 0) && pickLocalModel(ollama, llamacppAdapters, complexity, body, agenticToolUse) !== null;
        target = decideTarget(complexity, vault, fits, skill, explicitCloud, agenticToolUse);
        localBody = body;
      } else {
        target = 'CLOUD';
        localBody = body;
      }
    }
  }

  // Cloud fallback uses the enriched body whenever any context was injected.
  const cloudBody = contextChunks.length ? enriched : body;

  // Conductor-aware routing: when a conductor domain matched, the context
  // block gives a local model enough structure to handle the task reliably.
  // Bias toward LOCAL+CTX (or LOCAL for LIGHT tasks) unless forced otherwise.
  if (conductor.matched && !forcedTarget) {
    // Treat conductor context like ADJACENT vault knowledge for routing:
    // a local model with the manifest injected can handle MEDIUM tasks.
    if (target === 'CLOUD') {
      const fits = (ollamaOk || llamacppAdapters.length > 0) && pickLocalModel(ollama, llamacppAdapters, complexity, enriched, agenticToolUse) !== null;
      if (fits) {
        target = complexity === 'LIGHT' ? 'LOCAL' : 'LOCAL+CTX';
        localBody = enriched;
        log('conductor-routing', {
          domain: conductor.domainId,
          action: conductor.matchedActionId,
          before: 'CLOUD',
          after: target,
        });
      }
    }
  }

  // Persona reliability guard: only apply when persona+task_type are known
  // AND the R3-F.1 readiness guard reports the local stack is healthy.
  if (persona && taskType) {
    const reliabilityActive = await reliabilityGuardActive(config).catch(() => false);
    const adjusted = adjustTargetByReliability(target, persona, taskType, config, reliabilityActive);
    if (adjusted !== target) {
      log('reliability-bias', { persona, taskType, before: target, after: adjusted });
      target = adjusted;
    }
  }

  // Mode-resolver forced target (e.g. lockdown forces LOCAL, strips cloud).
  // This runs AFTER all other target logic so it can never be overridden.
  // It also overrides any reliability bias that would otherwise send an
  // absolute-local request to a cloud provider.
  const forceLocal = forcedTarget === 'LOCAL' || forcedTarget === 'LOCAL+CTX';
  const forceCloud = forcedTarget === 'CLOUD';
  if (forceLocal) {
    target = forcedTarget;
  } else if (forceCloud) {
    target = 'CLOUD';
  }

  log('routing', {
    complexity,
    agenticToolUse,
    vault: vault.confidence,
    vaultScore: vault.score.toFixed(2),
    skill: skill.hasSkill ? (skill.skillName ?? 'yes') : 'no',
    skillScore: skill.score ?? 0,
    conductor: conductor.matched ? (conductor.domainId ?? 'yes') : 'no',
    conductorScore: conductor.score ?? 0,
    conductorAction: conductor.matchedActionId ?? null,
    target,
    requestChars,
    enrichedChars: estimateChars(enriched.messages),
    confidenceEnabled: !!(config as any).confidence?.enabled,
  });

  const p = config.providers;
  const chain: ChainEntry[] = [];

  const groq      = p.groq      ? groqAdapter(p.groq)           : null;
  const cerebras  = p.cerebras  ? cerebrasAdapter(p.cerebras)   : null;
  const google    = p.google    ? googleAdapter(p.google)        : null;
  const mistral   = p.mistral   ? mistralAdapter(p.mistral)     : null;
  const openrouter = p.openrouter ? openrouterAdapter(p.openrouter) : null;
  const deepseek      = p.deepseek      ? deepseekAdapter(p.deepseek)           : null;
  const openrouterFree = p.openrouter_free ? openrouterFreeAdapter(p.openrouter_free) : null;
  const ollamapro = p.ollamapro ? ollamaProAdapter(p.ollamapro) : null;
  // Direct API adapters — preferred over OpenRouter/Ollama Pro for Kimi/GLM/Qwen
  const kimi = p.kimi ? kimiAdapter(p.kimi) : null;
  const glm  = p.glm  ? glmAdapter(p.glm)  : null;
  const qwen = p.qwen ? qwenAdapter(p.qwen) : null;
  const copilot   = copilotAdapter();

  const push = (name: string, fn: ChainEntry['fn'] | null, cfg?: ProviderConfig, dispatchBody: RequestBody = cloudBody) => {
    if (!fn) return;
    if (cfg && !providerIsConfigured(cfg)) {
      log('skip-no-credentials', { provider: name });
      return;
    }
    const sizeChars = estimateChars(dispatchBody.messages);
    if (cfg && !isProviderAvailable(name, cfg.dailyRequestLimit, cfg.maxRequestChars, sizeChars)) return;
    // Honor the body the server passes in: it may carry contract-translated
    // messages and tools. Fall back to the captured body when absent.
    chain.push({ name, fn: (b?: RequestBody) => fn(b ?? dispatchBody), requestBody: dispatchBody });
  };
  const pushOllama = (model: ReturnType<OllamaAdapter['pickModel']>, dispatchBody: RequestBody) => {
    if (!model) return;
    if (agenticToolUse && model.supportsToolUse === false) {
      log('ollama-skip-tool-use', { provider: `ollama/${model.id}`, reason: 'agentic request, weak tool caller' });
      return;
    }
    const localChars = estimateChars(dispatchBody.messages);
    if (!ollama.fits(model, localChars)) {
      log('ollama-skip-size', { provider: `ollama/${model.id}`, requestChars: localChars, maxChars: ollama.maxCharsFor(model.id) });
      return;
    }
    // Translate HERE, where the captured (enriched) body and the model id
    // both exist. See translateForLocal().
    const translated = translateForLocal(dispatchBody, model.id, model.contextTokens);
    chain.push({
      name: `ollama/${model.id}`,
      fn: () => ollama.dispatch(model, translated),
      requestBody: translated,
    });
  };

  // Chain-execution routing hints. `metadata.model` pins an exact model id and
  // wins over `metadata.tier`. `metadata.localOnly` strips the cloud fallback
  // chain so a local failure surfaces as an error instead of silently
  // escalating to a cloud provider.
  const routingMeta: RoutingMetadata = body.metadata ?? {};
  const requestedTier = routingMeta.tier;
  const requestedModel = routingMeta.model;
  const localOnly = routingMeta.localOnly === true;


  // An explicit tier/model pin also forces the local target, unless the
  // caller explicitly asked for the cloud tier.
  const tierForcesLocal = requestedModel !== undefined
    || (requestedTier !== undefined && requestedTier !== 'cloud');

  if (target === 'LOCAL' || target === 'LOCAL+CTX' || tierForcesLocal) {
    // Primary: local model appropriate to the complexity class.
    // Prefer llamacpp endpoints (guaranteed n_ctx), then Ollama.
    // Skip endpoints whose guaranteed n_ctx can't fit the request.
    const localChars = estimateChars(localBody.messages);

    let exactOllama: OllamaModel | null = null;
    let exactLlamacpp: { model: string } | null = null;
    if (requestedModel !== undefined) {
      const resolved = resolveExactModel(requestedModel, config.ollama.models, config.llamacpp?.endpoints ?? []);
      exactOllama = resolved.ollama;
      exactLlamacpp = resolved.llamacpp;
      if (!exactOllama && !exactLlamacpp) {
        // Fail loudly. Do NOT silently substitute a different model: a chain
        // step that asked for a specific model must not be served another one.
        log('exact-model-unresolvable', { requestedModel, chainId: routingMeta.chainId, chainStep: routingMeta.chainStep });
        chain.push({
          name: `unresolvable:${requestedModel}`,
          fn: () => Promise.reject(new Error(`Requested model is unresolvable: ${requestedModel}`)),
        });
        return { target: 'LOCAL', chain, confidenceEnabled: !!(config as any).confidence?.enabled };
      }
      log('exact-model-pinned', { requestedModel, resolvedAs: exactOllama ? `ollama/${exactOllama.id}` : `llamacpp/${exactLlamacpp!.model}` });
    }

    if (exactLlamacpp) {
      const adapter = llamacppAdapters.find(a => a.modelId === exactLlamacpp!.model);
      if (adapter) {
        if (agenticToolUse && !adapter.supportsToolUse()) {
          log('llamacpp-skip-tool-use', { provider: adapter.name, reason: 'agentic request, weak tool caller (exact model pin)' });
        } else {
          const translatedLlc = translateForLocal(localBody, adapter.modelId);
          chain.push({
            name: adapter.name,
            fn: () => adapter.dispatch(translatedLlc),
            requestBody: translatedLlc,
          });
        }
      }
    } else {
      for (const adapter of llamacppAdapters) {
        // When an exact model is pinned, other llamacpp endpoints are skipped.
        if (requestedModel !== undefined) continue;
        if (agenticToolUse && !adapter.supportsToolUse()) {
          log('llamacpp-skip-tool-use', { provider: adapter.name, reason: 'agentic request, weak tool caller' });
          continue;
        }
        const endpoint = config.llamacpp?.endpoints?.find(ep => ep.model === adapter.modelId);
        const maxChars = adapter.maxChars();
        if (maxChars > 0 && localChars > maxChars) {
          log('llamacpp-skip-size', { provider: adapter.name, requestChars: localChars, maxChars, estimatedTokens: Math.ceil(localChars / 2.0) });
          continue;
        }
        const translatedLlc = translateForLocal(localBody, adapter.modelId);
      chain.push({
        name: adapter.name,
        fn: () => adapter.dispatch(translatedLlc),
        requestBody: translatedLlc,
      });
      }
    }

    if (exactOllama) {
      pushOllama(exactOllama, localBody);
    } else if (requestedModel === undefined) {
      // Tier-aware selection: when a tier is requested, select within that
      // weight class rather than the complexity-derived class.
      const tierWeight = requestedTier !== undefined ? tierToWeight(requestedTier) : null;
      const localModel = tierWeight
        ? ollama.pickModel(localChars, tierWeight)
        : pickLocalModel(ollama, llamacppAdapters, complexity, localBody, agenticToolUse);

      // A tier pin forces the LOCAL target, which OVERRIDES a correct CLOUD
      // decision -- and decideTarget() only picks LOCAL when the request FITS
      // a local budget. A tier-pinned request that does not fit any Ollama
      // model used to end up with an empty local chain and a bare 502
      // (measured 2026-11-02: a 90,089-char request with metadata.tier=light).
      //
      // The fix is the same as the untiered path: a llama.cpp endpoint with a
      // large enough guaranteed n_ctx IS a valid local target. Measured
      // 2026-11-14: Muse Glimmer's budget never entered this decision at all.
      const capableLlamacppForTier = agenticToolUse
        ? llamacppAdapters.filter(a => a.supportsToolUse())
        : llamacppAdapters;
      const llamacppTierFit = capableLlamacppForTier.some(a => {
        const maxChars = a.maxChars();
        return maxChars === 0 || localChars <= maxChars;
      });

      if (localModel && !('llamacpp' in localModel)) {
        pushOllama(localModel, localBody);
      } else if (!localModel && !llamacppTierFit) {
        // No Ollama model in this weight class fits AND no llama.cpp endpoint
        // has a large enough guaranteed n_ctx. Log the same diagnostic the
        // original condition produced: the original logged when there were no
        // llamacpp adapters at all OR when every one of them was too small.
        log('local-request-exceeds-all-endpoints', { target, requestChars: localChars, ollamaModels: config.ollama.models.map(m => ({ id: m.id, budget: ollama.maxCharsFor(m.id) })) });
      }
    }

    // Did anything local actually get added to the chain?
    //
    // A tier pin forces the LOCAL target, which OVERRIDES a correct CLOUD
    // decision -- and decideTarget() only picks LOCAL when the request FITS a
    // local budget. So a tier-pinned request that does not fit ends up with
    // an empty local chain, and the caller receives a bare
    // 502 "All providers failed" with no explanation.
    //
    // Measured 2026-11-02: a 90,089-char request with metadata.tier=light
    // produced exactly that -- routing logged target=CLOUD (correct),
    // llamacpp-skip-size logged 92,485 > 24,576, then forced-local overrode
    // it and the request died with an opaque 502.
    //
    // So: when a tier forced local and nothing local can serve the request,
    // say so explicitly. The error names the actual size and the largest
    // local budget, so the caller can act on it.
    const localChainEntries = chain.filter(e =>
      e.name.startsWith('ollama/') || e.name.startsWith('llamacpp/'));
    if (tierForcesLocal && localChainEntries.length === 0) {
      const budgets = [
        ...config.ollama.models.map(m => ({ provider: `ollama/${m.id}`, maxChars: ollama.maxCharsFor(m.id) })),
        ...llamacppAdapters.map(a => ({ provider: a.name, maxChars: a.maxChars() })),
      ];
      const largest = budgets.reduce((acc, b) => Math.max(acc, b.maxChars), 0);
      const detail = budgets.length
        ? `request is ${localChars} chars; largest local budget is ${largest} chars `
          + `(${budgets.map(b => `${b.provider}: ${b.maxChars}`).join(', ')})`
        : `request is ${localChars} chars and no local model is registered`;
      const message = `No local model can serve this request: ${detail}. `
        + `The requested tier forces the local path, so it cannot fall back to cloud. `
        + `Shorten the request, raise the tier's model budget, or allow cloud.`;

      log('local-capacity-exceeded', {
        requestChars: localChars,
        largestLocalBudget: largest,
        budgets,
        requestedTier: requestedTier ?? null,
        requestedModel: requestedModel ?? null,
        chainId: routingMeta.chainId,
        chainStep: routingMeta.chainStep,
      });

      chain.push({
        name: 'local-capacity-exceeded',
        fn: () => Promise.reject(new Error(message)),
      });
    }

    if (forceLocal || localOnly) {
      // Lockdown / forced-local / chain localOnly: no cloud fallback, no
      // copilot, no openrouter. A local failure surfaces as an error rather
      // than silently escalating to a cloud provider.
      log('forced-local', { forcedTarget, complexity, localOnly, chainId: routingMeta.chainId, chainStep: routingMeta.chainStep });
    } else {
      // Fallback cloud chain in case local fails.
      // Ollama Pro is the primary cloud fallback (preferred cloud tier).
      push('ollamapro',      ollamapro      ? (b?: RequestBody) => ollamapro(b ?? cloudBody)      : null, p.ollamapro, cloudBody);
      // Direct API adapters — bypass OpenRouter intermediary
      push('kimi',           kimi           ? (b?: RequestBody) => kimi(b ?? cloudBody)           : null, p.kimi, cloudBody);
      push('glm',            glm            ? (b?: RequestBody) => glm(b ?? cloudBody)            : null, p.glm, cloudBody);
      push('qwen',           qwen           ? (b?: RequestBody) => qwen(b ?? cloudBody)           : null, p.qwen, cloudBody);
      // Free cloud tiers as deeper fallback
      push('google',         google         ? (b?: RequestBody) => google(b ?? cloudBody)         : null, p.google, cloudBody);
      push('groq',           groq           ? (b?: RequestBody) => groq(b ?? cloudBody)           : null, p.groq, cloudBody);
      push('deepseek',       deepseek       ? (b?: RequestBody) => deepseek(b ?? cloudBody)       : null, p.deepseek, cloudBody);
      push('openrouter_free', openrouterFree ? (b?: RequestBody) => openrouterFree(b ?? cloudBody) : null, p.openrouter_free, cloudBody);
      push('mistral',        mistral        ? (b?: RequestBody) => mistral(b ?? cloudBody)        : null, p.mistral, cloudBody);
      push('cerebras',       cerebras       ? (b?: RequestBody) => cerebras(b ?? cloudBody)       : null, p.cerebras, cloudBody);
      chain.push({ name: 'copilot', fn: (b?: RequestBody) => copilot(b ?? cloudBody) });
    }
  } else { // CLOUD
    // `localOnly` is a hard constraint ("never leave this machine"). It
    // overrides the cloud target, including one forced by an explicit
    // `metadata.tier: 'cloud'`. Without this the two hints contradict each
    // other and a chain step could silently reach a cloud provider.
    if (localOnly) {
      log('local-only-overrides-cloud-target', {
        chainId: routingMeta.chainId,
        chainStep: routingMeta.chainStep,
      });
      const forced = buildLocalOnlyChain(ollama, llamacppAdapters, localBody, agenticToolUse);
      chain.push(...forced);
      return { target: 'LOCAL', chain, confidenceEnabled: !!(config as any).confidence?.enabled };
    }
    // Ollama Pro is the primary cloud target (preferred cloud tier).
    push('ollamapro',      ollamapro      ? (b?: RequestBody) => ollamapro(b ?? cloudBody)      : null, p.ollamapro, cloudBody);
    // Direct API adapters — bypass OpenRouter intermediary
    push('kimi',           kimi           ? (b?: RequestBody) => kimi(b ?? cloudBody)           : null, p.kimi, cloudBody);
    push('glm',            glm            ? (b?: RequestBody) => glm(b ?? cloudBody)            : null, p.glm, cloudBody);
    push('qwen',           qwen           ? (b?: RequestBody) => qwen(b ?? cloudBody)           : null, p.qwen, cloudBody);
    // Free cloud tiers as deeper fallback
    push('google',         google         ? (b?: RequestBody) => google(b ?? cloudBody)         : null, p.google, cloudBody);
    push('groq',           groq           ? (b?: RequestBody) => groq(b ?? cloudBody)           : null, p.groq, cloudBody);
    push('deepseek',       deepseek       ? (b?: RequestBody) => deepseek(b ?? cloudBody)       : null, p.deepseek, cloudBody);
    push('openrouter_free', openrouterFree ? (b?: RequestBody) => openrouterFree(b ?? cloudBody) : null, p.openrouter_free, cloudBody);
    push('mistral',        mistral        ? (b?: RequestBody) => mistral(b ?? cloudBody)        : null, p.mistral, cloudBody);
    push('cerebras',       cerebras       ? (b?: RequestBody) => cerebras(b ?? cloudBody)       : null, p.cerebras, cloudBody);
    chain.push({ name: 'copilot', fn: (b?: RequestBody) => copilot(b ?? cloudBody) });
  }

  // Last resort (skipped in forced-local mode)
  if (!forceLocal && !localOnly && openrouter) chain.push({ name: 'openrouter', fn: (b?: RequestBody) => openrouter(b ?? cloudBody) });

  return {
    target,
    chain,
    confidenceEnabled: !!(config as any).confidence?.enabled,
  };
}
