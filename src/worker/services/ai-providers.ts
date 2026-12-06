// Multi-provider AI integrations (Cloudflare Workers AI, OpenAI, Anthropic, Google Gemini,
// OpenRouter, or any custom OpenAI-compatible API) with encrypted credentials, fallback ordering,
// and daily/monthly request + token usage tracking in D1.
import type { Env } from '../env';
import { loadSettings, type AppSettings } from '../db/settings';
import { all, first, run } from '../db/db';
import { decryptJson, encryptJson } from '../lib/crypto';
import { badRequest, errorMessage, HttpError, notFound } from '../lib/errors';
import { newId } from '../lib/ids';
import { logError } from '../lib/log';
import { dayKey } from '../lib/time';
import { AI_PROVIDER_INFO, type AiProviderType } from '../../shared/constants';

export const DEFAULT_AI_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

export interface AiChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_call_id?: string;
  name?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

export interface AiToolDef {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface NormalizedToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface AiCompletionOutput {
  text: string;
  toolCalls: NormalizedToolCall[];
  usage: { inputTokens: number; outputTokens: number };
  providerId: number;
  model: string;
}

export interface AiProviderRow {
  id: number;
  type: AiProviderType;
  name: string;
  model: string;
  config: string;
  status: 'unknown' | 'connected' | 'error';
  last_error: string | null;
  checked_at: number | null;
  priority: number;
  is_default: number;
  daily_limit: number | null;
  monthly_limit: number | null;
  created_at: number;
}

export interface AiProviderConfig {
  apiKey?: string;
  baseUrl?: string;
}

export interface AiUsageTotals {
  requestsToday: number;
  requestsMonth: number;
  tokensToday: number;
  tokensMonth: number;
}

export interface AiProviderInfo {
  id: number;
  type: AiProviderType;
  name: string;
  model: string;
  status: 'unknown' | 'connected' | 'error';
  lastError: string | null;
  checkedAt: number | null;
  priority: number;
  isDefault: boolean;
  dailyLimit: number | null;
  monthlyLimit: number | null;
  usedToday: number;
  usedMonth: number;
  tokensToday: number;
  tokensMonth: number;
  config: Record<string, string>;
}

export interface AiProvidersOverview {
  providers: AiProviderInfo[];
  builtIn: {
    available: boolean;
    model: string;
    isDefault: boolean;
    usedToday: number;
    usedMonth: number;
    tokensToday: number;
    tokensMonth: number;
  };
}

// ── Helpers: masking, validation, response parsing ───────────────────────────────────────────

function maskSecret(s: string): string {
  if (!s) return '';
  if (s.length <= 8) return '••••••••';
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

function isMasked(s: string): boolean {
  return s.includes('••••');
}

export function resolveBuiltInModel(env: Env, settings?: Pick<AppSettings, 'aiModel'> | null): string {
  return settings?.aiModel?.trim() || env.AI_MODEL?.trim() || DEFAULT_AI_MODEL;
}

function normalizeBaseUrl(type: AiProviderType, raw?: string): string {
  const value = (raw ?? '').trim().replace(/\/+$/, '');
  if (!value) {
    if (AI_PROVIDER_INFO[type].needsBaseUrl) throw badRequest('Enter a base URL (e.g. https://api.example.com/v1).');
    return AI_PROVIDER_INFO[type].defaultBaseUrl;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw badRequest('Base URL must be a valid http(s) URL.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw badRequest('Base URL must start with https:// or http://.');
  }
  return value;
}

function parseConfigInput(type: AiProviderType, raw: Record<string, unknown>, existing?: AiProviderConfig): AiProviderConfig {
  const info = AI_PROVIDER_INFO[type];
  if (type === 'cloudflare') return {};
  const rawKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '';
  const apiKey = rawKey && isMasked(rawKey) ? (existing?.apiKey ?? '') : rawKey || (existing?.apiKey ?? '');
  if (info.needsKey && !apiKey) throw badRequest(`${info.label} requires an API key.`);
  const rawBase = typeof raw.baseUrl === 'string' ? raw.baseUrl.trim() : existing?.baseUrl;
  const baseUrl = type === 'custom' || rawBase ? normalizeBaseUrl(type, rawBase) : info.defaultBaseUrl;
  return { ...(apiKey ? { apiKey } : {}), ...(baseUrl ? { baseUrl } : {}) };
}

function maskedConfig(type: AiProviderType, cfg: AiProviderConfig): Record<string, string> {
  if (type === 'cloudflare') return {};
  const out: Record<string, string> = {};
  if (cfg.baseUrl && (type === 'custom' || cfg.baseUrl !== AI_PROVIDER_INFO[type].defaultBaseUrl)) {
    out.baseUrl = cfg.baseUrl;
  }
  if (cfg.apiKey) out.apiKey = maskSecret(cfg.apiKey);
  return out;
}

function estimateTokens(messages: AiChatMessage[], outputText: string): { inputTokens: number; outputTokens: number } {
  const inputChars = messages.reduce((sum, m) => sum + (m.content?.length ?? 0), 0);
  return {
    inputTokens: Math.max(1, Math.ceil(inputChars / 4)),
    outputTokens: Math.max(1, Math.ceil(outputText.length / 4)),
  };
}

function parseToolArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // ignore malformed JSON tool args
    }
  }
  return {};
}

