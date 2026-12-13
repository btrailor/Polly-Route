import { Message, Complexity, ContentPart, RequestBody, Tool, RoutingMetadata } from './types.js';

const HEAVY_PATTERNS = [
  /architect/i, /refactor/i, /design system/i, /debug.*complex/i,
  /multi.?file/i, /implement.*from scratch/i, /optimize.*algorithm/i,
  /security audit/i, /threat model/i, /distributed/i,
];

const LIGHT_PATTERNS = [
  /^(hi|hello|hey|thanks|ok|yes|no|sure)\b/i,
  /what (is|are|does|time|day)/i,
  /translate/i, /define /i, /spell /i,
  /remind me/i, /heartbeat/i, /status check/i,
];

function messageText(msg: Message): string {
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return (msg.content as ContentPart[]).map(c => c.text ?? '').join(' ');
  }
  return '';
}

// ─── Agentic tool-use detection heuristic ─────────────────────────────────

const PROTOCOL_TOOL_NAMES = new Set([
  'workboard_heartbeat',
  'workboard_complete',
  'workboard_block',
]);

const TOOL_HEAVY_AGENTS = new Set([
  'code-architect',
  'infra-eng',
  'aleph-specialist',
  'coding-agent',
  'frontend-dev',
  'sre',
  'devops',
  'ops',
  'security',
  'polly-router',
  'syntaxis',
  'aleph',
]);

/**
 * Keywords that suggest the user wants multi-step tool work
 * (exec, git, file operations, build/deploy commands).
 */
const AGENTIC_KEYWORDS = new RegExp(
  '\\b(' + [
    'git','gitignore','commit','push','pull','branch','merge','rebase','clone','checkout','stash',
    'harden','purge','clean','artifact','artifacts','sanitize','delete','remove','rm','del',
    'exec','spawn','shell','run','command','script','bash','zsh','sh',
    'file','files','folder','folders','directory','directories','path','paths',
    'read','write','edit','patch','apply','copy','cp','move','mv','rename','mkdir','mkfile',
    'build','rebuild','compile','make','cmake','cargo','npm','yarn','pnpm','pip','install',
    'test','tests','testing','pytest','jest','lint','format','ci','cd',
    'deploy','deployment','docker','dockerfile','compose','kubernetes','k8s','helm',
    'systemd','service','nginx','crontab','cron','scheduled','schedule',
    'configure','config','setup','environment','env','variable','variables',
  ].join('|') + ')\\b',
  'i'
);

/**
 * System-prompt markers that explicitly instruct the model to call tools.
 */
const AGENTIC_SYSTEM_MARKERS = new RegExp(
  '(' + [
    '\\byou are a(?:n)?\\s+(?:coding|software|infra|devops|agentic|tool[- ]?using|file|system|operations|security|subagent|worker)\\s+(?:agent|model|assistant)\\b',
    '\\b(call|invoke|use)\\s+(?:the\\s+)?(?:exec|file|git|tool|tools|function|functions)\\b',
    '\\bmulti[- ]?step\\b',
    '\\bplan and execute\\b',
    '\\bplan.*execute\\b',
    '\\boperate on files\\b',
    '\\bfunction calling\\b',
    '\\btool calling\\b',
    '\\btool[- ]?use\\b',
    '\\byou may use tools\\b',
    '\\btools? you have\\b',
    '\\bavailable tools\\b',
  ].join('|') + ')',
  'i'
);

function allMessagesText(messages: Message[]): string {
  return messages.map(messageText).join(' ').toLowerCase();
}

function systemPromptText(messages: Message[]): string {
  const sys = messages.find(m => m.role === 'system');
  return sys ? messageText(sys).toLowerCase() : '';
}

function lastUserText(messages: Message[]): string {
  const last = [...messages].reverse().find(m => m.role === 'user');
  return last ? messageText(last).toLowerCase() : '';
}

function hasAgenticTools(tools?: Tool[]): boolean {
  if (!tools || tools.length === 0) return false;
  for (const t of tools) {
    const name = t.function?.name ?? '';
    if (PROTOCOL_TOOL_NAMES.has(name)) continue;
    const normalizedName = name.replace(/[-_]/g, ' ');
    if (AGENTIC_KEYWORDS.test(normalizedName)) return true;
    const description = t.function?.description ?? '';
    if (AGENTIC_KEYWORDS.test(description)) return true;
  }
  return false;
}

function hasAgenticProfile(metadata?: RoutingMetadata, agent?: unknown): boolean {
  const names: string[] = [];
  if (metadata?.persona) names.push(metadata.persona.toLowerCase());
  if (typeof agent === 'object' && agent !== null) {
    const a = agent as Record<string, unknown>;
    if (typeof a.name === 'string') names.push(a.name.toLowerCase());
    if (typeof a.id === 'string') names.push(a.id.toLowerCase());
  }
  return names.some(n => TOOL_HEAVY_AGENTS.has(n));
}

function hasAgenticSystemPrompt(messages: Message[]): boolean {
  return AGENTIC_SYSTEM_MARKERS.test(systemPromptText(messages));
}

function hasAgenticKeywords(messages: Message[]): boolean {
  const text = allMessagesText(messages);
  return AGENTIC_KEYWORDS.test(text);
}

export interface RequestClassification {
  complexity: Complexity;
  agenticToolUse: boolean;
}

/**
 * Detect whether a request likely requires reliable multi-step tool calling.
 *
 * Signals:
 * - Non-protocol tools whose names/descriptions mention exec/git/file/build ops.
 * - Agent metadata that names a tool-heavy persona (code-architect, infra-eng, ...).
 * - A system prompt that explicitly instructs tool use.
 * - Keywords in any message text that indicate git/exec/file/build work.
 */
export function detectAgenticToolUse(body: RequestBody): boolean {
  const messages = body.messages ?? [];
  if (hasAgenticTools(body.tools)) return true;
  if (hasAgenticProfile(body.metadata, (body as any).agent)) return true;
  if (hasAgenticSystemPrompt(messages)) return true;
  if (hasAgenticKeywords(messages)) return true;
  return false;
}

/**
 * Full request classification: complexity class plus the agentic-tool-use signal.
 *
 * Keeps LIGHT/MEDIUM/HEAVY semantics unchanged; the new signal is additive.
 */
export function classifyRequest(body: RequestBody): RequestClassification {
  return {
    complexity: classifyComplexity(body.messages ?? []),
    agenticToolUse: detectAgenticToolUse(body),
  };
}

export function classifyComplexity(messages: Message[]): Complexity {
  const last = [...messages].reverse().find(m => m.role === 'user');
  if (!last) return 'MEDIUM';
  const text = messageText(last).toLowerCase();
  const toks = text.split(/\s+/).length;
  if (LIGHT_PATTERNS.some(p => p.test(text)) && toks < 30) return 'LIGHT';
  if (HEAVY_PATTERNS.some(p => p.test(text)) || toks > 800) return 'HEAVY';
  return 'MEDIUM';
}

export function getLastUserMessage(messages: Message[]): string {
  const last = [...messages].reverse().find(m => m.role === 'user');
  return last ? messageText(last) : '';
}
