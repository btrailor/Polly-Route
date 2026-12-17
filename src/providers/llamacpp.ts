import http from 'http';
import { RequestBody } from '../types.js';
import { LlamacppEndpoint } from '../llamacppDiagnostics.js';
import { dispatchOpenAI } from './base.js';
import { DEFAULT_CHARS_PER_TOKEN, CONTEXT_HEADROOM_TOKENS, maxCharsForContext } from '../config.js';

/**
 * llama-server (llama.cpp) provider adapter.
 *
 * llama-server exposes an OpenAI-compatible /v1/chat/completions endpoint.
 * Unlike Ollama, it guarantees the context size via -c at launch, and the
 * /props endpoint reports the actual n_ctx.
 *
 * This adapter lets the router dispatch to llama-server instances directly,
 * using the same contract-translation and tool-rewriting pipeline that
 * handles Ollama responses.
 */
/**
 * Apply an endpoint's minimum completion budget to a request body.
 *
 * Exported so the rule can be tested directly. The adapter calls this in
 * dispatch() before sending.
 */
export function applyMinMaxTokens(
  body: RequestBody,
  minMaxTokens?: number,
): RequestBody {
  if (!minMaxTokens) return body;
  if ((body.max_tokens ?? 0) >= minMaxTokens) return body;
  return { ...body, max_tokens: minMaxTokens };
}

export class LlamacppAdapter {
  constructor(private endpoint: LlamacppEndpoint, private defaults?: { charsPerToken?: number; headroomTokens?: number }) {}

  get modelId(): string {
    return this.endpoint.model;
  }

  get baseUrl(): string {
    return this.endpoint.baseUrl;
  }

  /** Provider name for logging and chain identification. */
  get name(): string {
    return `llamacpp/${this.endpoint.model}`;
  }

  /** True when this endpoint is believed capable of reliable agentic tool use. */
  supportsToolUse(): boolean {
    return this.endpoint.supportsToolUse !== false;
  }

  /**
   * Safe character budget for this endpoint.
   *
   * Budgets against the endpoint's ACTUAL context (`nCtx`) when known, and
   * only falls back to `minCtx` otherwise. `minCtx` is a minimum-acceptable
   * gate, not a statement about what the server can actually hold -- using it
   * as the budget is how a router promises 253,952 chars to a server holding
   * 16,384 and truncates the response mid-generation.
   */
  maxChars(): number {
    const ctx = this.endpoint.nCtx ?? this.endpoint.minCtx;
    return maxCharsForContext(
      ctx,
      this.endpoint.charsPerToken ?? this.defaults?.charsPerToken ?? DEFAULT_CHARS_PER_TOKEN,
      this.endpoint.headroomTokens ?? this.defaults?.headroomTokens ?? CONTEXT_HEADROOM_TOKENS,
    );
  }

  async dispatch(body: RequestBody): Promise<http.IncomingMessage> {
    // Always request non-streaming so server.ts can buffer,
    // rewrite text-format tool calls, and re-emit as SSE if needed.
    //
    // Enforce the endpoint's minimum completion budget.
    //
    // A reasoning model that runs out of output budget mid-thought
    // returns an EMPTY content with finish_reason "length" -- which is
    // indistinguishable from a broken model to the caller. Measured on
    // muse-glimmer-30b: max_tokens=200 produced 0/3 clean answers while
    // 500+ produced 3/3. The fix is to not ask for less than the model
    // needs to finish its reasoning.
    const nonStreamBody = applyMinMaxTokens({ ...body, stream: false }, this.endpoint.minMaxTokens);

    return dispatchOpenAI(
      `${this.endpoint.baseUrl}/v1`,
      'llamacpp', // no API key needed for local llama-server
      this.endpoint.model,
      nonStreamBody,
      { timeoutMs: this.endpoint.timeoutMs ?? 120_000 }
    );
  }

  async isAvailable(): Promise<boolean> {
    return new Promise((resolve) => {
      const req = http.get(`${this.endpoint.baseUrl}/props`, (res) => {
        resolve(res.statusCode === 200);
        res.resume();
      });
      req.on('error', () => resolve(false));
      req.setTimeout(2000, () => { req.destroy(); resolve(false); });
    });
  }
}