export function extractOpenAiOrWorkersOutput(
  raw: unknown,
  fallbackMessages: AiChatMessage[],
): { text: string; toolCalls: NormalizedToolCall[]; usage: { inputTokens: number; outputTokens: number } } {
  if (!raw || typeof raw !== 'object') return { text: '', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } };
  const r = raw as Record<string, unknown>;
  const toolCalls: NormalizedToolCall[] = [];
  let text = '';

  if (Array.isArray(r.choices) && r.choices.length > 0) {
    const msg = ((r.choices[0] as Record<string, unknown>)?.message ?? {}) as Record<string, unknown>;
    if (typeof msg.content === 'string') text = msg.content;
    if (Array.isArray(msg.tool_calls)) {
      msg.tool_calls.forEach((tc: unknown, idx: number) => {
        if (!tc || typeof tc !== 'object') return;
        const t = tc as Record<string, unknown>;
        const fn = (t.function ?? {}) as Record<string, unknown>;
        const name = typeof fn.name === 'string' ? fn.name : typeof t.name === 'string' ? t.name : '';
        if (!name) return;
        toolCalls.push({
          id: typeof t.id === 'string' && t.id ? t.id : `call_${idx + 1}`,
          name,
          args: parseToolArgs(fn.arguments ?? t.arguments),
        });
      });
    }
  } else {
    if (typeof r.response === 'string') text = r.response;
    if (Array.isArray(r.tool_calls)) {
      r.tool_calls.forEach((tc: unknown, idx: number) => {
        if (!tc || typeof tc !== 'object') return;
        const t = tc as Record<string, unknown>;
        const name = typeof t.name === 'string' ? t.name : '';
        if (!name) return;
        toolCalls.push({
          id: typeof t.id === 'string' && t.id ? t.id : `call_${idx + 1}`,
          name,
          args: parseToolArgs(t.arguments),
        });
      });
    }
  }

  const trimmed = text.trim();
  const rawUsage = (r.usage ?? null) as Record<string, unknown> | null;
  const est = estimateTokens(fallbackMessages, trimmed);
  const inputTokens = typeof rawUsage?.prompt_tokens === 'number' ? rawUsage.prompt_tokens : typeof rawUsage?.input_tokens === 'number' ? rawUsage.input_tokens : est.inputTokens;
  const outputTokens =
    typeof rawUsage?.completion_tokens === 'number' ? rawUsage.completion_tokens : typeof rawUsage?.output_tokens === 'number' ? rawUsage.output_tokens : est.outputTokens;
  return { text: trimmed, toolCalls, usage: { inputTokens, outputTokens } };
}

// ── Usage tracking in D1 (ai_usage) ──────────────────────────────────────────────────────────

export async function recordAiUsage(db: D1Database, providerId: number, usage: { inputTokens: number; outputTokens: number }): Promise<void> {
  const day = dayKey();
  await run(
    db,
    `INSERT INTO ai_usage (provider_id, day, requests, input_tokens, output_tokens)
     VALUES (?, ?, 1, ?, ?)
     ON CONFLICT (provider_id, day) DO UPDATE SET
       requests = requests + 1,
       input_tokens = input_tokens + excluded.input_tokens,
       output_tokens = output_tokens + excluded.output_tokens`,
    providerId,
    day,
    Math.max(0, Math.round(usage.inputTokens)),
    Math.max(0, Math.round(usage.outputTokens)),
  ).catch((e) => logError('ai.usage_record_failed', e, { providerId }));
}

export async function allAiUsage(db: D1Database): Promise<Map<number, AiUsageTotals>> {
  const today = dayKey();
  const monthPrefix = `${today.slice(0, 7)}%`;
  const [todayRows, monthRows] = await Promise.all([
    all<{ provider_id: number; requests: number; input_tokens: number; output_tokens: number }>(
      db,
      'SELECT provider_id, requests, input_tokens, output_tokens FROM ai_usage WHERE day = ?',
      today,
    ),
    all<{ provider_id: number; requests: number; tokens: number }>(
      db,
      'SELECT provider_id, SUM(requests) AS requests, SUM(input_tokens + output_tokens) AS tokens FROM ai_usage WHERE day LIKE ? GROUP BY provider_id',
      monthPrefix,
    ),
  ]);
  const map = new Map<number, AiUsageTotals>();
  for (const r of monthRows) {
    map.set(r.provider_id, { requestsToday: 0, requestsMonth: r.requests ?? 0, tokensToday: 0, tokensMonth: r.tokens ?? 0 });
  }
  for (const r of todayRows) {
    const cur = map.get(r.provider_id) ?? { requestsToday: 0, requestsMonth: r.requests, tokensToday: 0, tokensMonth: r.input_tokens + r.output_tokens };
    cur.requestsToday = r.requests;
    cur.tokensToday = r.input_tokens + r.output_tokens;
    map.set(r.provider_id, cur);
  }
  return map;
}

// ── Low-level provider adapters ──────────────────────────────────────────────────────────────

async function callWorkersAi(
  env: Env,
  model: string,
  opts: { messages: AiChatMessage[]; tools?: AiToolDef[]; max_tokens?: number; temperature?: number },
) {
  if (!env.AI) throw new Error('Workers AI binding (AI) is not attached to this Worker.');
  const payload: Record<string, unknown> = {
    messages: opts.messages,
    max_tokens: opts.max_tokens ?? 1024,
    temperature: opts.temperature ?? 0.3,
  };
  if (opts.tools?.length) payload.tools = opts.tools;
  const raw = await (env.AI as { run: (m: string, p: Record<string, unknown>) => Promise<unknown> }).run(model, payload);
  return extractOpenAiOrWorkersOutput(raw, opts.messages);
}

async function callOpenAiCompatible(
  type: AiProviderType,
  model: string,
  cfg: AiProviderConfig,
  opts: { messages: AiChatMessage[]; tools?: AiToolDef[]; max_tokens?: number; temperature?: number },
) {
  const baseUrl = normalizeBaseUrl(type, cfg.baseUrl);
  const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
  if (type === 'openrouter') {
    headers['X-Title'] = 'OpenInbox';
  }
  const body: Record<string, unknown> = {
    model,
    messages: opts.messages,
    max_tokens: opts.max_tokens ?? 1024,
    temperature: opts.temperature ?? 0.3,
  };
  if (opts.tools?.length) body.tools = opts.tools;

  const res = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 240) || res.statusText}`);
  }
  const data = await res.json();
  return extractOpenAiOrWorkersOutput(data, opts.messages);
}

async function callAnthropic(
  model: string,
  cfg: AiProviderConfig,
  opts: { messages: AiChatMessage[]; tools?: AiToolDef[]; max_tokens?: number; temperature?: number },
) {
  const baseUrl = normalizeBaseUrl('anthropic', cfg.baseUrl);
  const endpoint = baseUrl.endsWith('/messages') ? baseUrl : `${baseUrl}/messages`;
  const systemParts: string[] = [];
  const anthropicMessages: Array<{ role: 'user' | 'assistant'; content: unknown }> = [];

  for (const m of opts.messages) {
    if (m.role === 'system') {
      systemParts.push(m.content);
    } else if (m.role === 'assistant' && m.tool_calls?.length) {
      const blocks: unknown[] = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const tc of m.tool_calls) {
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input: parseToolArgs(tc.function.arguments) });
      }
      anthropicMessages.push({ role: 'assistant', content: blocks });
    } else if (m.role === 'tool') {
      anthropicMessages.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: m.tool_call_id ?? 'call_1', content: m.content }],
      });
    } else if (m.role === 'user' || m.role === 'assistant') {
      anthropicMessages.push({ role: m.role, content: m.content });
    }
  }

  const body: Record<string, unknown> = {
    model,
    max_tokens: opts.max_tokens ?? 1024,
    temperature: opts.temperature ?? 0.3,
    messages: anthropicMessages,
  };
  if (systemParts.length) body.system = systemParts.join('\n\n');
  if (opts.tools?.length) {
    body.tools = opts.tools.map((t) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters,
    }));
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': cfg.apiKey ?? '',
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 240) || res.statusText}`);
  }
  const data = (await res.json()) as {
    content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
    usage?: { input_tokens?: number; output_tokens?: number };
  };
  const texts: string[] = [];
  const toolCalls: NormalizedToolCall[] = [];
  for (const block of data.content ?? []) {
    if (block.type === 'text' && block.text) texts.push(block.text);
    if (block.type === 'tool_use' && block.name) {
      toolCalls.push({ id: block.id || `call_${toolCalls.length + 1}`, name: block.name, args: block.input ?? {} });
    }
  }
  const text = texts.join('\n').trim();
  const est = estimateTokens(opts.messages, text);
  return {
    text,
    toolCalls,
    usage: {
      inputTokens: data.usage?.input_tokens ?? est.inputTokens,
      outputTokens: data.usage?.output_tokens ?? est.outputTokens,
    },
  };
}

async function invokeSingleProvider(
  env: Env,
  provider: { type: AiProviderType; model: string; config: AiProviderConfig },
  opts: { messages: AiChatMessage[]; tools?: AiToolDef[]; max_tokens?: number; temperature?: number },
) {
  if (provider.type === 'cloudflare') return callWorkersAi(env, provider.model, opts);
  if (provider.type === 'anthropic') return callAnthropic(provider.model, provider.config, opts);
  return callOpenAiCompatible(provider.type, provider.model, provider.config, opts);
}

// ── Candidate resolution & fallback execution ────────────────────────────────────────────────

interface Candidate {
  id: number;
  type: AiProviderType;
  name: string;
  model: string;
  config: AiProviderConfig;
  dailyLimit: number | null;
  monthlyLimit: number | null;
}

async function resolveCandidates(env: Env, settings?: AppSettings): Promise<Candidate[]> {
  const s = settings ?? (await loadSettings(env.DB));
  const rows = await all<AiProviderRow>(env.DB, 'SELECT * FROM ai_providers ORDER BY is_default DESC, priority ASC, created_at ASC');
  const candidates: Candidate[] = [];
  let hasCloudflareRow = false;

  for (const r of rows) {
    if (r.type === 'cloudflare') {
      hasCloudflareRow = true;
      if (!env.AI) continue;
    }
    let cfg: AiProviderConfig = {};
    if (r.type !== 'cloudflare' && r.config && r.config !== '{}') {
      try {
        cfg = await decryptJson<AiProviderConfig>(env, r.config);
      } catch (e) {
        logError('ai.provider_decrypt_failed', e, { id: r.id });
        continue;
      }
    }
    candidates.push({
      id: r.id,
      type: r.type,
      name: r.name,
      model: r.model,
      config: cfg,
      dailyLimit: r.daily_limit,
      monthlyLimit: r.monthly_limit,
    });
  }

  // Built-in Workers AI binding works automatically with zero setup, and acts as a fallback if
  // external providers fail or hit their caps (unless an explicit cloudflare row is configured).
  if (env.AI && !hasCloudflareRow) {
    candidates.push({
      id: 0,
      type: 'cloudflare',
      name: 'Workers AI (built-in)',
      model: resolveBuiltInModel(env, s),
      config: {},
      dailyLimit: null,
      monthlyLimit: null,
    });
  }

  return candidates;
}

export async function runAiCompletion(
  env: Env,
  opts: { messages: AiChatMessage[]; tools?: AiToolDef[]; max_tokens?: number; temperature?: number; modelOverride?: string },
): Promise<AiCompletionOutput> {
  const candidates = await resolveCandidates(env);
  if (!candidates.length) {
    throw new HttpError(
      503,
      'ai_unavailable',
      'No AI provider is available. Attach the Workers AI binding or connect an AI provider in Admin > Integrations.',
    );
  }

  const usageMap = await allAiUsage(env.DB);
  let lastError = '';

  for (const c of candidates) {
    const used = usageMap.get(c.id) ?? { requestsToday: 0, requestsMonth: 0, tokensToday: 0, tokensMonth: 0 };
    if (c.dailyLimit !== null && used.requestsToday >= c.dailyLimit) {
      lastError = `${c.name} reached its daily limit (${c.dailyLimit} requests).`;
      continue;
    }
    if (c.monthlyLimit !== null && used.requestsMonth >= c.monthlyLimit) {
      lastError = `${c.name} reached its monthly limit (${c.monthlyLimit} requests).`;
      continue;
    }

    const modelToUse = opts.modelOverride && c.type === 'cloudflare' ? opts.modelOverride : c.model;
    try {
      const result = await invokeSingleProvider(env, { type: c.type, model: modelToUse, config: c.config }, opts);
      await recordAiUsage(env.DB, c.id, result.usage);
      return { ...result, providerId: c.id, model: modelToUse };
    } catch (e) {
      lastError = `${c.name}: ${errorMessage(e)}`;
      logError('ai.provider_failed', e, { providerId: c.id, type: c.type, model: modelToUse });
    }
  }

  throw new HttpError(502, 'ai_provider_failed', lastError || 'All configured AI providers failed.');
}

export async function activeAiStatus(env: Env, settings?: AppSettings): Promise<{ available: boolean; model: string; provider: string }> {
  const candidates = await resolveCandidates(env, settings);
  if (!candidates.length) {
    return { available: false, model: resolveBuiltInModel(env, settings), provider: 'None' };
  }
  return { available: true, model: candidates[0].model, provider: candidates[0].name };
}

// ── Admin CRUD & connection testing ──────────────────────────────────────────────────────────

export async function getAiProvider(db: D1Database, id: number): Promise<AiProviderRow> {
  const row = await first<AiProviderRow>(db, 'SELECT * FROM ai_providers WHERE id = ?', id);
  if (!row) throw notFound('AI provider not found.');
  return row;
}

export async function listAiProviders(env: Env, settings?: AppSettings): Promise<AiProvidersOverview> {
  const s = settings ?? (await loadSettings(env.DB));
  const [rows, usageMap] = await Promise.all([
    all<AiProviderRow>(env.DB, 'SELECT * FROM ai_providers ORDER BY is_default DESC, priority ASC, created_at ASC'),
    allAiUsage(env.DB),
  ]);

  const providers: AiProviderInfo[] = await Promise.all(
    rows.map(async (p) => {
      let cfg: Record<string, string> = {};
      if (p.type !== 'cloudflare' && p.config && p.config !== '{}') {
        try {
          cfg = maskedConfig(p.type, await decryptJson<AiProviderConfig>(env, p.config));
        } catch {
          cfg = {};
        }
      }
      const u = usageMap.get(p.id) ?? { requestsToday: 0, requestsMonth: 0, tokensToday: 0, tokensMonth: 0 };
      return {
        id: p.id,
        type: p.type,
        name: p.name,
        model: p.model,
        status: p.status,
        lastError: p.last_error,
        checkedAt: p.checked_at,
        priority: p.priority,
        isDefault: !!p.is_default,
        dailyLimit: p.daily_limit,
        monthlyLimit: p.monthly_limit,
        usedToday: u.requestsToday,
        usedMonth: u.requestsMonth,
        tokensToday: u.tokensToday,
        tokensMonth: u.tokensMonth,
        config: cfg,
      };
    }),
  );

  const builtInUsage = usageMap.get(0) ?? { requestsToday: 0, requestsMonth: 0, tokensToday: 0, tokensMonth: 0 };
  const hasExplicitDefault = providers.some((p) => p.isDefault);
  const hasExplicitCloudflare = providers.some((p) => p.type === 'cloudflare');

  return {
    providers,
    builtIn: {
      available: Boolean(env.AI),
      model: resolveBuiltInModel(env, s),
      isDefault: Boolean(env.AI) && !hasExplicitDefault && !hasExplicitCloudflare,
      usedToday: builtInUsage.requestsToday,
      usedMonth: builtInUsage.requestsMonth,
      tokensToday: builtInUsage.tokensToday,
      tokensMonth: builtInUsage.tokensMonth,
    },
  };
}

export interface ConnectAiProviderInput {
  type: AiProviderType;
  name?: string;
  model?: string;
  config: Record<string, unknown>;
  dailyLimit?: number | null;
  monthlyLimit?: number | null;
}

export async function connectAiProvider(env: Env, input: ConnectAiProviderInput): Promise<{ id: number; ok: boolean; message: string }> {
  const info = AI_PROVIDER_INFO[input.type];
  const model = (input.model ?? '').trim() || info.defaultModel;
  const config = parseConfigInput(input.type, input.config);

  // Test credentials / binding before saving
  try {
    await invokeSingleProvider(
      env,
      { type: input.type, model, config },
      { messages: [{ role: 'user', content: 'Reply with OK.' }], max_tokens: 8, temperature: 0 },
    );
  } catch (e) {
    throw badRequest(`Could not connect to ${info.label}: ${errorMessage(e)}`);
  }

  const id = newId();
  const now = Date.now();
  const count = await first<{ n: number }>(env.DB, 'SELECT COUNT(*) AS n FROM ai_providers');
  const isFirst = !count?.n;
  const encConfig = input.type === 'cloudflare' ? '{}' : await encryptJson(env, config);

  await run(
    env.DB,
    `INSERT INTO ai_providers (id, type, name, model, config, status, last_error, checked_at, priority, is_default, daily_limit, monthly_limit, created_at)
     VALUES (?, ?, ?, ?, ?, 'connected', NULL, ?, ?, ?, ?, ?, ?)`,
    id,
    input.type,
    input.name?.trim() || info.label,
    model,
    encConfig,
    now,
    count?.n ?? 0,
    isFirst ? 1 : 0,
    input.dailyLimit ?? null,
    input.monthlyLimit ?? null,
    now,
  );

  return { id, ok: true, message: `Connected to ${info.label} (${model}).` };
}

export async function updateAiProvider(
  env: Env,
  id: number,
  patch: {
    name?: string;
    model?: string;
    config?: Record<string, unknown>;
    dailyLimit?: number | null;
    monthlyLimit?: number | null;
    isDefault?: boolean;
    priority?: number;
  },
): Promise<void> {
  const p = await getAiProvider(env.DB, id);
  let encConfig = p.config;
  if (patch.config && p.type !== 'cloudflare') {
    const existing = p.config && p.config !== '{}' ? await decryptJson<AiProviderConfig>(env, p.config).catch(() => ({})) : {};
    const merged = parseConfigInput(p.type, patch.config, existing);
    encConfig = await encryptJson(env, merged);
  }

  const stmts: D1PreparedStatement[] = [];
  if (patch.isDefault) {
    stmts.push(env.DB.prepare('UPDATE ai_providers SET is_default = 0'));
  }
  stmts.push(
    env.DB
      .prepare('UPDATE ai_providers SET name = ?, model = ?, config = ?, daily_limit = ?, monthly_limit = ?, priority = ?, is_default = ? WHERE id = ?')
      .bind(
        patch.name?.trim() || p.name,
        patch.model?.trim() || p.model,
        encConfig,
        patch.dailyLimit === undefined ? p.daily_limit : patch.dailyLimit,
        patch.monthlyLimit === undefined ? p.monthly_limit : patch.monthlyLimit,
        patch.priority === undefined ? p.priority : patch.priority,
        patch.isDefault === undefined ? p.is_default : patch.isDefault ? 1 : 0,
        id,
      ),
  );
  await env.DB.batch(stmts);
}

export async function testAiProvider(env: Env, id: number): Promise<{ ok: boolean; message: string }> {
  const p = await getAiProvider(env.DB, id);
  const cfg = p.type !== 'cloudflare' && p.config && p.config !== '{}' ? await decryptJson<AiProviderConfig>(env, p.config) : {};
  const now = Date.now();
  try {
    await invokeSingleProvider(
      env,
      { type: p.type, model: p.model, config: cfg },
      { messages: [{ role: 'user', content: 'Reply with OK.' }], max_tokens: 8, temperature: 0 },
    );
    await run(env.DB, "UPDATE ai_providers SET status = 'connected', last_error = NULL, checked_at = ? WHERE id = ?", now, id);
    return { ok: true, message: `${p.name} (${p.model}) responded cleanly.` };
  } catch (e) {
    const msg = errorMessage(e);
    await run(env.DB, "UPDATE ai_providers SET status = 'error', last_error = ?, checked_at = ? WHERE id = ?", msg.slice(0, 500), now, id);
    return { ok: false, message: msg };
  }
}

export async function deleteAiProvider(env: Env, id: number): Promise<void> {
  const p = await getAiProvider(env.DB, id);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM ai_providers WHERE id = ?').bind(id),
    env.DB.prepare('DELETE FROM ai_usage WHERE provider_id = ?').bind(id),
  ]);
  if (p.is_default) {
    const next = await first<{ id: number }>(env.DB, 'SELECT id FROM ai_providers ORDER BY priority ASC, created_at ASC LIMIT 1');
    if (next) await run(env.DB, 'UPDATE ai_providers SET is_default = 1 WHERE id = ?', next.id);
  }
}
